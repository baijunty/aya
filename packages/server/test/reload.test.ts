import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp, type AyaApp } from '../src/app.js';

const apps: AyaApp[] = [];

afterAll(async () => {
  for (const a of apps) await a.shutdown().catch(() => undefined);
});

async function boot(): Promise<{ aya: AyaApp; base: string; cfgPath: string }> {
  const tmp = mkdtempSync(path.join(tmpdir(), 'aya-reload-'));
  const cfgPath = path.join(tmp, 'config.yaml');
  writeFileSync(cfgPath, configText(tmp));
  const aya = createApp(cfgPath);
  await aya.listen();
  apps.push(aya);
  const addr = aya.app.server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return { aya, base: `http://127.0.0.1:${port}`, cfgPath };
}

function configText(tmp: string): string {
  return `
server: { listen: "127.0.0.1:0", static_ui: false }
storage: { path: "${tmp}/aya.db" }
backends:
  - { name: up, type: remote, base_url: "http://127.0.0.1:9" }
models:
  - { name: m1, backend: up, kind: chat }
`;
}

describe('配置热加载：空/写一半的文件不能把网关清空', () => {
  it('reload 空配置 → 400 且旧路由保留（防止编辑器保存竞态 drain 全部后端）', async () => {
    const { base, cfgPath } = await boot();
    expect((await fetch(`${base}/v1/models`)).status).toBe(200);

    writeFileSync(cfgPath, ''); // 模拟“保存瞬间被读到”的空文件
    const reload = await fetch(`${base}/api/v1/config/reload`, { method: 'POST' });
    expect(reload.status).toBe(400);
    const j = await reload.json();
    expect(j.message).toMatch(/no models/);

    // 旧配置仍生效：模型列表还在
    const models = await (await fetch(`${base}/v1/models`)).json();
    expect(models.data.map((m: { id: string }) => m.id)).toContain('m1');

    // 写回完整配置 → 正常 reload
    writeFileSync(cfgPath, configText(path.dirname(cfgPath)));
    const ok = await fetch(`${base}/api/v1/config/reload`, { method: 'POST' });
    expect(ok.status).toBe(200);
    const body = await ok.json();
    expect(body.models).toBe(1);
  }, 30000);
});
