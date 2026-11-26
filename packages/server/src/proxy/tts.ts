import { Readable } from 'node:stream';
import Busboy from 'busboy';
import { AyaErrors, type BackendConfig } from '@aya/core';
import type { PeekedRequest } from './peek.js';

/**
 * llama.cpp 原生 TTS 端点的请求整形（tools/server/README.md §POST /tts）。
 *
 * 与 OpenAI 的 /v1/audio/speech 有两处实质差别，都在这里处理：
 *  1. **请求体不带 model**——一个 llama-server 只挂一个 TTS 模型，没有路由需求；
 *     网关要路由，故 model 取自 JSON 字段 / multipart 字段 / ?model=，都没有时用 kind=tts 的 default 模型。
 *  2. **文本字段叫 input（别名 prompt）**，音色是 `voice`（模型自带音色名）或 `speaker_ref`（上传样本）
 *     /`speaker_ref_b64`（base64 样本），另有 lang/response_format/stream 与几个采样参数。
 *
 * 另外提供 `?input=` 的查询串形态（GET /v1/tts?input=要念的话&model=…）：网关把查询参数拼成上面的
 * JSON 请求体再下发，浏览器 / curl 一行就能拿到语音文件。
 */

/**
 * 网关上的入口路径：与其余数据面接口一样收在 /v1 下，服务根不再挂 /tts。
 * llama.cpp 客户端对接时把 base 后的路径写成 /v1/tts 即可，请求形态（无 model、input/prompt 别名、
 * ?input= 查询串、multipart speaker_ref）完全照旧。
 */
export const TTS_PATHS: readonly string[] = ['/v1/tts'];

/**
 * tts 端点在上游的缺省挂载路径：入口在网关侧统一到了 /v1，上游位置不由此决定——
 * llama.cpp 把它挂在服务根，故缺省仍是 /tts（OpenAI 形态的上游用 endpoint_paths 改写）。
 */
export const TTS_UPSTREAM_PATH = '/tts';

/** 上游把 tts 挂在哪（backend.endpoint_paths.tts 可改写，如只有 OpenAI 形态的 /v1/audio/speech） */
export function ttsUpstreamPath(backend: BackendConfig): string {
  return backend.endpoint_paths?.tts ?? TTS_UPSTREAM_PATH;
}

/** 待合成文本的候选字段名：llama.cpp 是 input（别名 prompt），text 是更早/别家客户端的写法 */
const TEXT_FIELDS = ['input', 'prompt', 'text'] as const;

/** query 里的数值 / 布尔参数要转回原生类型（llama.cpp 对 multipart 字段也做同样的类型矫正） */
const Q_INT = ['top_k', 'n_predict', 'max_tokens', 'seed'];
const Q_NUM = ['top_p', 'repeat_penalty'];
const Q_STR = ['lang', 'voice', 'response_format'];

export interface TtsShape {
  /** 只用于网关路由；同时补进下发体——上游模型名与网关名可能不同（别名），带上更贴近 OpenAI 方言 */
  model?: string;
  /** 待合成文本；undefined = 请求里确实没带（multipart 形态不解析正文，交给上游判） */
  input?: string;
  stream?: boolean;
  /** 下发给上游的 JSON 文本（input 别名已归一为 input） */
  body: string;
  /** 统计摘要（落 req_summary） */
  fields: Record<string, unknown>;
  /** 音色样本（speaker_ref_b64 / multipart speaker_ref）：cli 后端落盘成 --tts-speaker-file */
  speakerRef?: { ext: string; data: Buffer };
}

