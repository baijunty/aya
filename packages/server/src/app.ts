import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { watch } from 'chokidar';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadConfigFile,
  ModelRouter,
  type AppConfig,
} from '@aya/core';
import { logger, configureBackendLogs, type BackendLogConfig } from './log.js';
import { BackendManager } from './backend/manager.js';
import { ResourceManager } from './resource/manager.js';
import { LoadOps } from './resource/load-ops.js';
import { StatsStore } from './stats/store.js';
import { StatsWriter } from './stats/writer.js';
import { purgeRetention } from './stats/queries.js';
import { VoiceStore } from './voices/store.js';
import { VideoStore } from './video/store.js';
import { VideoJobManager } from './video/jobs.js';
import { AuthManager } from './http/auth.js';
import { SessionStore } from './http/sessions.js';
import { registerRoutes, type AppDeps } from './http/routes.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface AyaApp {
  app: Fastify.FastifyInstance;
  config: () => AppConfig;
  configPath: string;
  shutdown: () => Promise<void>;
  listen: () => Promise<string>;
}

export function createApp(configPath: string): AyaApp {
  let cfg = loadConfigFile(configPath);
  let router = new ModelRouter(cfg);
  const auth = new AuthManager(cfg.server.api_keys);
  const sessions = new SessionStore(cfg.server.ui_auth);

  const store = new StatsStore(cfg.storage.path);
  const stats = new StatsWriter(store);
  stats.start();
  const voices = new VoiceStore(store.db, path.join(path.dirname(cfg.storage.path), 'voices'));
  const videos = new VideoStore(store.db);

  const logDir = path.join(path.dirname(cfg.storage.path), 'logs');
  const backendLogCfg = (l: AppConfig['logs']): BackendLogConfig => ({
    mode: l.mode,
    keepDays: l.keep_days,
    maxBytes: l.max_bytes,
  });
  // 归档策略下发 + 清理超期的历史日志（logs.keep_days）
  configureBackendLogs(backendLogCfg(cfg.logs), logDir);
  let managerRef!: BackendManager;
  const resources: ResourceManager = new ResourceManager(
    {
      getRuntime: (n) => managerRef.getRuntime(n),
      getConfig: (n) => managerRef.getConfig(n),
      listConfigs: () => managerRef.listConfigs(),
      stopBackend: (n, r) => managerRef.stopBackend(n, r),
    },
    cfg.resources,
  );
  const manager = new BackendManager({
    configs: cfg.backends,
    resources,
    logDir,
    emitEvent: (ev) => stats.event(ev),
  });
  managerRef = manager;
  const loadOps = new LoadOps(() => router, manager, resources);
  const videoJobs = new VideoJobManager({
    store: videos,
    manager,
    router: () => router,
    config: () => cfg,
    stats,
    logDir,
  });

  const app = Fastify({
    disableRequestLogging: true,
    bodyLimit: cfg.proxy.max_upload_bytes,
    // 透传场景：不解析 JSON body（由 forwarder 以流处理）
  });
  // 移除内置 JSON/text 解析器：透传场景下 body 必须以原始流形式交给 forwarder
  app.removeContentTypeParser(['application/json', 'text/plain']);
  app.addContentTypeParser('*', (req, payload, done) => {
    // 透传场景：POST/PUT 保留原始流交给 forwarder 消费；无 body 的方法直接放行
    const method = (req as { method?: string }).method ?? '';
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
      done(null, undefined);
      return;
    }
    done(null, payload);
  });

  const deps: AppDeps = {
    config: () => cfg,
    router: () => router,
    manager,
    resources,
    stats,
    store,
    voices,
    videos,
    videoJobs,
    auth,
    sessions,
    loadModel: (n, w, t) => loadOps.load(n, w, t),
    unloadModel: (n, f) => loadOps.unload(n, f),
    reloadConfig: async () => {
      try {
        const next = loadCheckedConfig();
        applyConfig(next);
        return { status: 200, body: { status: 'reloaded', backends: next.backends.length, models: next.models.length } };
      } catch (e) {
        return { status: 400, body: { status: 'error', message: (e as Error).message } };
      }
    },
  };
  registerRoutes(app, deps);

  // 静态前端（web 构建产物）
  if (cfg.server.static_ui) {
    const webDist = path.resolve(__dirname, '../../web/dist');
    if (existsSync(webDist)) {
      void app.register(fastifyStatic, { root: webDist, prefix: '/' });
      logger.info({ webDist }, 'serving static UI');
    }
  }

  function applyConfig(next: AppConfig): void {
    const prevNames = new Set(cfg.backends.map((b) => b.name));
    const nextNames = new Set(next.backends.map((b) => b.name));
    cfg = next;
    router = new ModelRouter(next);
    auth.setKeys(next.server.api_keys);
    sessions.setCreds(next.server.ui_auth);
    for (const b of next.backends) manager.updateConfig(b);
    for (const name of prevNames) {
      if (!nextNames.has(name)) void manager.removeBackend(name);
    }
    configureBackendLogs(backendLogCfg(next.logs), logDir);
    logger.info({ backends: next.backends.length, models: next.models.length }, 'config reloaded');
  }

  /**
   * 热加载专用的加载 + 完整性校验：空文件 / 写一半被读到的配置会被 YAML 解析成
   * 「0 后端 0 模型」的空配置，直接 applyConfig 会让网关当场丢掉全部路由、drain 掉所有
   * 后端（编辑器保存/脚本重写配置时的经典竞态）。这里拒绝该类配置，保留上一份。
   */
  function loadCheckedConfig(): AppConfig {
    const next = loadConfigFile(configPath);
    if (next.models.length === 0) {
      throw new Error(
        'config has no models (file empty or truncated while being written?); keeping previous config',
      );
    }
    return next;
  }

  // 配置热加载监听（awaitWriteFinish：等写入落定再 reload，避免读到写了一半的文件）
  let watcher: ReturnType<typeof watch> | undefined;
  function startWatcher(): void {
    watcher = watch(configPath, {
      ignoreInitial: true,
      awaitWriteFinish: { stabilityThreshold: 500, pollInterval: 100 },
    });
    watcher.on('change', () => {
      logger.info('config file changed, reloading');
      try {
        applyConfig(loadCheckedConfig());
      } catch (e) {
        logger.error({ err: e }, 'config reload failed, keeping previous config');
      }
    });
  }

  // 保留清理（每日）
  let retentionTimer: NodeJS.Timeout | undefined;

  async function listen(): Promise<string> {
    resources.start();
    manager.startIdleReaper();
    videoJobs.start();
    startWatcher();
    retentionTimer = setInterval(() => {
      const n = purgeRetention(store, cfg.storage.retention_days);
      if (n > 0) logger.info({ purged: n }, 'retention cleanup');
    }, 86400_000);
    retentionTimer.unref();
    // 首次清理
    purgeRetention(store, cfg.storage.retention_days);

    const [host, portStr] = cfg.server.listen.split(':');
    const listenHost = host ?? '127.0.0.1';
    const port = Number(portStr ?? 8000);
    await app.listen({ host: listenHost, port });
    warnIfExposed(listenHost, port);
    return `http://${host}:${port}`;
  }

  /**
   * 鉴权口径：Key 管数据面 /v1（未配即放开），ui_auth 管管理面 /api/v1（未配且也没 Key 时放开）。
   * 非环回监听 + 某一面完全无凭据 = 模型代理 / 运维台暴露到网络，值得吼一声。
   */
  function warnIfExposed(host: string, port: number): void {
    if (host === '127.0.0.1' || host === 'localhost' || host === '::1') return;
    const apiOpen = !auth.enabled;
    const uiOpen = !sessions.enabled && !auth.enabled;
    if (!apiOpen && !uiOpen) return;
    const parts: string[] = [];
    if (apiOpen) parts.push('/v1 数据面未配 server.api_keys，任何客户端可直接调用模型');
    if (uiOpen) parts.push('/api/v1 管理面未配 ui_auth（也无 api_keys），看板与运维接口对所有人开放');
    logger.warn(
      { listen: `${host}:${port}`, api_keys: cfg.server.api_keys.length, ui_auth: !!cfg.server.ui_auth },
      `鉴权未覆盖非环回监听 ${host}:${port}：${parts.join('；')}。需要对外请配 server.api_keys / ui_auth，只在本机用请把 listen 改回 127.0.0.1`,
    );
  }

  async function shutdown(): Promise<void> {
    logger.info('shutting down');
    await videoJobs.stop();
    await watcher?.close();
    if (retentionTimer) clearInterval(retentionTimer);
    await app.close();
    await manager.shutdown();
    resources.stop();
    stats.close();
    store.close();
  }

  return { app, config: () => cfg, configPath, shutdown, listen };
}
