import { Transform, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { request as undiciRequest, ProxyAgent, type Dispatcher } from 'undici';
import Busboy from 'busboy';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  AyaError,
  AyaErrors,
  SseUsageStreamParser,
  extractUsage,
  frameHasToken,
  frameText,
  newRequestId,
  upstreamAuthOverrides,
  type BackendConfig,
  type ModelConfig,
  type ProxyConfig,
  type RequestLog,
  type Usage,
} from '@aya/core';
import type { BackendManager, Lease } from '../backend/manager.js';
import { runCli, type CliRunOptions } from '../backend/cli-runner.js';
import type { StatsWriter } from '../stats/writer.js';
import type { VoiceStore } from '../voices/store.js';
import { logger } from '../log.js';
import type { PeekedRequest } from './peek.js';
import { audioDisposition, parseMultipartTts, pickTtsText } from './tts.js';
import { sanitizeRaw } from './peek.js';
import { createPlainFeeder } from './decode.js';
import { estimateStreamTokens, estimateTokens } from './estimate.js';

export interface ForwardContext {
  endpoint: string; // chat | completion | embedding | image | asr | tts
  req: FastifyRequest;
  reply: FastifyReply;
  manager: BackendManager;
  stats: StatsWriter;
  proxyCfg: ProxyConfig;
  keyId?: string;
  voices?: VoiceStore;
  /**
   * 网关自行合成请求体的请求（GET /v1/tts?input=…）：客户端没有 body，
   * 下发时方法改 POST，Content-Type / Content-Length 按合成后的 JSON 重算。
   */
  rewrite?: { method?: string; contentType?: string; contentLength?: number };
  /** 上游路径覆盖：tts 端点按 backend.endpoint_paths 定位（llama.cpp 把 /tts 挂在服务根，不在 /v1 下） */
  upstreamPath?: string;
  /** 入口是 llama.cpp 原生的 /tts：voice 按模型自带音色名理解，查不到自定义音色不报 404 */
  ttsNative?: boolean;
}

/**
 * 落统计用的请求路径：`req.url` 去掉查询串。
 * endpoint 是多对一的归类（image 同时挂 generations/edits、asr 挂 transcriptions/translations、
 * tts 挂 /v1/audio/speech 与 /v1/tts），排障要确认「这条请求走的哪条 API」只有路径本身说得清。
 */
export function requestPath(req: FastifyRequest): string {
  const url = req.url ?? '';
  const q = url.indexOf('?');
  return q === -1 ? url : url.slice(0, q);
}

// content-length 在转发时按客户端声明重新显式带上（见 forward 内的说明），
// 这里先摘掉再由业务代码决定是否回填
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'transfer-encoding', 'upgrade',
  'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'content-length', 'host',
]);

/** 转发响应头白名单（其余透传） */
const DROP_RESP_HEADERS = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-length']);

/** 旁路观察的缓冲上限（字符）：非流式 JSON 响应体 / 流式增量文本，够解析 usage 与估算即可 */
const JSON_OBS_MAX = 1_000_000;
const STREAM_TEXT_MAX = 1_000_000;

/**
 * 核心转发：透传请求体流 → 上游；响应按类型分流回传（SSE/二进制/JSON）。
 * 记录 TTFT / usage / 字节数，组装 RequestLog 异步落库。
 */
