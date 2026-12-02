import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import Busboy from 'busboy';
import path from 'node:path';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import {
  AyaError,
  AyaErrors,
  newRequestId,
  nowMs,
  type AppConfig,
  type BackendConfig,
  type ModelConfig,
  type ModelKind,
} from '@aya/core';
import type { BackendManager } from '../backend/manager.js';
import type { ResourceManager } from '../resource/manager.js';
import { probeHardware } from '../resource/hwinfo.js';
import type { StatsWriter } from '../stats/writer.js';
import type { StatsStore } from '../stats/store.js';
import { VoiceStore } from '../voices/store.js';
import type { AuthManager } from './auth.js';
import { SessionStore, sessionCookie, sessionCookieHeader } from './sessions.js';
import { forward, forwardCli, readAll, decodeRefImages, imageExt, requestPath, type ForwardContext } from '../proxy/forwarder.js';
import { CHAT_CONTENT_CHARS, peekRequest, type PeekedRequest } from '../proxy/peek.js';
import { VideoStore, type VideoTaskRow } from '../video/store.js';
import { VideoJobManager } from '../video/jobs.js';
import {
  SIZE_PRESETS,
  parseDuration,
  parseFormat,
  parseImageMode,
  parseSizeSpec,
  planRender,
} from '../video/params.js';
import {
  TTS_PATHS,
  shapeFromJson,
  shapeFromQuery,
  synthPeeked,
  ttsUpstreamPath,
  withTtsModel,
  type TtsShape,
} from '../proxy/tts.js';
import {
  querySummary,
  querySeries,
  queryRequests,
  queryRequestDetail,
  queryBackendStats,
  queryEvents,
  purgeBefore,
  autoGranularity,
  type Granularity,
  type Metric,
} from '../stats/queries.js';
import { logger } from '../log.js';

export interface AppDeps {
  config: () => AppConfig;
  router: () => import('@aya/core').ModelRouter;
  manager: BackendManager;
  resources: ResourceManager;
  stats: StatsWriter;
  store: StatsStore;
  voices: VoiceStore;
  videos: VideoStore;
  videoJobs: VideoJobManager;
  auth: AuthManager;
  sessions: SessionStore;
  loadModel: (name: string, wait: boolean, timeoutMs: number) => Promise<{ status: number; body: unknown }>;
  unloadModel: (name: string, force: boolean) => Promise<{ status: number; body: unknown }>;
  reloadConfig: () => Promise<{ status: number; body: unknown }>;
}

const ENDPOINT_BY_PATH: Record<string, string> = {
  '/v1/chat/completions': 'chat',
  '/v1/completions': 'completion',
  '/v1/embeddings': 'embedding',
  '/v1/images/generations': 'image',
  '/v1/images/edits': 'image',
  '/v1/audio/transcriptions': 'asr',
  '/v1/audio/translations': 'asr',
  '/v1/audio/speech': 'tts',
  // llama.cpp TypeSafe-compatible System One API（决策模型，非流式）
  '/v1/systemone': 'systemone',
};

/**
 * 落统计时按路径标 endpoint（含 /v1/tts：它由专用路由注册，不在这张通用 POST 转发表里；
 * /v1/video 是任务制端点，同样单独注册，这里只为拦截请求的统计归类）。
 */
const ENDPOINT_LABEL_BY_PATH: Record<string, string> = {
  ...ENDPOINT_BY_PATH,
  '/v1/video': 'video',
  ...Object.fromEntries(TTS_PATHS.map((p) => [p, 'tts'])),
};

/**
 * /v1/models 的 architecture（llama.cpp 语义）：客户端用
 * `architecture?.output_modalities?.includes("decisions")` 识别原生决策模型，
 * 其余值仅为信息性默认（模型可用 input_modalities 配置覆盖，如多模态决策模型）。
 */
const ARCH_BY_KIND: Record<ModelKind, { input: string[]; output: string[] }> = {
  chat: { input: ['text'], output: ['text'] },
  completion: { input: ['text'], output: ['text'] },
  embedding: { input: ['text'], output: ['text'] },
  image: { input: ['text'], output: ['image'] },
  video: { input: ['text', 'image'], output: ['video'] },
  asr: { input: ['audio'], output: ['text'] },
  tts: { input: ['text'], output: ['audio'] },
  decision: { input: ['text'], output: ['decisions'] },
};

function parseRange(q: Record<string, string | undefined>): { from: number; to: number } {
  const to = q.to ? Number(q.to) : nowMs();
  const from = q.from ? Number(q.from) : to - 7 * 86400_000;
  return { from, to };
}

function safeParseJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

function sendError(reply: FastifyReply, err: unknown): void {
  const e = err instanceof AyaError
    ? err
    : new AyaError(500, 'server_error', 'internal', (err as Error).message ?? 'internal error');
  if (!reply.sent) reply.code(e.status).type('application/json').send(e.toJSON());
}

