import { describe, expect, it } from 'vitest';
import {
  SIZE_PRESETS,
  align32,
  framesForDuration,
  hiresArgs,
  parseDuration,
  parseFormat,
  parseImageMode,
  parseSizeSpec,
  planRender,
} from '../src/video/params.js';

describe('video params', () => {
  it('size 预设与 WxH 32 对齐', () => {
    expect(parseSizeSpec('480p', SIZE_PRESETS['480p']!)).toEqual({ width: 864, height: 480 });
    expect(parseSizeSpec('720P', SIZE_PRESETS['480p']!)).toEqual({ width: 1280, height: 736 });
    expect(parseSizeSpec('1280x720', SIZE_PRESETS['480p']!)).toEqual({ width: 1280, height: 736 });
    expect(parseSizeSpec(undefined, SIZE_PRESETS['480p']!)).toEqual(SIZE_PRESETS['480p']);
    expect(align32(1)).toBe(32);
    expect(() => parseSizeSpec('8k', SIZE_PRESETS['480p']!)).toThrow(/invalid "size"/);
  });

  it('duration 默认 5s，上限 10s', () => {
    expect(parseDuration(undefined)).toBe(5);
    expect(parseDuration('2.5')).toBe(2.5);
    expect(() => parseDuration(0)).toThrow(/duration/);
    expect(() => parseDuration(11)).toThrow(/duration/);
  });

  it('帧数对齐 17k+5 网格：5s→124，2s→56，1s→39', () => {
    expect(framesForDuration(5)).toBe(124);
    expect(framesForDuration(2)).toBe(56);
    expect(framesForDuration(1)).toBe(39);
    expect(framesForDuration(0.1)).toBe(5);
  });

  it('≤720p 单段直出；>720p 两阶段（草稿 720p → 目标）', () => {
    const direct = planRender({ size: SIZE_PRESETS['480p']!, durationS: 5, firstFrame: false });
    expect(direct.hires).toBeNull();
    expect(direct.width).toBe(864);

    const p720 = planRender({ size: SIZE_PRESETS['720p']!, durationS: 5, firstFrame: false });
    expect(p720.hires).toBeNull();
    expect(p720.width).toBe(1280);

    const p1080 = planRender({ size: SIZE_PRESETS['1080p']!, durationS: 5, firstFrame: false });
    expect(p1080.hires).toEqual({ draft: SIZE_PRESETS['720p'], target: SIZE_PRESETS['1080p'] });
    expect(p1080.width).toBe(1280); // 第一阶段在草稿分辨率
    expect(hiresArgs(p1080)).toEqual([
      '--hires', '--hires-upscaler', 'Latent (bicubic)',
      '--hires-width', '1920', '--hires-height', '1088',
      '--hires-steps', '4', '--hires-denoising-strength', '0.4',
    ]);
  });

  it('draft_size 可覆盖草稿分辨率', () => {
    const p = planRender({
      size: SIZE_PRESETS['1080p']!,
      draftSize: SIZE_PRESETS['480p'],
      durationS: 5,
      firstFrame: false,
    });
    expect(p.width).toBe(864);
    expect(p.hires!.target).toEqual(SIZE_PRESETS['1080p']);
  });

  it('first_frame 与 >720p 两阶段互斥', () => {
    expect(() =>
      planRender({ size: SIZE_PRESETS['1080p']!, durationS: 5, firstFrame: true }),
    ).toThrow(/first_frame/);
    // 720p 单段允许
    expect(planRender({ size: SIZE_PRESETS['720p']!, durationS: 5, firstFrame: true }).hires).toBeNull();
  });

  it('image_mode / format 解析', () => {
    expect(parseImageMode(undefined)).toBe('reference');
    expect(parseImageMode('first_frame')).toBe('first_frame');
    expect(() => parseImageMode('last_frame')).toThrow(/image_mode/);
    expect(parseFormat('')).toBe('webm');
    expect(parseFormat('mp4')).toBe('mp4');
    expect(() => parseFormat('mkv')).toThrow(/format/);
  });
});