export async function forward(
  ctx: ForwardContext,
  model: ModelConfig,
  backend: BackendConfig,
  peeked: PeekedRequest,
): Promise<void> {
  const { req, reply, manager, stats, endpoint } = ctx;
  const requestId = newRequestId();
  const tsStart = Date.now();
  reply.header('X-Aya-Request-Id', requestId);
  // 实际选中了谁：不带 model 的端点（/v1/tts）靠 default 兜底，调用方需要能确认
  reply.header('X-Aya-Model', model.name);
  reply.header('X-Aya-Backend', backend.name);

  const clientAddr =
    (req.headers['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim() || req.ip || '';

  let lease: Lease | undefined;
  let queueMs = 0;
  let usage: Usage | undefined;
  /** 首个「含 token 的帧」与「响应体首字节」，都以 tsStart 为基准；前者才是 TTFT */
  let firstTokenMs: number | undefined;
  let firstByteMs: number | undefined;
  let statusCode = 500;
  let errorMsg: string | undefined;
  let isStream = false;
  let reqSummary: Record<string, unknown> = {};
  let reqBytes = 0;
  let respBytes = 0;
  let backendMs = 0;
  let backendTtfb = 0;
  let tokensEstimated = false;
  /** 流式增量文本（上游不带 usage 时的估算素材） */
  let streamText = '';
  // 失败排障：请求体头部（peek 阶段捕获）+ 上游错误响应头部（observer 捕获）
  const rawCfg = ctx.proxyCfg.log_raw_on_error ? ctx.proxyCfg.raw_log_max_bytes : 0;
  let reqRaw = rawCfg ? peeked.rawHead : undefined;
  let respRaw: string | undefined;
  /** 错误响应头部：取「解码后的明文」，压缩响应才不会存成一团乱码 */
  const respHead: string[] = [];
  let respHeadSize = 0;

  const finish = (code: number, err?: string): void => {
    const tsEnd = Date.now();
    const failed = !(code >= 200 && code < 400);
    // 认不出 token 帧的上游退回首字节计时，并在 timeline.ttft_source 标明，避免下游误读
    const ttftMs = firstTokenMs ?? firstByteMs;
    const log: RequestLog = {
      request_id: requestId,
      ts_start: tsStart,
      ts_end: tsEnd,
      client_addr: clientAddr,
      key_id: ctx.keyId,
      endpoint,
      api_path: requestPath(req),
      model: model.name,
      backend: backend.name,
      is_stream: isStream,
      status_code: code,
      ok: code >= 200 && code < 400,
      error: err,
      latency_ms: tsEnd - tsStart,
      backend_ms: backendMs,
      ttft_ms: ttftMs,
      prompt_tokens: usage?.prompt_tokens,
      completion_tokens: usage?.completion_tokens,
      total_tokens: usage?.total_tokens,
      cached_tokens: usage?.cached_tokens,
      tokens_estimated: tokensEstimated,
      req_bytes: reqBytes,
      resp_bytes: respBytes,
      req_summary: reqSummary,
      // chat 请求体前缀（≤200 字符）：与失败无关，正常返回也记，看板详情直接可见「问了什么」
      req_content: peeked.contentHead,
      req_raw: failed && reqRaw ? reqRaw.slice(0, rawCfg || undefined) : undefined,
      resp_raw: failed && respRaw ? respRaw : undefined,
      timeline: {
        queue: queueMs,
        backend_start: 0,
        backend_ttfb: backendTtfb,
        first_byte: firstByteMs ?? 0,
        ttft_source: ttftMs === undefined ? undefined : firstTokenMs !== undefined ? 'token' : 'first_byte',
        total: tsEnd - tsStart,
      },
    };
    stats.enqueue(log);
  };

  try {
    // 1. 使用路由层已窥探的结果（model/stream/摘要 + 可转发流）
    isStream = peeked.stream === true;
    reqSummary = peeked.fields;
    const upstreamBody = peeked.body;

    // 2. 租约（可能触发冷启动，请求在此等待就绪）
    const tAcquire0 = Date.now();
    lease = await manager.acquire(backend.name);
    queueMs = Date.now() - tAcquire0;

    // 3. 转发
    const targetUrl = upstreamUrl(backend, req.url, ctx.upstreamPath);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lk = k.toLowerCase();
      if (HOP_BY_HOP.has(lk)) continue;
      if (v !== undefined) headers[lk] = Array.isArray(v) ? v.join(', ') : v;
    }
    // Content-Length 必须显式带上（它在 HOP_BY_HOP 里被丢掉了）：
    // undici 只有在 body 流「已全部缓冲且已 end」时才推得出长度，否则退化成
    // Transfer-Encoding: chunked。而 gufo 不实现 chunked 请求体，收到该头直接
    // 400 malformed request（gufo src/cli/serve/http_server.cpp ParseContentLength）。
    // body 是逐字节透传的，客户端声明的长度就是上游要读的长度。
    // 网关合成过请求体（GET /v1/tts?input=）：客户端没带 body，长度与类型都按合成结果重算
    if (ctx.rewrite?.contentType) headers['content-type'] = ctx.rewrite.contentType;
    const rawClientLen = req.headers['content-length'];
    const clientLen = Array.isArray(rawClientLen) ? rawClientLen[0] : rawClientLen;
    if (ctx.rewrite?.contentLength !== undefined) {
      headers['content-length'] = String(ctx.rewrite.contentLength);
      reqBytes = ctx.rewrite.contentLength;
    } else if (clientLen) {
      headers['content-length'] = clientLen;
      reqBytes = Number(clientLen) || 0;
    }
    // 上游鉴权：auth 显式头 > api_key（Bearer）> 原样透传客户端 Authorization
    Object.assign(headers, upstreamAuthOverrides(backend));

    const abort = new AbortController();
    const tBackend0 = Date.now();
    let upstreamRes;
    try {
      upstreamRes = await undiciRequest(targetUrl, {
        method: (ctx.rewrite?.method ?? req.method) as never,
        headers,
        body: upstreamBody as unknown as Readable,
        signal: abort.signal,
        headersTimeout: Math.min(backend.start_timeout_ms, 300_000),
        bodyTimeout: ctx.proxyCfg.idle_response_timeout_ms,
        dispatcher: proxyDispatcher(backend.proxy),
      });
    } catch (e) {
      backendMs = Date.now() - tBackend0;
      const msg = (e as Error).message;
      // passthrough 无「启动」概念：连不上就是上游不可达
      if (backend.type === 'passthrough') {
        throw AyaErrors.upstreamUnreachable(backend.name, msg);
      }
      if (msg.includes('connect') || msg.includes('ECONNREFUSED') || msg.includes('socket hang up')) {
        throw AyaErrors.backendStartFailed(backend.name, `upstream unreachable: ${msg}`);
      }
      throw AyaErrors.backendStartFailed(backend.name, msg);
    }
    statusCode = upstreamRes.statusCode;
    const respHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(upstreamRes.headers)) {
      const lk = k.toLowerCase();
      if (DROP_RESP_HEADERS.has(lk)) continue;
      if (v !== undefined) respHeaders[lk] = Array.isArray(v) ? v.join(', ') : String(v);
    }
    const respCt = String(respHeaders['content-type'] ?? '');
    isStream = isStream || respCt.includes('text/event-stream');
    // GET /v1/tts?input= 的语义是「给我个语音文件」：补 Content-Disposition 让浏览器 / curl -O 直接落盘。
    // POST 客户端自己 -o，不加；上游已给的头不覆盖。
    if (
      endpoint === 'tts' && req.method === 'GET' &&
      statusCode >= 200 && statusCode < 300 && !respHeaders['content-disposition']
    ) {
      respHeaders['content-disposition'] = audioDisposition(respCt, requestId);
    }

    reply.raw.writeHead(statusCode, {
      ...respHeaders,
      'x-aya-request-id': requestId,
      // 这里绕过了 Fastify 的 reply，之前 reply.header() 设的头不会自动带出，必须显式补上
      'x-aya-model': model.name,
      'x-aya-backend': backend.name,
      ...(isStream ? { 'cache-control': 'no-cache', 'x-accel-buffering': 'no' } : {}),
    });

    backendTtfb = Date.now() - tBackend0;

    // 4. 旁路观察：usage / TTFT / 字节计数，不改写字节流
    // TTFT 必须落在首个「带 token 的帧」上：上游（gufo/llama.cpp 系）会先 flush 响应头 +
    // role-only 起始帧，空闲期还有 `: ping` 注释心跳，按首字节计时会把 prefill 算成 ~0。
    const isErrResp = statusCode >= 400;
    let jsonBuf = '';
    const sseParser = new SseUsageStreamParser((frame) => {
      if (firstTokenMs === undefined && frameHasToken(frame)) firstTokenMs = Date.now() - tsStart;
      if (streamText.length < STREAM_TEXT_MAX) streamText += frameText(frame);
    });
    // 压缩响应先解一份明文再解析：undici.request 不解压（只有 fetch 会），而远端 API 基本都按
    // 客户端 accept-encoding 回 gzip/br/zstd——直接喂压缩字节，SSE/JSON 一帧也解不出来，
    // tokens、TTFT、上游错误信息会集体落空。转发给客户端的仍是原始字节。
    const feeder = createPlainFeeder(respHeaders['content-encoding'], (text) => {
      if (respCt.includes('text/event-stream')) {
        sseParser.feed(text);
      } else if (respCt.includes('application/json') && jsonBuf.length < JSON_OBS_MAX) {
        jsonBuf += text;
      }
      if (rawCfg && isErrResp && respHeadSize < rawCfg) {
        respHead.push(text);
        respHeadSize += text.length;
      }
    });
    let firstByte = true;

    /** 观察收尾：固化 usage 与错误响应头部（幂等：flush 与 finally 各会调一次） */
    let obsFinalized = false;
    const finalizeObservation = (): void => {
      if (obsFinalized) return;
      obsFinalized = true;
      sseParser.flush();
      usage = sseParser.usage;
      if (rawCfg && isErrResp && !respRaw && respHeadSize > 0) {
        respRaw = sanitizeRaw(respHead.join('').slice(0, rawCfg));
      }
      if (!usage && jsonBuf) {
        try {
          usage = extractUsage(JSON.parse(jsonBuf));
        } catch {
          /* ignore */
        }
      }
    };

    const observer = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        if (firstByte) {
          firstByteMs = Date.now() - tsStart;
          firstByte = false;
        }
        respBytes += chunk.length;
        feeder.write(chunk);
        cb(null, chunk);
      },
      flush(cb) {
        // 解码是异步的：等明文全部吐出来再固化 usage，否则末尾的 usage chunk 会漏
        feeder.finish().then(
          () => {
            finalizeObservation();
            cb();
          },
          () => {
            finalizeObservation();
            cb();
          },
        );
      },
    });

    const clientAbort = (): void => abort.abort();
    reply.raw.on('close', clientAbort);
    let clientGone = false;
    try {
      await pipeline(upstreamRes.body as unknown as NodeJS.ReadableStream, observer, reply.raw);
    } catch (e) {
      const msg = (e as Error).message ?? '';
      // 客户端断开：reply 已销毁且未正常写完（含 head -c 提前断开、AbortError、Premature close）
      clientGone = (reply.raw.destroyed && !reply.raw.writableEnded) || (e as Error).name === 'AbortError';
      if (clientGone || msg.includes('abort') || msg.includes('Premature close') || msg.includes('aborted')) {
        errorMsg = 'client_abort';
        statusCode = 499;
      } else if (msg.includes('body timeout') || (e as Error).name === 'BodyTimeoutError') {
        errorMsg = 'upstream_stall';
        statusCode = 502;
      } else {
        errorMsg = msg || (e as Error).name;
        statusCode = 502;
      }
      logger.debug({ err: e, requestId }, 'stream pipeline ended with error');
    } finally {
      reply.raw.off('close', clientAbort);
      backendMs = Date.now() - tBackend0;
      // pipeline 中途出错（客户端断开、上游 stall）时 flush 不会执行：
      // 这里把解码收尾补齐，已收到的 usage / 错误响应头部不至于整段丢掉
      await feeder.finish();
      finalizeObservation();
    }

    // 5. 无 usage 时本地估算兜底（chat/completion）：非流式读响应 JSON，
    // 流式用累计下来的增量文本（上游不带 stream_options.include_usage 时末尾就没有 usage）
    if (!usage?.total_tokens && (endpoint === 'chat' || endpoint === 'completion') && statusCode === 200) {
      const est = isStream ? estimateStreamTokens(streamText) : estimateTokens(jsonBuf);
      if (est) {
        usage = est.usage;
        tokensEstimated = true;
      }
    }
    // 上游返回 4xx/5xx：error 列提取上游错误信息（列表页直接可读）
    if (statusCode >= 400 && !errorMsg) {
      errorMsg = upstreamErrorBrief(jsonBuf || respRaw || '', statusCode);
    }
    finish(statusCode, errorMsg);
  } catch (err) {
    const e = err instanceof AyaError ? err : new AyaError(500, 'server_error', 'internal', (err as Error).message);
    statusCode = e.status;
    errorMsg = e.code;
    if (!reply.sent && !reply.raw.headersSent) {
      reply.code(e.status).type('application/json').send(e.toJSON());
    }
    finish(statusCode, errorMsg);
  } finally {
    lease?.release();
  }
}

