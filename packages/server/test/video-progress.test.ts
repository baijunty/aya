import { describe, expect, it } from 'vitest';
import { advanceProgress, type ProgressState } from '../src/video/jobs.js';

const start = (): ProgressState => ({ progress: 5, stage: 'starting', hiresPhase: false });

/** 依次投喂日志行，收集进度轨迹 */
function run(lines: string[], st = start()): Array<[number, string]> {
  const trace: Array<[number, string]> = [];
  for (const line of lines) {
    const next = advanceProgress(line, st);
    if (next.changed) {
      st = { progress: next.progress, stage: next.stage, hiresPhase: next.hiresPhase };
      trace.push([st.progress, st.stage]);
    }
  }
  return trace;
}

describe('video 进度解析', () => {
  it('单段：编码 → 采样步 → 解码 → 保存', () => {
    const trace = run([
      '[I] get_learned_condition completed, taking 10.5s --- video.cpp:1263',
      '[I] generate_video 864x480x56 --- video.cpp:1928',
      '  |==>   |  10/20 - 13.17s/it - ETA 02:10',
      '  |====>  |  20/20 - 13.20s/it - ETA 00:00',
      '[I] sampling completed, taking 514s --- video.cpp:2028',
      '[I] decode_first_stage completed, taking 70s --- video.cpp:1294',
      '[I] save result video to output.webm --- main.cpp:553',
    ]);
    expect(trace).toEqual([
      [15, 'encoding_text'],
      [20, 'sampling'],
      [39, 'sampling'],      // 10/20 步
      [58, 'sampling'],      // 20/20 步（封顶 58，让 60 留给 sampling completed）
      [60, 'sampling_done'],
      [90, 'decoding'],
      [97, 'saving'],
    ]);
  });

  it('两阶段：第二阶段步数从 1/N 重排进 62→88 区间，不回退', () => {
    const trace = run([
      '[I] generate_video 1280x736x56 --- video.cpp:1928',
      '  |====>  |  20/20 - 13.20s/it',
      '[I] sampling completed, taking 500s --- video.cpp:2028',
      '[I] video latent Latent (bicubic) spatial upscale: 80x46x17x24 -> 120x68x17x24 --- video.cpp:1409',
      '  |=>     |  1/4 - 12.00s/it',
      '  |==>    |  2/4 - 12.00s/it',
      '  |====>  |  4/4 - 12.00s/it',
      '[I] decode_first_stage completed, taking 90s',
    ]);
    expect(trace).toEqual([
      [20, 'sampling'],
      [58, 'sampling'],
      [60, 'sampling_done'],
      [62, 'hires_sampling'],
      [69, 'hires_sampling'],
      [75, 'hires_sampling'],
      [88, 'hires_sampling'],
      [90, 'decoding'],
    ]);
  });

  it('--hires 参数回显不误判为第二阶段；权重加载进度条不误判为采样步', () => {
    const trace = run([
      '[I] args: --hires --hires-upscaler Latent (bicubic) --hires-steps 4',
      '  |####  |  901/901 - 2.29GB/s',
      '[I] loading tensors completed, taking 10.57s',
    ]);
    expect(trace).toEqual([]); // 无阶段推进
  });

  it('同一行重复投喂不重复推进', () => {
    let st = start();
    const line = '  |=>  |  1/4 - 1.00s/it';
    const a = advanceProgress(line, st);
    expect(a.changed).toBe(true);
    st = { progress: a.progress, stage: a.stage, hiresPhase: a.hiresPhase };
    expect(advanceProgress(line, st).changed).toBe(false);
  });

  it('音频 VAE 解码单独标记', () => {
    expect(run(['[I] audio VAE decode completed, taking 12s'])).toEqual([[93, 'decoding_audio']]);
  });
});