function tryParseJson(buf: Buffer): Record<string, unknown> | undefined {
  if (buf.length === 0) return undefined;
  try {
    const v = JSON.parse(buf.toString('utf8')) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** JSON / multipart 字段里的待合成文本：input → prompt → text（空串按没给） */
export function pickTtsText(src: Record<string, unknown>): string | undefined {
  for (const k of TEXT_FIELDS) {
    const v = src[k];
    if (typeof v === 'string' && v.trim()) return v;
  }
  return undefined;
}

function intOr(v: string | undefined): number | undefined {
  if (v === undefined || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : undefined;
}

function numOr(v: string | undefined): number | undefined {
  if (v === undefined || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/** 查询参数并入请求体：只补请求体没给的（同时给出时以 body 为准） */
function mergeQuery(base: Record<string, unknown>, q: Record<string, string | undefined>): void {
  if (base.model === undefined && q.model) base.model = q.model;
  if (pickTtsText(base) === undefined) {
    const t = q.input ?? q.text ?? q.prompt;
    if (t && t.trim()) base.input = t;
  }
  for (const k of Q_INT) if (base[k] === undefined) { const v = intOr(q[k]); if (v !== undefined) base[k] = v; }
  for (const k of Q_NUM) if (base[k] === undefined) { const v = numOr(q[k]); if (v !== undefined) base[k] = v; }
  for (const k of Q_STR) if (base[k] === undefined && q[k]) base[k] = q[k];
  if (base.stream === undefined && (q.stream === 'true' || q.stream === '1')) base.stream = true;
}

/** speaker_ref_b64 → 字节（cli 后端要落盘；HTTP 上游自己解 base64，不受这里影响） */
function decodeSpeakerRef(b64: string): { ext: string; data: Buffer } {
  const pure = b64.includes(',') && /^data:audio\//i.test(b64) ? b64.slice(b64.indexOf(',') + 1) : b64;
  const data = Buffer.from(pure, 'base64');
  if (data.length === 0) throw AyaErrors.invalidRequest('"speaker_ref_b64" is not valid base64 audio', 'speaker_ref_b64');
  // base64 里没有容器信息，按 llama.cpp 示例的默认（wav）落名；解码器按内容识别
  return { ext: '.wav', data };
}

function finalize(base: Record<string, unknown>, via: 'query' | 'body' | 'raw'): TtsShape {
  const model = typeof base.model === 'string' && base.model.trim() ? base.model.trim() : undefined;
  const input = pickTtsText(base);
  if (input !== undefined) base.input = input; // 别名归一：prompt/text → input
  const stream = base.stream === true;
  const b64 = typeof base.speaker_ref_b64 === 'string' && base.speaker_ref_b64 ? base.speaker_ref_b64 : undefined;
  const fields: Record<string, unknown> = {
    tts_via: via,
    ...(input !== undefined ? { input_chars: input.length } : {}),
    ...(typeof base.voice === 'string' && base.voice ? { voice: base.voice } : {}),
    ...(typeof base.lang === 'string' && base.lang ? { lang: base.lang } : {}),
    ...(typeof base.response_format === 'string' ? { response_format: base.response_format } : {}),
    ...(stream ? { stream: true } : {}),
    ...(b64 ? { speaker_ref: 'base64' } : {}),
  };
  return {
    model,
    input,
    stream: stream || undefined,
    body: JSON.stringify(base),
    fields,
    speakerRef: b64 ? decodeSpeakerRef(b64) : undefined,
  };
}

/** `GET /v1/tts?input=…`：查询串就是全部输入，没文本直接 400（没有上游可替我们判这件事） */
export function shapeFromQuery(q: Record<string, string | undefined>): TtsShape {
  const base: Record<string, unknown> = {};
  mergeQuery(base, q);
  if (pickTtsText(base) === undefined) throw AyaErrors.missingInput('/v1/tts');
  return finalize(base, 'query');
}

/**
 * `/v1/tts` 的 JSON 形态（也接受裸文本：整段当 input）。
 * 文本缺失不在此报错——上游对 input 的判断（如 prompt 别名之外的用法）不该被网关抢答。
 */
export function shapeFromJson(buf: Buffer, q: Record<string, string | undefined>): TtsShape {
  const parsed = tryParseJson(buf);
  const base: Record<string, unknown> = parsed ?? {};
  if (!parsed) {
    const text = buf.toString('utf8');
    if (text.trim()) base.input = text;
  }
  mergeQuery(base, q);
  return finalize(base, parsed ? 'body' : 'raw');
}

/**
 * 已缓冲的 multipart 请求体（cli 后端用）：文本字段 + `speaker_ref` 文件部分。
 * HTTP 上游不需要它——multipart 原样透传，由上游自己读字段。
 */
export function parseMultipartTts(
  bodyBuf: Buffer,
  headers: Record<string, string | string[] | undefined>,
): Promise<{ fields: Record<string, unknown>; speakerRef?: { ext: string; data: Buffer } }> {
  return new Promise((resolve, reject) => {
    const fields: Record<string, unknown> = {};
    let speakerRef: { ext: string; data: Buffer } | undefined;
    const bb = Busboy({
      headers: headers as Record<string, string>,
      limits: { fileSize: 1024 * 1024 * 1024, files: 4 },
    });
    bb.on('field', (name: string, val: string) => {
      if (fields[name] === undefined) fields[name] = val;
    });
    bb.on('file', (name: string, stream: NodeJS.ReadableStream, info: { filename: string; mimeType: string }) => {
      const isSpeaker = name === 'speaker_ref';
      const chunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => {
        if (isSpeaker) chunks.push(c);
      });
      stream.on('end', () => {
        if (!isSpeaker || !chunks.length) return;
        const data = Buffer.concat(chunks);
        const ext = /\.(\w{1,5})$/.exec(info.filename)?.[1]?.toLowerCase();
        speakerRef = { ext: `.${ext ?? 'wav'}`, data };
      });
      stream.resume();
    });
    bb.on('close', () => resolve({ fields, speakerRef }));
    bb.on('error', (e: Error) => reject(AyaErrors.invalidRequest(`multipart parse failed: ${e.message}`)));
    Readable.from(bodyBuf).pipe(bb);
  });
}

/**
 * 请求体里没有 model（llama.cpp 形态）时，把网关最终选中的模型名补进去。
 * 上游忽略这个字段（llama.cpp 自己只挂一个模型），但 OpenAI 方言的上游
 * （endpoint_paths 指到 /v1/audio/speech 那类）把它当必填，缺了会被上游拒。
 */
export function withTtsModel(shape: TtsShape, name: string): TtsShape {
  if (shape.model) return shape;
  const obj = JSON.parse(shape.body) as Record<string, unknown>; // 出自 finalize，必然合法
  obj.model = name;
  return { ...shape, model: name, body: JSON.stringify(obj) };
}

/** 整形结果伪装成「已窥探的请求」，与 /v1/* 的转发入口同构 */
export function synthPeeked(shape: TtsShape): PeekedRequest {
  const buf = Buffer.from(shape.body, 'utf8');
  return {
    body: Readable.from(buf),
    model: shape.model,
    stream: shape.stream,
    fields: shape.fields,
    rawHead: shape.body,
    input: shape.input,
    voice: typeof shape.fields.voice === 'string' ? shape.fields.voice : undefined,
    speakerRef: shape.speakerRef,
    bodyBytes: buf.length,
  };
}

/** 上游音频 Content-Type → 下载文件名后缀（`GET /tts?input=` 存盘用） */
export function audioFileExt(contentType: string): string {
  const ct = contentType.toLowerCase();
  if (ct.includes('mpeg') || ct.includes('mp3')) return '.mp3';
  if (ct.includes('flac')) return '.flac';
  if (ct.includes('ogg')) return '.ogg';
  if (ct.includes('mp4') || ct.includes('m4a')) return '.m4a';
  if (ct.includes('aac')) return '.aac';
  if (ct.includes('pcm')) return '.pcm';
  if (ct.includes('webm')) return '.webm';
  return '.wav';
}

/** 让浏览器/ curl -O 直接落成语音文件（只在 GET 形态下加，POST 客户端自己 -o） */
export function audioDisposition(contentType: string, requestId: string): string {
  return `attachment; filename="tts-${requestId}${audioFileExt(contentType)}"`;
}
