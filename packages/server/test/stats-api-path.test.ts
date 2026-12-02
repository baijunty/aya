import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { RequestLog } from '@aya/core';
import { StatsStore } from '../src/stats/store.js';
import { queryRequestDetail, queryRequests } from '../src/stats/queries.js';

function mkLog(id: string, over: Partial<RequestLog> = {}): RequestLog {
  return {
    request_id: id,
    ts_start: Date.now(),
    ts_end: Date.now() + 10,
    client_addr: '127.0.0.1',
    endpoint: 'chat',
    model: 'm',
    backend: 'b',
    is_stream: false,
    status_code: 200,
    ok: true,
    latency_ms: 10,
    backend_ms: 5,
    tokens_estimated: false,
    req_bytes: 1,
    resp_bytes: 1,
    ...over,
  };
}

describe('api_path 落库', () => {
  it('详情里能看到请求路径：endpoint 相同、路径不同的请求分得开', () => {
    const store = new StatsStore(':memory:');
    store.insertRequestLogs([
      mkLog('gen', { endpoint: 'image', api_path: '/v1/images/generations' }),
      mkLog('edit', { endpoint: 'image', api_path: '/v1/images/edits' }),
      // 后台补记（video_generate）与历史行一样没有 HTTP 入口路径，留空
      mkLog('no-path', { endpoint: 'chat' }),
    ]);
    expect(queryRequestDetail(store, 'gen')!.api_path).toBe('/v1/images/generations');
    expect(queryRequestDetail(store, 'edit')!.api_path).toBe('/v1/images/edits');
    expect(queryRequestDetail(store, 'no-path')!.api_path).toBeNull();
    store.close();
  });

  it('列表接口也带 api_path（看板列表直接可见路径，不用点进详情）', () => {
    const store = new StatsStore(':memory:');
    const now = Date.now();
    store.insertRequestLogs([
      mkLog('gen', { endpoint: 'image', api_path: '/v1/images/generations' }),
      mkLog('legacy', { endpoint: 'chat' }),
    ]);
    const items = queryRequests(store, { from: now - 60_000, to: now + 60_000, page: 1, page_size: 50 })
      .items as Array<Record<string, unknown>>;
    expect(items.find((i) => i.request_id === 'gen')!.api_path).toBe('/v1/images/generations');
    expect(items.find((i) => i.request_id === 'legacy')!.api_path).toBeNull();
    store.close();
  });

  it('老库（无 api_path 列）打开时自动补列，历史行不丢', () => {
    const dbPath = path.join(mkdtempSync(path.join(tmpdir(), 'aya-store-')), 'aya.db');
    const v3 = new StatsStore(dbPath);
    v3.insertRequestLogs([mkLog('legacy', { api_path: '/v1/chat/completions' })]);
    // 模拟 v3 库：把新列去掉（老库同样走这条 ALTER 补列路径）
    v3.db.exec(`ALTER TABLE request_logs DROP COLUMN api_path`);
    v3.close();

    const v4 = new StatsStore(dbPath);
    const legacy = queryRequestDetail(v4, 'legacy')!;
    expect(legacy.ok).toBe(true);
    expect(legacy.api_path).toBeNull();
    // 补列后即可正常写入
    v4.insertRequestLogs([mkLog('after-migrate', { api_path: '/v1/audio/speech' })]);
    expect(queryRequestDetail(v4, 'after-migrate')!.api_path).toBe('/v1/audio/speech');
    v4.close();
  });
});
