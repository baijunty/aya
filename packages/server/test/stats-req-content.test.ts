import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { RequestLog } from '@aya/core';
import { StatsStore } from '../src/stats/store.js';
import { queryRequestDetail } from '../src/stats/queries.js';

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

describe('req_content 落库', () => {
  it('成功请求的请求体前缀写入并能在详情里读回', () => {
    const store = new StatsStore(':memory:');
    store.insertRequestLogs([
      mkLog('ok-1', { req_content: '{"model":"m","messages":[{"role":"user","content":"你好' }),
      mkLog('no-content', { endpoint: 'embeddings' }),
    ]);
    const d = queryRequestDetail(store, 'ok-1')!;
    expect(String(d.req_content)).toContain('你好');
    // 非 chat：列存在但没有值，详情里也不会冒出来
    expect(queryRequestDetail(store, 'no-content')!.req_content).toBeNull();
    store.close();
  });

  it('老库（无 req_content 列）打开时自动补列，历史行不丢', () => {
    const dbPath = path.join(mkdtempSync(path.join(tmpdir(), 'aya-store-')), 'aya.db');
    const v2 = new StatsStore(dbPath);
    v2.insertRequestLogs([mkLog('legacy')]);
    // 模拟 v2 库：把新列去掉（v1 → v2 的老库同样走这条 ALTER 路径）
    v2.db.exec(`ALTER TABLE request_logs DROP COLUMN req_content`);
    v2.close();

    const v3 = new StatsStore(dbPath);
    const legacy = queryRequestDetail(v3, 'legacy')!;
    expect(legacy.ok).toBe(true);
    expect(legacy.req_content).toBeNull();
    // 补列后即可正常写入
    v3.insertRequestLogs([mkLog('after-migrate', { req_content: '{"model":"m"' })]);
    expect(String(queryRequestDetail(v3, 'after-migrate')!.req_content)).toBe('{"model":"m"');
    v3.close();
  });
});