/** 上游 4xx/5xx 响应体 → error 列简报（优先 OpenAI 风格 error.message，否则截断原文） */
function upstreamErrorBrief(body: string, status: number): string {
  if (body) {
    try {
      const j = JSON.parse(body) as Record<string, unknown>;
      const err = j?.error as Record<string, unknown> | undefined;
      const msg = typeof err?.message === 'string' ? err.message : typeof j?.message === 'string' ? j.message : undefined;
      const code = typeof err?.code === 'string' ? err.code : undefined;
      if (msg) return `upstream_error: ${code ? `${code}: ` : ''}${msg.slice(0, 300)}`;
    } catch {
      /* 非 JSON 错误体 */
    }
    return `upstream_error: ${body.slice(0, 300)}`;
  }
  return `upstream_error: http ${status}`;
}

/**
 * 后端 proxy 配置 → undici ProxyAgent（按代理 URL 缓存复用连接池）。
 * https 上游经 CONNECT 隧道；热加载换代理 URL 时自然新建，旧实例随池空闲回收。
 */
const proxyAgents = new Map<string, ProxyAgent>();
export function proxyDispatcher(proxy?: string): Dispatcher | undefined {
  if (!proxy) return undefined;
  let agent = proxyAgents.get(proxy);
  if (!agent) {
    agent = new ProxyAgent(proxy);
    proxyAgents.set(proxy, agent);
  }
  return agent;
}

