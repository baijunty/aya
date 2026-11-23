/**
 * /v1/video 参数解析与生成规划（纯函数，可单测）。
 *
 * MiniMax-H3 约束（sd.cpp docs/models/minimax_h3.md）：
 *  - 宽高向上对齐 32 的倍数；帧数向上对齐 17k+5 网格（最小 5）；固定 24 fps。
 *  - >720p 走两阶段：草稿分辨率采样 + `--hires --hires-upscaler "Latent (bicubic)"` 潜空间
 *    放大精修（sd-cli 原生两阶段，等价「小尺寸生成后再放大」的加速思路）。
 *  - 关键帧条件（--init-img，即 first_frame 模式）与 hires 互斥（sd.cpp 限制），提交时拒绝。
 */
import { AyaErrors } from '@aya/core';

export interface SizeSpec {
  width: number;
  height: number;
}

/** 命名分辨率预设（720p/1080p 高度按 32 对齐向上取整：720→736，1080→1088） */
export const SIZE_PRESETS: Record<string, SizeSpec> = {
  '480p': { width: 864, height: 480 },
  '720p': { width: 1280, height: 736 },
  '1080p': { width: 1920, height: 1088 },
};

export const H3_FPS = 24;
export const MAX_DURATION_S = 10;
export const DEFAULT_DURATION_S = 5;

export function align32(n: number): number {
  return Math.ceil(n / 32) * 32;
}

/** size 字段：预设名（480p/720p/1080p）或 "WxH"（自动 32 对齐） */
export function parseSizeSpec(size: unknown, fallback: SizeSpec): SizeSpec {
  if (size === undefined || size === null || size === '') return fallback;
  if (typeof size === 'string') {
    const key = size.trim().toLowerCase();
    if (SIZE_PRESETS[key]) return SIZE_PRESETS[key]!;
    const m = /^(\d{3,5})\s*[x×]\s*(\d{3,5})$/.exec(key);
    if (m) return { width: align32(Number(m[1])), height: align32(Number(m[2])) };
  }
  throw AyaErrors.invalidRequest(
    `invalid "size" ${JSON.stringify(size)}: use "480p"/"720p"/"1080p" or "WxH"`,
    'size',
  );
}

/** 时长（秒）：默认 5，上限 10（再长单次生成时间不可控） */
export function parseDuration(v: unknown): number {
  if (v === undefined || v === null || v === '') return DEFAULT_DURATION_S;
  const d = Number(v);
  if (!Number.isFinite(d) || d <= 0 || d > MAX_DURATION_S) {
    throw AyaErrors.invalidRequest(`"duration" must be a number of seconds in (0, ${MAX_DURATION_S}]`, 'duration');
  }
  return d;
}

/** 帧数：duration×fps 向上取到 17k+5 网格（5s→120→124 帧 ≈ 5.17s） */
export function framesForDuration(durationS: number, fps = H3_FPS): number {
  const n = Math.max(5, Math.ceil(durationS * fps));
  const k = Math.max(0, Math.ceil((n - 5) / 17));
  return 5 + 17 * k;
}

export interface HiresPlan {
  draft: SizeSpec;
  target: SizeSpec;
}

export interface RenderPlan {
  /** 第一阶段（单段时即最终）画布 */
  width: number;
  height: number;
  frames: number;
  fps: number;
  /** 两阶段规划；null = 单段直出 */
  hires: HiresPlan | null;
}

/**
 * 生成规划：目标像素 ≤720p 单段直出；>720p 两阶段（草稿默认 720p，可用 draft_size 降到
 * 480p 换速度；1080p/720p 草稿放大比 1.5×，在 bicubic 潜空间放大的合理区间内）。
 */
export function planRender(opts: {
  size: SizeSpec;
  draftSize?: SizeSpec;
  durationS: number;
  firstFrame: boolean;
}): RenderPlan {
  const { size, durationS, firstFrame } = opts;
  const p720 = SIZE_PRESETS['720p']!;
  const needHires = size.width * size.height > p720.width * p720.height;
  let hires: HiresPlan | null = null;
  if (needHires) {
    if (firstFrame) {
      throw AyaErrors.invalidRequest(
        'image_mode "first_frame" cannot combine with >720p two-stage rendering (sd.cpp: keyframe conditioning + --hires unsupported); use image_mode "reference" or size <= 720p',
        'image_mode',
      );
    }
    hires = { draft: opts.draftSize ?? p720, target: size };
  }
  const gen = hires ? hires.draft : size;
  return { width: gen.width, height: gen.height, frames: framesForDuration(durationS), fps: H3_FPS, hires };
}

/** 两阶段时 sd-cli 的追加参数（hires 精修段，参数取 sd.cpp 文档推荐值） */
export function hiresArgs(plan: RenderPlan): string[] {
  if (!plan.hires) return [];
  return [
    '--hires',
    '--hires-upscaler',
    'Latent (bicubic)',
    '--hires-width',
    String(plan.hires.target.width),
    '--hires-height',
    String(plan.hires.target.height),
    '--hires-steps',
    '4',
    '--hires-denoising-strength',
    '0.4',
  ];
}

export type ImageMode = 'reference' | 'first_frame';

export function parseImageMode(v: unknown): ImageMode {
  if (v === undefined || v === null || v === '') return 'reference';
  if (v === 'reference' || v === 'first_frame') return v;
  throw AyaErrors.invalidRequest('"image_mode" must be "reference" or "first_frame"', 'image_mode');
}

export type VideoFormat = 'webm' | 'mp4';

export function parseFormat(v: unknown): VideoFormat {
  if (v === undefined || v === null || v === '') return 'webm';
  if (v === 'webm' || v === 'mp4') return v;
  throw AyaErrors.invalidRequest('"format" must be "webm" or "mp4"', 'format');
}
