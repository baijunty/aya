import { describe, it, expect } from 'vitest';
import type { BackendConfig, BackendRuntime, ResourceSnapshot, StopReason } from '@aya/core';
import { ResourceManager, type EvictionControl } from '../src/resource/manager.js';
import { ResourceProbe } from '../src/resource/probe.js';

/**
 * 准入循环回归测试（线上 2026-11-04 17:13：flash-next-gufo 已闲置，请求
 * qwen3.8-flash-next-strata 时既不等待也不成功，连吃 2.19s / 7ms / 7ms 三个
 * 503 resource_unavailable，第 4 个请求才把 Strata 加载起来）。
 *
 * 两个独立成因，各一个用例：
 * ① victim 已卸载，但内存读数过一会儿才回升 → 候选已空即被判死局，直接 503；
 * ② victim 已卸载、内存也已回升，但准入读的是**周期缓存快照**（probe_interval 5s），
 *    旧余量仍在 → 同样判死局。
 *
 * 假 EvictionControl + 假读数把时序钉死，不依赖真实进程与机器实际余量。
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface FakeBackend {
  cfg: BackendConfig;
  rt: BackendRuntime;
}

class FakeControl implements EvictionControl {
  backends = new Map<string, FakeBackend>();
  stops: Array<{ name: string; reason: StopReason }> = [];
  /** stop 落定后的回调：模拟 BackendManager.finishStop 末尾的 resources.release */
  onStop?: (name: string) => void;

  add(name: string, memMb: number, state: BackendRuntime['state'] = 'stopped'): void {
    this.backends.set(name, {
      cfg: {
        name,
        type: 'process',
        cli_timeout_ms: 0,
        start_timeout_ms: 10_000,
        stop_grace_period_ms: 100,
        idle_timeout_ms: 0,
        auto_start: true,
        max_concurrency: 1,
        queue_size: 1,
        queue_timeout_ms: 1000,
        priority: 0,
        evictable: true,
        required_memory: { mem_mb: memMb },
      },
      rt: {
        name,
        state,
        inflight: 0,
        queued: 0,
        lastActivityAt: 0,
        consecutiveHealthFails: 0,
        restartAttempts: 0,
        counters: { starts: 0, stops: 0, crashes: 0, idle_stops: 0 },
      },
    });
  }

  getRuntime(name: string) {
    return this.backends.get(name)?.rt;
  }
  getConfig(name: string) {
    return this.backends.get(name)?.cfg;
  }
  listConfigs() {
    return [...this.backends.values()].map((b) => b.cfg);
  }
  async stopBackend(name: string, reason: StopReason): Promise<void> {
    const b = this.backends.get(name);
    if (!b || b.rt.state === 'stopped') return;
    this.stops.push({ name, reason });
    b.rt.state = 'stopped';
    this.onStop?.(name);
  }
}

/** 假探测源：free 完全由测试掌握；interval 决定「周期缓存快照」有多陈旧 */
function fakeProbe(intervalMs: number, free: () => number): ResourceProbe {
  return new ResourceProbe(intervalMs, (): ResourceSnapshot => ({
    ts: Date.now(),
    mem_total_mb: 100_000,
    mem_free_mb: free(),
  }));
}

function makeManager(control: FakeControl, probe: ResourceProbe, evictWaitMs = 30_000): ResourceManager {
  return new ResourceManager(
    control,
    {
      enabled: true,
      probe_interval_ms: 100,
      safety_margin_mb: 0,
      evict_wait_timeout_ms: evictWaitMs,
      allow_evict_busy: false,
    },
    probe,
  );
}

/** 把 old 装上：建预留 → running → ready（等价于一个已加载完的常驻引擎） */
async function mountOld(resources: ResourceManager, control: FakeControl): Promise<void> {
  await resources.acquireLoadPermit(control.getConfig('old')!);
  resources.markRunning('old');
  control.getRuntime('old')!.state = 'ready';
}

