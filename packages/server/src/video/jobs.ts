/**
 * /v1/video 任务管理器：SQLite 持久队列 + 单 worker 串行消费（GPU 一次只跑一个视频）。
 *
 * 流程：submit 落库(queued) → worker 取任务(processing) → manager.acquireCli 过并发闸门与
 * 内存准入 → runCli spawn sd-cli（onLine 解析阶段进度）→ 成片落 video.dir/<id>.<ext>
 * （mp4 走 ffmpeg 后转）→ succeeded/failed。重启时未完成任务标 failed（不自动续跑，避免
 * 无人值守时重启即烧几十分钟 GPU）。
 */
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { newId, AyaError, type AppConfig, type ModelRouter } from '@aya/core';
import type { BackendManager } from '../backend/manager.js';
import { runCli } from '../backend/cli-runner.js';
import type { StatsWriter } from '../stats/writer.js';
import { logger } from '../log.js';
import { VideoStore, type VideoTaskRow } from './store.js';
import { hiresArgs, type RenderPlan } from './params.js';

export interface VideoSubmitInput {
  model: string;
  backend: string;
  prompt: string;
  imageMode: 'reference' | 'first_frame';
  format: 'webm' | 'mp4';
  /** 参考图/首帧字节（已解码） */
  image?: { ext: string; data: Buffer };
  seed: string;
  plan: RenderPlan;
  /** 回显给客户端的参数摘要（含原始 size/duration 请求值） */
  echo: Record<string, unknown>;
  keyId?: string;
}

export interface VideoJobDeps {
  store: VideoStore;
  manager: BackendManager;
  router: () => ModelRouter;
  config: () => AppConfig;
  stats: StatsWriter;
  logDir: string;
}

/** sd-cli 日志行 → 阶段进度（粗粒度即可，进度条本身是 \r 刷新不进阶段） */
// 二阶段放大起点。sd-cli 实际输出：
//   [I] video latent Latent (bicubic) spatial upscale: 80x46x17x24 -> 120x68x17x24
//   [I] video latent spatial upscale refine: scheduler_steps=10, denoising_strength=0.40 ...
// 注意别用 /hires/i：--hires 参数回显也在日志里，会提前误判第二阶段。
const HIRES_BEGIN = /latent .*spatial upscale:/;
const STAGE_PATTERNS: Array<[RegExp, number, string]> = [
  [/get_learned_condition completed/, 15, 'encoding_text'],
  [/generate_video \d+x/, 20, 'sampling'],
  [/sampling completed/, 60, 'sampling_done'],
  [HIRES_BEGIN, 62, 'hires_sampling'],
  [/decode_first_stage completed/, 90, 'decoding'],
  [/audio VAE decode completed/, 93, 'decoding_audio'],
  [/save result video/, 97, 'saving'],
];

/** 进度解析的纯函数形态（便于单测）：返回推进后的状态与是否变化 */
export interface ProgressState {
  progress: number;
  stage: string;
  hiresPhase: boolean;
}

export function advanceProgress(
  line: string,
  prev: ProgressState,
): ProgressState & { changed: boolean } {
  // 采样步进度条（sd-cli 以 \r 刷新，cli-runner 已按行切分）：`|===>  |  3/20 - 13.2s/it`
  // 采样占整体耗时 ~90%，不用步数推就只有 20% 一刀切，轮询拿不到细粒度进度。
  // 两阶段时第二阶段步数从 1/N 重来，按 hiresPhase 映射到 62→88 区间。
  const step = /(\d+)\/(\d+)\s+-\s+[\d.]+s\/it/.exec(line);
  if (step) {
    const frac = Number(step[1]) / Number(step[2]);
    // 步数封顶到 58（二阶段 88），给紧随其后的 sampling completed(60)/decode(90) 留出推进位
    const p = prev.hiresPhase ? Math.round(62 + frac * 26) : Math.round(20 + frac * 38);
    if (p <= prev.progress) return { ...prev, changed: false };
    return {
      progress: p,
      stage: prev.hiresPhase ? 'hires_sampling' : 'sampling',
      hiresPhase: prev.hiresPhase,
      changed: true,
    };
  }
  const hiresPhase = prev.hiresPhase || HIRES_BEGIN.test(line);
  for (const [re, progress, stage] of STAGE_PATTERNS) {
    if (!re.test(line)) continue;
    if (stage === prev.stage && progress <= prev.progress) return { ...prev, hiresPhase, changed: false };
    return { progress, stage, hiresPhase, changed: true };
  }
  return { ...prev, hiresPhase, changed: hiresPhase !== prev.hiresPhase };
}