/** multipart 请求体解析（busboy）：字段 + 单个文件部分，整体受 maxBytes 限制 */
function parseMultipart(
  req: FastifyRequest,
  maxBytes: number,
): Promise<{ fields: Record<string, string>; file?: { buf: Buffer; filename: string; mimeType: string } }> {
  return new Promise((resolve, reject) => {
    const fields: Record<string, string> = {};
    let file: { buf: Buffer; filename: string; mimeType: string } | undefined;
    let total = 0;
    let overflow = false;
    const bb = Busboy({ headers: req.headers, limits: { fileSize: maxBytes, files: 1 } });
    const bump = (n: number) => {
      total += n;
      if (total > maxBytes) {
        overflow = true;
        bb.destroy();
      }
    };
    bb.on('field', (name: string, val: string) => {
      fields[name] = val;
      bump(Buffer.byteLength(val));
    });
    bb.on('file', (_name: string, stream: NodeJS.ReadableStream, info: { filename: string; mimeType: string }) => {
      const chunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => {
        chunks.push(c);
        bump(c.length);
      });
      stream.on('end', () => {
        if (!file) {
          file = { buf: Buffer.concat(chunks), filename: info.filename, mimeType: info.mimeType };
        }
      });
    });
    bb.on('close', () => (overflow ? reject(AyaErrors.payloadTooLarge(maxBytes)) : resolve({ fields, file })));
    bb.on('error', (e: Error) =>
      reject(overflow ? AyaErrors.payloadTooLarge(maxBytes) : AyaErrors.invalidRequest(`multipart parse failed: ${e.message}`)),
    );
    req.raw.pipe(bb);
  });
}

/**
 * /v1/tts 的路由目标。llama.cpp 的 TTS 请求体里没有 model（一个实例只挂一个 TTS 模型），
 * 网关要路由，故依次取：请求体 / multipart 字段里的 model → ?model= → kind=tts 中标了 default 的模型。
 * 三者都没有时直接 400 并写清怎么改——比把一份没有 model 的请求丢给上游更有用。
 */
function resolveTtsTarget(
  router: import('@aya/core').ModelRouter,
  modelName: string | undefined,
): { model: ModelConfig; backend: BackendConfig } {
  if (modelName) return router.route(modelName, 'tts');
  const def = router.defaultModelForKind('tts');
  if (!def) {
    throw AyaErrors.missingModel(
      'missing "model": put it in the request body or ?model=, ' +
        'or mark one kind=tts model with "default: true" in config',
    );
  }
  return { model: def, backend: router.resolveBackend(def.backend) };
}

/** 落库时需脱敏的凭据类头：留指纹足以定位错型，又不把明文 Key 写进库 */
const SECRET_HEADERS = new Set(['authorization', 'proxy-authorization', 'x-api-key', 'api-key', 'cookie']);

/**
 * 凭据值指纹：前 13 字符 + 末 4 字符 + 总长度。鉴权错发的常见形态全看得清——
 * 缺头（快照里整个键不存在）、scheme 大小写错（bearer）、忘带/多带 Bearer 前缀、
 * 前缀后多空格（前 13 字符里的空格肉眼可见）、Key 拼错或长度不对（长度对比即知）。
 */
function fingerprintSecret(value: string): string {
  const head = value.slice(0, 13);
  return value.length > 17 ? `${head}…${value.slice(-4)}(${value.length})` : `${head}(${value.length})`;
}

/**
 * 拦截请求（未读 body 就被拒，典型是鉴权 401）的完整请求快照：
 * method + URL（含查询串）+ 全部请求头（凭据头取指纹）。
 * 目的：请求详情能直接回答「客户端实际传了什么」，而不是只剩一条 intercepted 干猜。
 */
function interceptedRequestSnapshot(req: FastifyRequest): string {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    let val = Array.isArray(v) ? v.join(', ') : String(v);
    if (SECRET_HEADERS.has(k)) val = fingerprintSecret(val);
    else if (val.length > 300) val = `${val.slice(0, 300)}…`;
    headers[k] = val;
  }
  return JSON.stringify({ method: req.method, url: req.url, headers });
}