describe('资源准入：卸载后的内存回升必须被看见', () => {
  /**
   * 成因①：victim 卸载完成，但内存读数过一会儿才回升（大模型 exit_mmap 实测秒级）。
   * 旧行为：victim 已 stopped → 候选为空 → 立刻 503；
   * 新行为：认作「在途释放」，静默等读数回升后放行。
   */
  it('victim 卸载后内存尚未回升：等待在途释放，而不是无候选立刻 503', async () => {
    const control = new FakeControl();
    control.add('old', 5_000);
    control.add('new', 15_000);
    // old 卸载后 800ms 内存才归还；在那之前读数仍是 10_000
    let stoppedAt = 0;
    const probe = fakeProbe(100, () => (stoppedAt && Date.now() - stoppedAt >= 800 ? 19_000 : 10_000));
    const resources = makeManager(control, probe);
    control.onStop = () => {
      stoppedAt = Date.now();
      resources.release('old');
    };

    await mountOld(resources, control);

    // old 驻留期占 5G、free 10G，new 需 9G → 必须驱逐 old 才容纳
    const t0 = Date.now();
    await resources.acquireLoadPermit(control.getConfig('new')!);
    const waited = Date.now() - t0;

    expect(control.stops).toEqual([{ name: 'old', reason: 'evict' }]);
    expect(waited).toBeGreaterThanOrEqual(700); // 确实等过回升，不是秒退
    expect(waited).toBeLessThan(5_000); // 也没拖到超时
  }, 20_000);

  /**
   * 成因②：内存当轮就已归还，但周期快照仍是卸载前的旧值。
   * 旧行为：准入拿缓存快照 → 仍判不足 → 候选为空 → 毫秒级 503（线上那两个 7ms）；
   * 新行为：准入即时读数 → 当轮过检。
   */
  it('卸载后内存已回升但周期快照仍是旧值：即时读数重估，不 503', async () => {
    const control = new FakeControl();
    control.add('old', 5_000);
    control.add('new', 15_000);
    let stopped = false;
    // 读数卸载后立即回升；probe 周期 60s ⇒ 缓存快照在整个用例里都是旧的
    const probe = fakeProbe(60_000, () => (stopped ? 19_000 : 10_000));
    const resources = makeManager(control, probe);
    control.onStop = () => {
      stopped = true;
      resources.release('old');
    };

    await mountOld(resources, control);
    await sleep(30); // 让缓存快照稳定停留在「old 占着内存」的旧值上

    const t0 = Date.now();
    await resources.acquireLoadPermit(control.getConfig('new')!);
    const waited = Date.now() - t0;

    expect(control.stops).toEqual([{ name: 'old', reason: 'evict' }]);
    expect(waited).toBeLessThan(3_000); // 回升即刻放行，不等下一个 probe 周期
  }, 20_000);

  /** victim 由别人（闲置卸载 / 上一次腾挪）停着：draining 同样是在途释放，不该按无候选拒绝 */
  it('victim 正在 draining：等待其落地，不 503', async () => {
    const control = new FakeControl();
    control.add('old', 5_000);
    control.add('new', 15_000);
    let freed = false;
    const probe = fakeProbe(100, () => (freed ? 19_000 : 10_000));
    const resources = makeManager(control, probe);
    await mountOld(resources, control);
    control.getRuntime('old')!.state = 'draining'; // 别人正在收尾，内存还没还

    // 300ms 后那次收尾才真正 stopped + 释放预留；其间准入必须等着
    const finish = setTimeout(() => {
      control.getRuntime('old')!.state = 'stopped';
      resources.release('old');
      freed = true;
    }, 300);
    finish.unref?.();

    const t0 = Date.now();
    await resources.acquireLoadPermit(control.getConfig('new')!);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
    expect(freed).toBe(true);
  }, 20_000);

  /** 反向保护：真正无解时不能改成干等，仍要快速 503 */
  it('确实腾不出内存（无候选、无在途释放）：立刻 503，不拖到超时', async () => {
    const control = new FakeControl();
    control.add('new', 95_000); // free 只有 10G，且没有可驱逐者也没有在途释放
    const probe = fakeProbe(100, () => 10_000);
    const resources = makeManager(control, probe);

    const t0 = Date.now();
    await expect(resources.acquireLoadPermit(control.getConfig('new')!)).rejects.toMatchObject({
      code: 'resource_unavailable',
    });
    expect(Date.now() - t0).toBeLessThan(2_000);
  }, 20_000);
});