export class VideoJobManager {
  private wake: (() => void) | undefined;
  private running = false;
  private loopDone: Promise<void> | undefined;
  private retentionTimer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: VideoJobDeps) {}

  start(): void {
    const { store, config } = this.deps;
    mkdirSync(config().video.dir, { recursive: true });
    const n = store.markInterrupted();
    if (n) logger.warn({ n }, 'video tasks interrupted by restart, marked failed');
    this.purgeRetention();
    this.running = true;
    this.loopDone = this.loop();
    this.retentionTimer = setInterval(() => this.purgeRetention(), 86400_000);
    this.retentionTimer.unref();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.wake?.();
    await this.loopDone;
    if (this.retentionTimer) clearInterval(this.retentionTimer);
  }

  /** 提交任务（路由与参数校验在路由层已完成）；返回任务 id */
  submit(input: VideoSubmitInput): VideoTaskRow {
    const { store, config } = this.deps;
    if (store.countActive() >= config().video.max_queue) {
      throw new AyaError(429, 'rate_limit_exceeded', 'queue_full', `video queue full (max_queue=${config().video.max_queue})`);
    }
    const id = newId('vid');
    let imagePath: string | undefined;
    if (input.image) {
      mkdirSync(config().video.dir, { recursive: true });
      imagePath = path.join(config().video.dir, `${id}.input${input.image.ext}`);
      writeFileSync(imagePath, input.image.data);
    }
    store.create({
      id,
      model: input.model,
      backend: input.backend,
      prompt: input.prompt,
      params: { ...input.echo, plan: input.plan, seed: input.seed },
      imageMode: input.imageMode,
      format: input.format,
      imagePath,
      keyId: input.keyId,
    });
    this.wake?.();
    return store.get(id)!;
  }

  /** 排队中可直接取消；生成中不支持中断（sd-cli 子进程由 runCli 持有） */
  cancel(id: string): { canceled?: boolean; deleted?: boolean } {
    const { store } = this.deps;
    const t = store.get(id);
    if (!t) throw new AyaError(404, 'invalid_request_error', 'video_not_found', 'video task not found');
    if (t.status === 'processing') {
      throw new AyaError(409, 'invalid_request_error', 'video_in_progress', 'task is generating; cannot cancel mid-run');
    }
    if (t.status === 'queued') {
      store.update(id, { status: 'canceled', finished_at: Date.now(), progress: 0 });
      this.cleanupFiles(t);
      return { canceled: true };
    }
    // 终态：删除任务与产物
    store.remove(id);
    this.cleanupFiles(t);
    return { deleted: true };
  }

  private cleanupFiles(t: VideoTaskRow): void {
    for (const p of [t.out_path, t.image_path]) {
      if (p) rmSync(p, { force: true });
    }
  }

  private purgeRetention(): void {
    const { store, config } = this.deps;
    const cutoff = Date.now() - config().video.retention_days * 86400_000;
    const purged = store.purgeOlderThan(cutoff);
    for (const t of purged) this.cleanupFiles(t);
    if (purged.length) logger.info({ n: purged.length }, 'video retention cleanup');
  }

  private async loop(): Promise<void> {
    while (this.running) {
      const task = this.deps.store.nextQueued();
      if (!task) {
        await new Promise<void>((resolve) => {
          this.wake = resolve;
        });
        this.wake = undefined;
        continue;
      }
      await this.runTask(task);
    }
  }

  private async runTask(task: VideoTaskRow): Promise<void> {
    const { store, manager, router, config, stats, logDir } = this.deps;
    const t0 = Date.now();
    store.update(task.id, { status: 'processing', started_at: t0, progress: 5, stage: 'starting' });
    let lease;
    let backendMs = 0;
    try {
      const params = JSON.parse(task.params) as { plan: RenderPlan } & Record<string, unknown>;
      const plan = params.plan;
      const backend = manager.getConfig(task.backend) ?? router().resolveBackend(task.backend);
      // 参考图条件（Ref2VA）用 ref2va 权重；无图（T2VA）与首帧（I2VA）用 fl2va。
      // 注意 cfg 字段名不能叫 dit_model——interpolateArgs 会先用 cfg 同名字段替换 {dit_model} 占位符。
      const ref2va = task.image_mode === 'reference' && !!task.image_path;
      const dit = (ref2va ? backend.dit_model_ref2va : backend.dit_model_fl2va) as string | undefined;
      if (!dit) throw new Error(`backend "${task.backend}" missing ${ref2va ? 'dit_model_ref2va' : 'dit_model_fl2va'} config`);

      lease = await manager.acquireCli(task.backend);
      let lastProgress = 5;
      let lastStage = 'starting';
      let hiresPhase = false;
      const tBackend0 = Date.now();
      let result;
      try {
        result = await runCli(backend, logDir, {
          vars: {
            dit_model: dit,
            ref_flag: ref2va ? '-r' : '-i',
            prompt: task.prompt,
            width: String(plan.width),
            height: String(plan.height),
            frames: String(plan.frames),
            fps: String(plan.fps),
            seed: String(params.seed ?? '-1'),
          },
          extraArgs: hiresArgs(plan),
          refImages: task.image_path ? [{ ext: path.extname(task.image_path), data: readFileSync(task.image_path) }] : [],
          outputPattern: 'output.webm',
          onLine: (line) => {
            const st = advanceProgress(line, { progress: lastProgress, stage: lastStage, hiresPhase });
            if (!st.changed) return;
            lastProgress = st.progress;
            lastStage = st.stage;
            hiresPhase = st.hiresPhase;
            store.update(task.id, { progress: st.progress, stage: st.stage });
          },
        });
      } finally {
        backendMs = Date.now() - tBackend0;
        lease.release();
      }

      // 落盘成片（webm 原生；mp4 走 ffmpeg 后转）
      const dir = config().video.dir;
      let outPath = path.join(dir, `${task.id}.webm`);
      writeFileSync(outPath, result.outputs[0]!);
      if (task.format === 'mp4') {
        store.update(task.id, { progress: 98, stage: 'wrapping' });
        const mp4 = path.join(dir, `${task.id}.mp4`);
        await ffmpegToMp4(outPath, mp4, plan.hires ? plan.hires.target.width : plan.width, plan.hires ? plan.hires.target.height : plan.height);
        rmSync(outPath, { force: true });
        outPath = mp4;
      }
      const size = statSync(outPath).size;
      store.update(task.id, { status: 'succeeded', finished_at: Date.now(), progress: 100, stage: 'done', out_path: outPath, out_size: size });
      if (task.image_path) rmSync(task.image_path, { force: true });
      logger.info({ id: task.id, ms: Date.now() - t0, out: outPath, size }, 'video task succeeded');
      this.recordGen(task, t0, backendMs, true);
    } catch (e) {
      const msg = (e as Error).message ?? 'unknown error';
      store.update(task.id, { status: 'failed', finished_at: Date.now(), error: msg.slice(0, 500) });
      if (task.image_path) rmSync(task.image_path, { force: true });
      logger.error({ id: task.id, err: msg }, 'video task failed');
      this.recordGen(task, t0, backendMs, false, msg);
    }
  }

  /** 生成完成补记一条统计（endpoint=video_generate，看板按后端维度能看到真实生成耗时） */
  private recordGen(task: VideoTaskRow, t0: number, backendMs: number, ok: boolean, err?: string): void {
    const tsEnd = Date.now();
    this.deps.stats.enqueue({
      request_id: `gen_${task.id}`,
      ts_start: t0,
      ts_end: tsEnd,
      client_addr: '',
      key_id: task.key_id ?? undefined,
      endpoint: 'video_generate',
      model: task.model,
      backend: task.backend,
      is_stream: false,
      status_code: ok ? 200 : 500,
      ok,
      error: err ? err.slice(0, 300) : undefined,
      latency_ms: tsEnd - t0,
      backend_ms: backendMs,
      tokens_estimated: false,
      req_bytes: 0,
      resp_bytes: 0,
      req_summary: { video_id: task.id, params: safeJson(task.params) },
      timeline: { queue: 0, backend_start: 0, backend_ttfb: backendMs, total: tsEnd - t0 },
    });
  }
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

/** webm(VP8+PCM) → mp4(H.264+AAC)。码率按像素量缩放（libopenh264 不支持 crf，用 -b:v） */
function ffmpegToMp4(webm: string, mp4: string, width: number, height: number): Promise<void> {
  const kbps = Math.min(12000, Math.max(2000, Math.round((width * height * 5000) / 921600)));
  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', webm,
    '-c:v', 'libopenh264', '-b:v', `${kbps}k`, '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '160k',
    '-movflags', '+faststart',
    mp4,
  ];
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let errText = '';
    proc.stderr!.on('data', (c: Buffer) => {
      if (errText.length < 2000) errText += c.toString('utf8');
    });
    proc.on('error', (e) => reject(new Error(`ffmpeg spawn failed: ${e.message}（mp4 需要 ffmpeg，或改用 format=webm）`)));
    proc.on('exit', (code) =>
      code === 0 ? resolve() : reject(new Error(`ffmpeg exit ${code}: ${errText.trim().slice(0, 300)}`)),
    );
  });
}