/** base_url 已含 /v1 前缀；originalUrl 去掉 /v1 避免重复 */
export function upstreamUrl(backend: BackendConfig, originalUrl: string, pathOverride?: string): string {
  const base = new URL(backend.base_url!);
  // 覆盖路径按上游**服务根**解析，不带 base_url 里的路径前缀：llama.cpp 的 /tts 就挂在根上。
  // 客户端的 query 不再重复带上——参数已由网关整形进请求体。
  if (pathOverride) return new URL(pathOverride, base.origin).toString();
  const basePath = base.pathname.replace(/\/+$/, '');
  let path = originalUrl.split('?')[0]!;
  if (path.startsWith('/v1/')) path = path.slice(3);
  const url = new URL(basePath + path, base);
  const q = originalUrl.split('?')[1];
  if (q) url.search = q;
  return url.toString();
}

/** 读取整个流为 Buffer（上限 maxBytes，超限 413） */
export async function readAll(stream: NodeJS.ReadableStream, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of stream) {
    size += (c as Buffer).length;
    if (size > maxBytes) throw AyaErrors.payloadTooLarge(maxBytes);
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

/**
 * cli 型后端转发：请求体整体缓冲 → 按端点提取参数 → spawn 一次性命令生成文件 → 读回并回传。
 * - tts：input/voice → 音频文件，Content-Type = output_content_type（默认 audio/wav）。
 * - image：prompt/size/n/seed → OpenAI images JSON（b64_json 数组）。
 */
export async function forwardCli(
  ctx: ForwardContext,
  model: ModelConfig,
  backend: BackendConfig,
  peeked: PeekedRequest,
): Promise<void> {
  const { req, reply, manager, stats } = ctx;
  const requestId = newRequestId();
  const tsStart = Date.now();
  reply.header('X-Aya-Request-Id', requestId);
  // 实际选中了谁：不带 model 的端点（/v1/tts）靠 default 兜底，调用方需要能确认
  reply.header('X-Aya-Model', model.name);
  reply.header('X-Aya-Backend', backend.name);
  const clientAddr =
    (req.headers['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim() || req.ip || '';

  let lease: Lease | undefined;
  let queueMs = 0;
  let statusCode = 500;
  let errorMsg: string | undefined;
  let reqBytes = 0;
  let respBytes = 0;
  let backendMs = 0;
  let reqSummary: Record<string, unknown> = peeked.fields;
  const rawCfg = ctx.proxyCfg.log_raw_on_error ? ctx.proxyCfg.raw_log_max_bytes : 0;
  let reqRaw = rawCfg ? peeked.rawHead : undefined;

  const finish = (code: number, err?: string): void => {
    const tsEnd = Date.now();
    stats.enqueue({
      request_id: requestId,
      ts_start: tsStart,
      ts_end: tsEnd,
      client_addr: clientAddr,
      key_id: ctx.keyId,
      endpoint: ctx.endpoint,
      api_path: requestPath(req),
      model: model.name,
      backend: backend.name,
      is_stream: false,
      status_code: code,
      ok: code >= 200 && code < 400,
      error: err,
      latency_ms: tsEnd - tsStart,
      backend_ms: backendMs,
      tokens_estimated: false,
      req_bytes: reqBytes,
      resp_bytes: respBytes,
      req_summary: reqSummary,
      req_raw: err && reqRaw ? reqRaw.slice(0, rawCfg || undefined) : undefined,
      timeline: { queue: queueMs, backend_start: 0, backend_ttfb: backendMs, total: tsEnd - tsStart },
    });
  };

  try {
    // 1. 整体缓冲请求体
    const bodyBuf = await readAll(peeked.body, ctx.proxyCfg.max_upload_bytes);
    reqBytes = bodyBuf.length;

    // 2. 按端点解析参数 → runCli 选项
    let runOpts: CliRunOptions;
    let render: (r: import('../backend/cli-runner.js').CliRunResult) => void;
    if (ctx.endpoint === 'image') {
      const contentType = String(req.headers['content-type'] ?? '');
      let prompt = '';
      let size: unknown;
      let nRaw: unknown;
      let seedRaw: unknown;
      let negative: unknown;
      let refs: { ext: string; data: Buffer }[] = [];
      if (contentType.startsWith('multipart/')) {
        // /v1/images/edits（OpenAI multipart）：prompt 字段 + image/image[] 文件部分
        const mp = await parseMultipartBuffered(bodyBuf, req.headers);
        prompt = mp.fields.prompt ?? '';
        size = mp.fields.size;
        nRaw = mp.fields.n;
        seedRaw = mp.fields.seed;
        negative = mp.fields.negative_prompt;
        refs = mp.refs;
      } else {
        const j = parseJson(bodyBuf);
        prompt = typeof j.prompt === 'string' ? j.prompt : '';
        size = j.size;
        nRaw = j.n;
        seedRaw = j.seed;
        negative = j.negative_prompt;
        // JSON 形态的编辑请求（如 OpenAI SDK images.edit 走 JSON 时）：image 为 base64 字符串或其数组
        refs = decodeRefImages(j.image ?? j.image_b64);
      }
      if (!prompt.trim()) {
        throw AyaErrors.invalidRequest(
          contentType.startsWith('multipart/') ? 'missing "prompt" field for image edit' : 'missing "prompt" for image generation',
          'prompt',
        );
      }
      const { width, height } = parseSize(size);
      const n = Number.isInteger(Number(nRaw)) && Number(nRaw) >= 1 ? Number(nRaw) : 1;
      const seed = seedRaw !== undefined && seedRaw !== null && seedRaw !== '' ? String(seedRaw) : '-1';
      reqSummary = {
        ...reqSummary,
        prompt_chars: prompt.length,
        size: size ?? `${width}x${height}`,
        n,
        ...(refs.length ? { ref_images: refs.length } : {}),
      };
      reqRaw = rawCfg ? reqRaw ?? prompt.slice(0, rawCfg) : reqRaw;
      runOpts = {
        vars: {
          prompt,
          width: String(width),
          height: String(height),
          seed,
          batch_count: String(n),
          negative_prompt: typeof negative === 'string' ? negative : '',
        },
        refImages: refs,
        outputPattern: 'output_%03d.png',
      };
      render = (r) => {
        respBytes = r.outputs.reduce((s, b) => s + b.length, 0);
        statusCode = 200;
        reply.code(200).type('application/json').send({
          created: Math.floor(tsStart / 1000),
          data: r.outputs.map((b) => ({ b64_json: b.toString('base64') })),
        });
      };
    } else {
      // tts：文本按 llama.cpp 语义取 input → prompt → text（/v1/tts 入口已在网关归一为 peeked.input，
      // 从 /v1/audio/speech 走到这里时再自己取一遍）
      const ctype = String(req.headers['content-type'] ?? '');
      let inputText: string | undefined = peeked.input;
      // voice 有两个来源：网关已归一的（/v1/tts 入口，含 ?voice=），或本函数自己从请求体里取的
      let voice: string | undefined = peeked.voice;
      let speakerRef = peeked.speakerRef;
      if (inputText === undefined) {
        if (ctype.startsWith('multipart/')) {
          // multipart（llama.cpp 的 input + speaker_ref 文件形态）：字段取文本，文件取音色
          const mp = await parseMultipartTts(bodyBuf, req.headers);
          inputText = pickTtsText(mp.fields);
          speakerRef = mp.speakerRef;
          if (typeof mp.fields.voice === 'string' && mp.fields.voice.trim()) voice = mp.fields.voice.trim();
        } else {
          const src: Record<string, unknown> = tryParseJson(bodyBuf) ?? { input: bodyBuf.toString('utf8') };
          inputText = pickTtsText(src);
          if (typeof src.voice === 'string' && src.voice.trim()) voice = src.voice.trim();
        }
      }
      if (!inputText?.trim()) throw AyaErrors.missingInput('tts');
      reqSummary.input_chars = inputText.length;
      reqRaw = rawCfg ? reqRaw ?? inputText.slice(0, rawCfg) : reqRaw;
      // 参考音色：自定义音色库（id 或 name）优先；查不到时——
      //   · /tts 入口：voice 是模型自带音色名（llama.cpp 语义），一次性命令没有注入位，记进摘要即可
      //   · /v1/audio/speech 入口：维持 404 voice_not_found
      // 都没有则退回请求里上传的 speaker_ref / speaker_ref_b64（落盘成 {speaker_file}）
      let speakerFile: string | undefined;
      if (voice) {
        const v = ctx.voices?.get(voice) ?? ctx.voices?.findByName(voice);
        if (v) {
          speakerFile = v.path;
          reqSummary.voice = v.id;
        } else if (!ctx.ttsNative) {
          throw AyaErrors.voiceNotFound(voice);
        } else {
          reqSummary.voice = voice;
        }
      }
      runOpts = { inputText, speakerFile, speakerBytes: speakerFile ? undefined : speakerRef };
      render = (r) => {
        const outType = backend.output_content_type ?? 'audio/wav';
        respBytes = r.output.length;
        statusCode = 200;
        const out = reply
          .code(200)
          .header('content-type', outType)
          .header('content-length', respBytes);
        // GET /v1/tts?input= 形态：落成语音文件
        if (req.method === 'GET') out.header('content-disposition', audioDisposition(outType, requestId));
        out.send(r.output);
      };
    }

    // 3. 租约（并发闸门 + 内存准入）
    const tAcquire0 = Date.now();
    lease = await manager.acquireCli(backend.name);
    queueMs = Date.now() - tAcquire0;

    // 4. 执行一次性命令
    const tBackend0 = Date.now();
    let result;
    try {
      result = await runCli(backend, manager.logDir, runOpts);
      backendMs = Date.now() - tBackend0;
    } catch (e) {
      backendMs = Date.now() - tBackend0;
      throw e;
    }

    // 5. 回传
    render(result);
    finish(200);
  } catch (err) {
    const e = err instanceof AyaError ? err : new AyaError(500, 'server_error', 'internal', (err as Error).message);
    statusCode = e.status;
    errorMsg = e.code === 'internal' ? e.message : e.code;
    if (!reply.sent && !reply.raw.headersSent) {
      reply.code(e.status).type('application/json').send(e.toJSON());
    }
    finish(statusCode, errorMsg);
  } finally {
    lease?.release();
  }
}

function tryParseJson(buf: Buffer): Record<string, unknown> | undefined {
  try {
    return JSON.parse(buf.toString('utf8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** 图片文件魔数 → 扩展名（sd-cli 用 stb_image 按内容解码，扩展名仅示意；未知按 .png） */
export function imageExt(data: Buffer, mime?: string, filename?: string): string {
  if (data.subarray(0, 4).toString('hex') === '89504e47') return '.png';
  if (data.subarray(0, 3).toString('hex') === 'ffd8ff') return '.jpg';
  if (data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP') return '.webp';
  if (data.subarray(0, 4).toString('ascii') === 'GIF8') return '.gif';
  if (data.subarray(0, 4).toString('hex') === '49492a00' || data.subarray(0, 4).toString('hex') === '4d4d002a') return '.tif';
  const m = /image\/(png|jpeg|jpg|webp|gif|tiff?)/.exec(mime ?? '');
  if (m) return m[1] === 'jpeg' || m[1] === 'jpg' ? '.jpg' : m[1] === 'tiff' ? '.tif' : `.${m[1]}`;
  const f = /\.(\w{3,4})$/.exec(filename ?? '');
  if (f) return `.${f[1]!.toLowerCase()}`;
  return '.png';
}

/** JSON 请求里的 base64 参考图：字符串或其数组 → 落盘条目 */
export function decodeRefImages(v: unknown): { ext: string; data: Buffer }[] {
  const list = Array.isArray(v) ? v : v !== undefined && v !== null ? [v] : [];
  const refs: { ext: string; data: Buffer }[] = [];
  for (const item of list) {
    if (typeof item !== 'string' || !item) continue;
    const b64 = item.includes(',') && /^data:image\//i.test(item) ? item.slice(item.indexOf(',') + 1) : item;
    const data = Buffer.from(b64, 'base64');
    if (data.length === 0) continue;
    refs.push({ ext: imageExt(data), data });
  }
  return refs;
}

/** 已缓冲的 multipart 请求体解析（image edits）：文本字段 + image/image[] 文件部分（可多个） */
function parseMultipartBuffered(
  bodyBuf: Buffer,
  headers: Record<string, string | string[] | undefined>,
): Promise<{ fields: Record<string, string>; refs: { ext: string; data: Buffer }[] }> {
  return new Promise((resolve, reject) => {
    const fields: Record<string, string> = {};
    const refs: { ext: string; data: Buffer }[] = [];
    const bb = Busboy({
      headers: headers as Record<string, string>,
      limits: { fileSize: 1024 * 1024 * 1024, files: 16 },
    });
    bb.on('field', (name: string, val: string) => {
      if (fields[name] === undefined) fields[name] = val;
    });
    bb.on('file', (name: string, stream: NodeJS.ReadableStream, info: { filename: string; mimeType: string }) => {
      const isImage = name === 'image' || name === 'image[]' || name === 'image[0]';
      const chunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => {
        if (isImage) chunks.push(c);
      });
      stream.on('end', () => {
        if (isImage && chunks.length) {
          const data = Buffer.concat(chunks);
          refs.push({ ext: imageExt(data, info.mimeType, info.filename), data });
        }
      });
      stream.resume();
    });
    bb.on('close', () => resolve({ fields, refs }));
    bb.on('error', (e: Error) => reject(AyaErrors.invalidRequest(`multipart parse failed: ${e.message}`)));
    Readable.from(bodyBuf).pipe(bb);
  });
}

function parseJson(buf: Buffer): Record<string, unknown> {
  return tryParseJson(buf) ?? {};
}

/** OpenAI size 字段 "WxH"（缺省 1024x1024） */
function parseSize(size: unknown): { width: number; height: number } {
  if (typeof size === 'string') {
    const m = /^(\d+)x(\d+)$/.exec(size.trim());
    if (m) return { width: Number(m[1]), height: Number(m[2]) };
  }
  return { width: 1024, height: 1024 };
}