/** 未进入转发的拦截请求（鉴权失败 / 缺 model / 路由失败 / peek 失败）也写入统计，看板可查 */
function recordRejected(o: {
  deps: AppDeps;
  req: FastifyRequest;
  endpoint: string;
  keyId?: string;
  model?: string;
  backend?: string;
  err: unknown;
  tsStart: number;
  reqRaw?: string;
  /** chat：请求体前缀（≤200 字符），拦截的请求也留个「问了什么」 */
  reqContent?: string;
  requestId?: string;
}): void {
  const { deps } = o;
  try {
    const e = o.err instanceof AyaError
      ? o.err
      : new AyaError(500, 'server_error', 'internal', (o.err as Error)?.message ?? 'internal error');
    const tsEnd = nowMs();
    deps.stats.enqueue({
      request_id: o.requestId ?? newRequestId(),
      ts_start: o.tsStart,
      ts_end: tsEnd,
      client_addr:
        (o.req.headers['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim() || o.req.ip || '',
      key_id: o.keyId,
      endpoint: o.endpoint,
      api_path: requestPath(o.req),
      model: o.model ?? '',
      backend: o.backend ?? '',
      is_stream: false,
      status_code: e.status,
      ok: false,
      error: e.code,
      latency_ms: tsEnd - o.tsStart,
      backend_ms: 0,
      tokens_estimated: false,
      req_bytes: 0,
      resp_bytes: 0,
      req_summary: { intercepted: true },
      req_content: o.reqContent,
      req_raw: o.reqRaw,
      timeline: { queue: 0, backend_start: 0, backend_ttfb: 0, total: tsEnd - o.tsStart },
    });
  } catch {
    /* 统计写入失败不影响错误应答 */
  }
}

export function registerRoutes(app: FastifyInstance, deps: AppDeps): void {
  // —— 全局错误处理：AyaError → OpenAI 风格错误体 ——
  app.setErrorHandler((err: Error, req: FastifyRequest, reply: FastifyReply) => {
    // 透传场景 body 是原始流：错误时确保消费，避免连接悬挂
    const raw = req.raw;
    if (raw.readable) raw.resume();
    const e = err instanceof AyaError ? err : new AyaError(500, 'server_error', 'internal', err.message);
    if (!reply.sent) reply.code(e.status).type('application/json').send(e.toJSON());
  });

  // —— 鉴权 preHandler（失败抛错，由全局 error handler 序列化）——
  // 注意：本 Fastify 版本下同步 preHandler 会挂起，必须 async
  // 两套凭据各管一面，凭据不互用：
  //   API Key  → 数据面 /v1/*（后端 / SDK 的模型调用）。api_keys 未配置 = 数据面放开（本地默认）。
  //   登录会话 → 管理面 /api/v1/*（前端看板）。ui_auth 未配置时管理面退回 API Key，两者都没配才放开。
  // 于是：拿不到 Cookie 的 API 客户端永远不会被要求「先登录」（配 Key 或留空即可）；
  //       看板的 401 恒为 session_expired，前端据此弹登录页；拿 Key 撞管理面会得到一句明说的 401。
  function reject(req: FastifyRequest, reply: FastifyReply, err: AyaError): never {
    // 请求 id 先回给客户端：一条 401 才有处可查——请求详情里存着完整请求快照
    // （method/URL/全部请求头，凭据头取指纹），不必再靠时间戳猜是哪一次调用。
    const requestId = newRequestId();
    reply.header('x-aya-request-id', requestId);
    const pcfg = deps.config().proxy;
    recordRejected({
      deps, req, endpoint: ENDPOINT_LABEL_BY_PATH[req.url.split('?')[0]!] ?? req.url,
      err, tsStart: nowMs(), requestId,
      reqRaw: pcfg.log_raw_on_error
        ? interceptedRequestSnapshot(req).slice(0, pcfg.raw_log_max_bytes)
        : undefined,
    });
    throw err;
  }

  /** 数据面：只认 Bearer API Key；`api_keys` 未配置即放行（登录会话不参与 API 鉴权） */
  const guardApi = async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (!deps.auth.enabled) return;
    const keyId = deps.auth.authenticate(req.headers.authorization);
    if (!keyId) reject(req, reply, AyaErrors.invalidApiKey());
    (req as FastifyRequest & { keyId?: string }).keyId = keyId;
  };

  /**
   * 管理面：配了 ui_auth 就只认登录会话（Bearer Key 不算登录，两面凭据不互用）；
   * 没配 ui_auth 时退回 API Key；两者都没配 → 放行（本地默认）。
   */
  const guardUi = async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (deps.sessions.enabled) {
      const user = deps.sessions.verify(sessionCookie(req));
      if (user) {
        (req as FastifyRequest & { keyId?: string }).keyId = `ui:${user}`;
        return;
      }
      reject(req, reply, AyaErrors.sessionExpired(req.headers.authorization !== undefined));
    }
    const keyId = deps.auth.authenticate(req.headers.authorization);
    if (keyId) {
      (req as FastifyRequest & { keyId?: string }).keyId = keyId;
      return;
    }
    if (!deps.auth.enabled) return;
    reject(req, reply, AyaErrors.invalidApiKey());
  };

  // —— 健康检查（不鉴权）——
  app.get('/healthz', async () => {
    const backends = deps.manager.allStatus() as Array<Record<string, unknown>>;
    const degraded = backends.some((b) => b.state === 'crashed');
    return {
      status: degraded ? 'degraded' : 'ok',
      uptime_s: Math.floor(process.uptime()),
      backends: backends.map((b) => ({
        name: b.name,
        state: b.state,
        inflight: b.inflight,
        idle_remaining_ms: b.idle_remaining_ms,
      })),
    };
  });

  // —— 看板登录（ui_auth 配置后启用；不鉴权，供前端换取会话 Cookie）——
  app.post('/api/v1/auth/login', async (req, reply) => {
    try {
      if (!deps.sessions.enabled) {
        throw AyaErrors.invalidRequest('ui_auth is not configured on this server');
      }
      // 全局透传解析器把 body 留成原始流，这里自行缓冲 JSON
      const chunks: Buffer[] = [];
      for await (const c of req.raw) chunks.push(c as Buffer);
      let body: { username?: unknown; password?: unknown } = {};
      if (chunks.length) {
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          throw AyaErrors.invalidRequest('request body must be JSON');
        }
      }
      const username = typeof body.username === 'string' ? body.username : '';
      const password = typeof body.password === 'string' ? body.password : '';
      const sess = deps.sessions.login(username, password);
      if (!sess) {
        const requestId = newRequestId();
        reply.header('x-aya-request-id', requestId);
        recordRejected({
          deps, req, endpoint: 'auth_login', err: AyaErrors.invalidCredentials(), tsStart: nowMs(),
          requestId, reqRaw: interceptedRequestSnapshot(req),
        });
        throw AyaErrors.invalidCredentials();
      }
      reply.header('set-cookie', sessionCookieHeader(sess.token, deps.sessions.ttlMs / 1000));
      return { status: 'ok', user: sess.user, expires_at: sess.expiresAt };
    } catch (err) {
      sendError(reply, err);
    }
  });

  app.post('/api/v1/auth/logout', async (req, reply) => {
    deps.sessions.logout(sessionCookie(req));
    reply.header('set-cookie', sessionCookieHeader('', 0, true));
    return { status: 'ok' };
  });

  // 当前身份：guard 鉴权；返回是否启用登录与用户名（前端启动时探测）
  app.get('/api/v1/auth/me', { preHandler: guardUi }, async (req) => {
    const keyId = (req as FastifyRequest & { keyId?: string }).keyId;
    return {
      ui_auth: deps.sessions.enabled,
      user: keyId?.startsWith('ui:') ? keyId.slice(3) : null,
      via: keyId?.startsWith('ui:') ? 'session' : keyId ? 'api_key' : 'anonymous',
    };
  });

  // —— /v1/models ——
  // 模型列表不鉴权：它是「先看有什么」的发现型接口，客户端拿 Key 之前就该能列一遍
  // （配了 api_keys 时，其余 /v1/* 依旧要 Key，只有这一个 GET 放开）。
  app.get('/v1/models', async () => {
    const router = deps.router();
    return {
      object: 'list',
      data: router.listModels().map((m: ModelConfig) => ({
        id: m.name,
        object: 'model',
        created: Math.floor(Date.now() / 1000),
        owned_by: 'aya',
        architecture: {
          input_modalities: m.input_modalities ?? ARCH_BY_KIND[m.kind].input,
          output_modalities: ARCH_BY_KIND[m.kind].output,
        },
        ...(m.context_length ? { context_length: m.context_length } : {}),
      })),
    };
  });

  // —— 自定义音色（OpenAI custom voices 风格）——
  // 上传音频样本作为音色；/v1/audio/speech 的 voice 参数传音色 id（或 name）即克隆该音色。
  // 双挂载，逻辑同一份：/v1/audio/voices*（数据面，API Key）与 /api/v1/voices*（管理面，登录会话）。
  // 音色是网关侧存的资源、增删改属管理动作，而看板只有 Cookie 拿不到 Key，故前端走 /api/v1 这一份。
  function registerVoiceRoutes(prefix: string, guard: (req: FastifyRequest, reply: FastifyReply) => Promise<void>): void {
    app.post(prefix, { preHandler: guard }, async (req, reply) => {
      try {
        const parsed = await parseMultipart(req, deps.config().proxy.max_upload_bytes);
        const name = parsed.fields.name?.trim();
        if (!name) throw AyaErrors.invalidRequest('missing "name" field', 'name');
        if (!parsed.file || parsed.file.buf.length === 0) {
          throw AyaErrors.invalidRequest('missing "audio_sample" file part', 'audio_sample');
        }
        const v = deps.voices.create(name, parsed.file.buf, {
          filename: parsed.file.filename,
          contentType: parsed.file.mimeType,
          consent: parsed.fields.consent,
        });
        reply.code(201);
        return VoiceStore.toObject(v);
      } catch (err) {
        sendError(reply, err);
      }
    });

    app.get(prefix, { preHandler: guard }, async () => ({
      object: 'list',
      data: deps.voices.list().map(VoiceStore.toObject),
    }));

    // 样本文件下载（试听用）：?sample=1 返回音频本体
    app.get<{ Params: { id: string }; Querystring: { sample?: string } }>(
      `${prefix}/:id`,
      { preHandler: guard },
      async (req, reply) => {
        const v = deps.voices.get(req.params.id);
        if (!v) throw AyaErrors.voiceNotFound(req.params.id);
        if (req.query.sample === '1') {
          const buf = readFileSync(v.path);
          const extType: Record<string, string> = {
            '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.flac': 'audio/flac',
            '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.m4a': 'audio/mp4',
            '.aac': 'audio/aac', '.webm': 'audio/webm',
          };
          const ctype =
            v.content_type && v.content_type !== 'application/octet-stream'
              ? v.content_type
              : extType[path.extname(v.path).toLowerCase()] ?? 'application/octet-stream';
          reply
            .code(200)
            .header('content-type', ctype)
            .header('content-length', buf.length)
            .send(buf);
          return;
        }
        return VoiceStore.toObject(v);
      },
    );

    app.post<{ Params: { id: string } }>(`${prefix}/:id`, { preHandler: guard }, async (req) => {
      // 全局透传解析器把 body 留成原始流，这里自行缓冲 JSON
      const chunks: Buffer[] = [];
      for await (const c of req.raw) chunks.push(c as Buffer);
      let body: { name?: string } = {};
      if (chunks.length) {
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          throw AyaErrors.invalidRequest('request body must be JSON');
        }
      }
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name) throw AyaErrors.invalidRequest('missing "name" in body', 'name');
      if (!deps.voices.rename(req.params.id, name)) throw AyaErrors.voiceNotFound(req.params.id);
      return VoiceStore.toObject(deps.voices.get(req.params.id)!);
    });

    app.delete<{ Params: { id: string } }>(`${prefix}/:id`, { preHandler: guard }, async (req) => {
      if (req.raw.readable) req.raw.resume(); // 透传解析器留下的原始流
      if (!deps.voices.remove(req.params.id)) throw AyaErrors.voiceNotFound(req.params.id);
      return { id: req.params.id, object: 'audio.voice', deleted: true };
    });
  }
  registerVoiceRoutes('/v1/audio/voices', guardApi);
  registerVoiceRoutes('/api/v1/voices', guardUi);

  // —— /v1/* 转发路由 ——
  for (const [path, endpoint] of Object.entries(ENDPOINT_BY_PATH)) {
    app.post(path, { preHandler: guardApi /* /v1/* 转发：数据面 */ }, async (req, reply) => {
      const keyId = (req as FastifyRequest & { keyId?: string }).keyId;
      const tsStart = nowMs();
      let peekedModel: string | undefined;
      let peekedRaw: string | undefined;
      let peekedContent: string | undefined;
      let routedBackend: string | undefined;
      let enteredForward = false;
      try {
        const contentType = String(req.headers['content-type'] ?? '');
        const pcfg = deps.config().proxy;
        const peeked = await peekRequest(req.raw, contentType, {
          maxRawBytes: pcfg.log_raw_on_error ? pcfg.raw_log_max_bytes : 0,
          // chat 请求恒记请求体前缀（含正常返回），独立于 log_raw_on_error
          contentChars: endpoint === 'chat' ? CHAT_CONTENT_CHARS : 0,
          maxUploadBytes: pcfg.max_upload_bytes,
        });
        peekedModel = peeked.model;
        peekedRaw = peeked.rawHead;
        peekedContent = peeked.contentHead;
        if (!peeked.model) throw AyaErrors.missingModel();
        const { model, backend } = deps.router().route(peeked.model, endpoint);
        routedBackend = backend.name;
        enteredForward = true;
        if (backend.type === 'cli') {
          await forwardCli(
            { req, reply, endpoint, manager: deps.manager, stats: deps.stats, proxyCfg: pcfg, keyId, voices: deps.voices },
            model,
            backend,
            peeked,
          );
        } else {
          await forward(
            { req, reply, endpoint, manager: deps.manager, stats: deps.stats, proxyCfg: pcfg, keyId },
            model,
            backend,
            peeked,
          );
        }
      } catch (err) {
        // forward 内部错误已由其 finish() 落库；此处只记进入 forward 之前被拦截的
        if (!enteredForward) {
          recordRejected({
            deps, req, endpoint, keyId,
            model: peekedModel, backend: routedBackend, err, tsStart,
            reqRaw: peekedRaw,
            reqContent: peekedContent,
          });
        }
        sendError(reply, err);
      }
    });
  }

  // —— /v1/tts：llama.cpp 原生语音合成 + ?input= 查询串形态 ——
  //   POST /v1/tts   {"input":"要念的话","voice":"…","lang":"zh","response_format":"wav",…}
  //                  （也接受 prompt/text 别名与 multipart：input + speaker_ref 文件）
  //   GET  /v1/tts?input=要念的话[&model=…][&voice=…][&lang=…][&response_format=…]
  //                  —— 一行 curl / 浏览器直接取回语音文件（网关把查询串拼成上面的 JSON 体下发）
  // 入口只有 /v1 这一个位置（服务根不再挂 /tts）；上游挂哪是另一回事，见 ttsUpstreamPath。
  // 响应是上游返回的音频字节（audio/wav 等）原样透传；GET 形态额外带 Content-Disposition 便于存盘。
  const ttsRoute = async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const keyId = (req as FastifyRequest & { keyId?: string }).keyId;
    const tsStart = nowMs();
    const pcfg = deps.config().proxy;
    const q = (req.query ?? {}) as Record<string, string | undefined>;
    const contentType = String(req.headers['content-type'] ?? '');
    let shape: TtsShape | undefined;
    let peeked: PeekedRequest | undefined;
    let routedModel: string | undefined;
    let routedBackend: string | undefined;
    let enteredForward = false;
    try {
      if (req.method === 'GET') {
        shape = shapeFromQuery(q);
        peeked = synthPeeked(shape);
      } else if (contentType.startsWith('multipart/')) {
        // multipart：model 从字段窥探，请求体（含 speaker_ref 文件）原样流给 HTTP 上游
        peeked = await peekRequest(req.raw, contentType, {
          maxRawBytes: pcfg.log_raw_on_error ? pcfg.raw_log_max_bytes : 0,
          maxUploadBytes: pcfg.max_upload_bytes,
        });
        if (!peeked.model && q.model) peeked.model = q.model;
      } else {
        // JSON / 裸文本：缓冲后整形——补 model、input 别名归一、speaker_ref_b64 解出字节
        shape = shapeFromJson(await readAll(req.raw, pcfg.max_upload_bytes), q);
        peeked = synthPeeked(shape);
      }
      const { model, backend } = resolveTtsTarget(deps.router(), shape?.model ?? peeked?.model);
      routedModel = model.name;
      routedBackend = backend.name;
      if (shape) {
        // 请求体没带 model 时补上兜底选中的名字，再据此重造下发流
        shape = withTtsModel(shape, model.name);
        peeked = synthPeeked(shape);
      }
      const ctx: ForwardContext = {
        req, reply, endpoint: 'tts',
        manager: deps.manager, stats: deps.stats, proxyCfg: pcfg, keyId,
        voices: deps.voices,
        ttsNative: true,
        // cli 后端不起 HTTP，路径无意义；HTTP 上游按 backend.endpoint_paths.tts 定位
        upstreamPath: backend.type === 'cli' ? undefined : ttsUpstreamPath(backend),
        // 网关重写过请求体（GET 形态客户端根本没有 body）：方法 / 类型 / 长度按合成结果下发
        rewrite: shape && {
          method: 'POST',
          contentType: 'application/json',
          contentLength: Buffer.byteLength(shape.body),
        },
      };
      enteredForward = true;
      if (backend.type === 'cli') {
        await forwardCli(ctx, model, backend, peeked);
      } else {
        await forward(ctx, model, backend, peeked);
      }
    } catch (err) {
      if (!enteredForward) {
        recordRejected({
          deps, req, endpoint: 'tts', keyId,
          model: routedModel ?? shape?.model, backend: routedBackend, err, tsStart,
          reqRaw: pcfg.log_raw_on_error ? peeked?.rawHead?.slice(0, pcfg.raw_log_max_bytes) : undefined,
        });
      }
      sendError(reply, err);
    }
  };
  for (const ttsPath of TTS_PATHS) {
    app.get(ttsPath, { preHandler: guardApi }, ttsRoute);
    app.post(ttsPath, { preHandler: guardApi }, ttsRoute);
  }

  // ============ 视频任务（/v1/video，任务制异步生成，见 video/jobs.ts）============
  // 生成动辄十几分钟，同步等待不现实：POST 提交返回 202 + 任务对象，轮询 GET 查状态，
  // 完成后从 /content 取成片。参数校验在路由层，编排在 VideoJobManager（SQLite 持久队列）。

  const videoTaskObject = (t: VideoTaskRow): Record<string, unknown> => ({
    id: t.id,
    object: 'video.task',
    status: t.status,
    progress: t.progress,
    stage: t.stage,
    model: t.model,
    backend: t.backend,
    prompt: t.prompt,
    params: safeParseJson(t.params),
    created_at: Math.floor(t.created_at / 1000),
    started_at: t.started_at ? Math.floor(t.started_at / 1000) : null,
    finished_at: t.finished_at ? Math.floor(t.finished_at / 1000) : null,
    video_url: t.status === 'succeeded' ? `/v1/video/${t.id}/content` : null,
    size_bytes: t.out_size,
    error: t.error,
  });

  app.post('/v1/video', { preHandler: guardApi }, async (req, reply) => {
    const keyId = (req as FastifyRequest & { keyId?: string }).keyId;
    const tsStart = nowMs();
    const pcfg = deps.config().proxy;
    let routedModel: string | undefined;
    let routedBackend: string | undefined;
    try {
      const ctype = String(req.headers['content-type'] ?? '');
      let fields: Record<string, unknown>;
      let image: { ext: string; data: Buffer } | undefined;
      if (ctype.startsWith('multipart/')) {
        const mp = await parseMultipart(req, pcfg.max_upload_bytes);
        fields = { ...mp.fields };
        if (mp.file && mp.file.buf.length) {
          image = { ext: imageExt(mp.file.buf, mp.file.mimeType, mp.file.filename), data: mp.file.buf };
        }
      } else {
        const chunks: Buffer[] = [];
        for await (const c of req.raw) chunks.push(c as Buffer);
        let j: Record<string, unknown>;
        try {
          j = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {};
        } catch {
          throw AyaErrors.invalidRequest('request body must be JSON');
        }
        fields = j;
        const refs = decodeRefImages(j.image ?? j.image_b64);
        if (refs.length > 1) throw AyaErrors.invalidRequest('only one reference image is supported', 'image');
        image = refs[0];
      }
      const modelName =
        (typeof fields.model === 'string' && fields.model) ||
        deps.router().defaultModelForKind('video')?.name;
      if (!modelName) throw AyaErrors.missingModel();
      const { model, backend } = deps.router().route(modelName, 'video');
      routedModel = model.name;
      routedBackend = backend.name;
      const prompt = typeof fields.prompt === 'string' ? fields.prompt.trim() : '';
      if (!prompt) throw AyaErrors.invalidRequest('missing "prompt"', 'prompt');
      const imageMode = parseImageMode(fields.image_mode);
      if (imageMode === 'first_frame' && !image) {
        throw AyaErrors.invalidRequest('image_mode "first_frame" requires an "image"', 'image');
      }
      const sizeSpec = parseSizeSpec(fields.size, SIZE_PRESETS['480p']!);
      const draftSpec = fields.draft_size !== undefined ? parseSizeSpec(fields.draft_size, sizeSpec) : undefined;
      const durationS = parseDuration(fields.duration);
      const format = parseFormat(fields.format);
      const seed = fields.seed !== undefined && fields.seed !== null && fields.seed !== '' ? String(fields.seed) : '-1';
      const plan = planRender({ size: sizeSpec, draftSize: draftSpec, durationS, firstFrame: imageMode === 'first_frame' });
      const task = deps.videoJobs.submit({
        model: model.name,
        backend: backend.name,
        prompt,
        imageMode,
        format,
        image,
        seed,
        plan,
        echo: {
          size: `${sizeSpec.width}x${sizeSpec.height}`,
          duration: durationS,
          fps: plan.fps,
          frames: plan.frames,
          format,
          image_mode: imageMode,
          has_image: !!image,
          hires: plan.hires
            ? { draft: `${plan.hires.draft.width}x${plan.hires.draft.height}`, target: `${plan.hires.target.width}x${plan.hires.target.height}` }
            : null,
        },
        keyId,
      });
      deps.stats.enqueue({
        request_id: newRequestId(),
        ts_start: tsStart,
        ts_end: nowMs(),
        client_addr: (req.headers['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim() || req.ip || '',
        key_id: keyId,
        endpoint: 'video',
        api_path: requestPath(req),
        model: model.name,
        backend: backend.name,
        is_stream: false,
        status_code: 202,
        ok: true,
        latency_ms: nowMs() - tsStart,
        backend_ms: 0,
        tokens_estimated: false,
        req_bytes: 0,
        resp_bytes: 0,
        req_summary: { video_id: task.id, prompt: prompt.slice(0, 200), size: `${sizeSpec.width}x${sizeSpec.height}`, duration: durationS, frames: plan.frames, image_mode: imageMode, format },
        timeline: { queue: 0, backend_start: 0, backend_ttfb: 0, total: nowMs() - tsStart },
      });
      reply.code(202);
      return videoTaskObject(task);
    } catch (err) {
      recordRejected({ deps, req, endpoint: 'video', keyId, model: routedModel, backend: routedBackend, err, tsStart });
      sendError(reply, err);
    }
  });

  app.get('/v1/video', { preHandler: guardApi }, async (req) => {
    const q = req.query as Record<string, string | undefined>;
    const limit = Math.min(200, Math.max(1, Number(q.limit) || 50));
    const offset = Math.max(0, Number(q.offset) || 0);
    return { object: 'list', data: deps.videos.list({ limit, offset }).map(videoTaskObject) };
  });

  app.get<{ Params: { id: string } }>('/v1/video/:id', { preHandler: guardApi }, async (req, reply) => {
    const t = deps.videos.get(req.params.id);
    if (!t) {
      sendError(reply, new AyaError(404, 'invalid_request_error', 'video_not_found', `video task "${req.params.id}" not found`));
      return;
    }
    return videoTaskObject(t);
  });

  app.get<{ Params: { id: string } }>('/v1/video/:id/content', { preHandler: guardApi }, async (req, reply) => {
    const t = deps.videos.get(req.params.id);
    if (!t) {
      sendError(reply, new AyaError(404, 'invalid_request_error', 'video_not_found', `video task "${req.params.id}" not found`));
      return;
    }
    if (t.status !== 'succeeded' || !t.out_path || !existsSync(t.out_path)) {
      sendError(reply, new AyaError(409, 'invalid_request_error', 'video_not_ready', `task status is "${t.status}", video file not available`));
      return;
    }
    reply
      .header('content-type', t.format === 'mp4' ? 'video/mp4' : 'video/webm')
      .header('content-length', statSync(t.out_path).size)
      .header('content-disposition', `inline; filename="${t.id}.${t.format}"`);
    return reply.send(createReadStream(t.out_path));
  });

  app.delete<{ Params: { id: string } }>('/v1/video/:id', { preHandler: guardApi }, async (req) => {
    return deps.videoJobs.cancel(req.params.id);
  });

  // ============ 管理 / 统计 API（/api/v1/*，鉴权同 /v1）============

  app.get('/api/v1/backends', { preHandler: guardUi }, async () => ({
    backends: deps.manager.allStatus(),
  }));

  app.post<{ Params: { name: string } }>('/api/v1/backends/:name/start', { preHandler: guardUi }, async (req, reply) => {
    try {
      await deps.manager.startBackend(req.params.name);
      return { backend: req.params.name, status: deps.manager.getRuntime(req.params.name)?.state };
    } catch (err) {
      sendError(reply, err);
    }
  });

  app.post<{ Params: { name: string } }>('/api/v1/backends/:name/stop', { preHandler: guardUi }, async (req, reply) => {
    try {
      await deps.manager.stopBackend(req.params.name, 'manual');
      return { backend: req.params.name, status: deps.manager.getRuntime(req.params.name)?.state };
    } catch (err) {
      sendError(reply, err);
    }
  });

  app.post<{ Params: { name: string } }>('/api/v1/backends/:name/restart', { preHandler: guardUi }, async (req, reply) => {
    try {
      await deps.manager.restartBackend(req.params.name);
      return { backend: req.params.name, status: deps.manager.getRuntime(req.params.name)?.state };
    } catch (err) {
      sendError(reply, err);
    }
  });

  // —— 模型主动加载 / 卸载 ——
  app.post<{ Params: { name: string }; Querystring: { wait?: string; timeout_ms?: string } }>(
    '/api/v1/models/:name/load',
    { preHandler: guardUi },
    async (req, reply) => {
      try {
        const wait = req.query.wait !== 'false';
        const timeoutMs = req.query.timeout_ms ? Number(req.query.timeout_ms) : 600_000;
        const r = await deps.loadModel(req.params.name, wait, timeoutMs);
        reply.code(r.status);
        return r.body;
      } catch (err) {
        sendError(reply, err);
      }
    },
  );

  app.post<{ Params: { name: string }; Querystring: { force?: string } }>(
    '/api/v1/models/:name/unload',
    { preHandler: guardUi },
    async (req, reply) => {
      try {
        const r = await deps.unloadModel(req.params.name, req.query.force === 'true');
        reply.code(r.status);
        return r.body;
      } catch (err) {
        sendError(reply, err);
      }
    },
  );

  // —— 资源快照 ——
  app.get('/api/v1/resources', { preHandler: guardUi }, async () => {
    const snap = deps.resources.snapshot();
    return {
      ts: snap.ts,
      mem: { total_mb: snap.mem_total_mb, free_mb: snap.mem_free_mb },
      hw: probeHardware(),
      reserved: deps.resources.reservedEntries(),
      loading: deps.resources.loadingBackend(),
      load_ops: deps.resources.activeLoadOps(),
    };
  });

  // —— 配置视角模型列表 ——
  app.get('/api/v1/models', { preHandler: guardUi }, async () => ({
    models: deps.router().listModels(),
  }));

  // —— 配置热加载 ——
  app.post('/api/v1/config/reload', { preHandler: guardUi }, async (req, reply) => {
    try {
      const r = await deps.reloadConfig();
      reply.code(r.status);
      return r.body;
    } catch (err) {
      sendError(reply, err);
    }
  });

  // —— 事件 ——
  app.get<{ Querystring: { backend?: string; limit?: string } }>(
    '/api/v1/events',
    { preHandler: guardUi },
    async (req) => ({
      events: queryEvents(deps.store, { backend: req.query.backend, limit: Math.min(Number(req.query.limit ?? 100), 1000) }),
    }),
  );

  // —— 统计概览 ——
  app.get<{ Querystring: Record<string, string> }>('/api/v1/stats/summary', { preHandler: guardUi }, async (req) => {
    const q = req.query;
    return querySummary(deps.store, {
      ...parseRange(q),
      model: q.model,
      endpoint: q.endpoint,
    });
  });

  // —— 趋势序列 ——
  app.get<{ Querystring: Record<string, string> }>('/api/v1/stats/series', { preHandler: guardUi }, async (req) => {
    const q = req.query;
    const range = parseRange(q);
    const granularity = (q.granularity as Granularity) || autoGranularity(range.from, range.to);
    const metric = (q.metric as Metric) || 'requests';
    return {
      granularity,
      metric,
      series: querySeries(deps.store, { ...range, model: q.model, endpoint: q.endpoint }, granularity, metric),
    };
  });

  // —— 请求明细 ——
  app.get<{ Querystring: Record<string, string> }>('/api/v1/stats/requests', { preHandler: guardUi }, async (req) => {
    const q = req.query;
    return queryRequests(deps.store, {
      ...parseRange(q),
      model: q.model,
      endpoint: q.endpoint,
      status: q.status as 'ok' | 'fail' | undefined,
      stream: q.stream === '1' ? true : q.stream === '0' ? false : undefined,
      page: Math.max(1, Number(q.page ?? 1)),
      page_size: Math.min(200, Math.max(1, Number(q.page_size ?? 50))),
    });
  });

  // —— 单请求详情 ——
  app.get<{ Params: { id: string } }>('/api/v1/stats/requests/:id', { preHandler: guardUi }, async (req, reply) => {
    const detail = queryRequestDetail(deps.store, req.params.id);
    if (!detail) {
      reply.code(404).send(AyaErrors.modelNotFound(req.params.id).toJSON());
      return;
    }
    return detail;
  });

  // —— 清理过期请求明细 ——
  // body: { before: <epoch ms>, dry_run?: boolean }。dry_run 只返回将删条数（前端确认框用），
  // 实际删除同时按同一时间点清理 backend_events，与每日 retention 行为一致。
  app.post('/api/v1/stats/requests/purge', { preHandler: guardUi }, async (req) => {
    // 全局透传解析器把 body 留成原始流，这里自行缓冲 JSON
    const chunks: Buffer[] = [];
    for await (const c of req.raw) chunks.push(c as Buffer);
    let body: { before?: unknown; dry_run?: unknown } = {};
    if (chunks.length) {
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        throw AyaErrors.invalidRequest('request body must be JSON');
      }
    }
    const before = Number(body.before);
    if (!Number.isFinite(before) || before <= 0) {
      throw AyaErrors.invalidRequest('"before" must be an epoch-ms timestamp', 'before');
    }
    if (before > nowMs()) {
      throw AyaErrors.invalidRequest('"before" must not be in the future', 'before');
    }
    const dryRun = body.dry_run === true;
    const counts = purgeBefore(deps.store, before, dryRun);
    if (dryRun) {
      return { dry_run: true, before, would_delete: counts.requests, events_would_delete: counts.events };
    }
    logger.info({ before, deleted: counts.requests, events_deleted: counts.events }, 'manual stats purge');
    return { dry_run: false, before, deleted: counts.requests, events_deleted: counts.events };
  });

  // —— 后端维度统计 ——
  app.get<{ Querystring: Record<string, string> }>('/api/v1/stats/backends', { preHandler: guardUi }, async (req) => ({
    backends: queryBackendStats(deps.store, parseRange(req.query)),
  }));
}
