import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startMockBackend, type MockBackend } from './mock-backend.js';
import { createApp, type AyaApp } from '../src/app.js';

let mock: MockBackend;
let aya: AyaApp;
let base: string;

beforeAll(async () => {
  mock = await startMockBackend();
  const tmp = mkdtempSync(path.join(tmpdir(), 'aya-auth-'));
  const cfgPath = path.join(tmp, 'config.yaml');
  writeFileSync(
    cfgPath,
    `
server:
  listen: "127.0.0.1:0"
  api_keys: ["sk-test-111", "sk-test-222"]
  static_ui: false
storage: { path: "${path.join(tmp, 'a.db')}" }
backends:
  - { name: mock, type: remote, base_url: "${mock.url}", health_check: { path: /health } }
models:
  - { name: m1, backend: mock, kind: chat }
`,
  );
  aya = createApp(cfgPath);
  await aya.listen();
  const addr = aya.app.server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
}, 30000);

afterAll(async () => {
  await aya?.shutdown();
  await mock?.close();
});

describe('API Key 鉴权', () => {
  it('GET /v1/models 免 Key：模型列表是发现型接口，配了 api_keys 也放行', async () => {
    const res = await fetch(`${base}/v1/models`);
    expect(res.status).toBe(200);
    const j = await res.json();
    expect(j.data.map((m: { id: string }) => m.id)).toContain('m1');
    // 放开的只有这一个 GET：同机的其余数据面端点照旧要 Key
    expect((await fetch(`${base}/v1/audio/voices`)).status).toBe(401);
  });

  it('无 Key → 401', async () => {
    const res = await fetch(`${base}/v1/audio/voices`);
    expect(res.status).toBe(401);
    const j = await res.json();
    expect(j.error.code).toBe('invalid_api_key');
  });

  it('错误 Key → 401', async () => {
    const res = await fetch(`${base}/v1/audio/voices`, { headers: { authorization: 'Bearer wrong' } });
    expect(res.status).toBe(401);
  });

  it('401 回传 request id 并记录完整请求快照（凭据头存指纹不落明文）', async () => {
    // 模拟典型错型「Key 字段粘贴了整套 Bearer 前缀」→ 实际发出双 Bearer
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer Bearer sk-wrong-abcdefg12345678',
        'x-client-tag': 'sillytavern',
      },
      body: JSON.stringify({ model: 'm1', messages: [] }),
    });
    expect(res.status).toBe(401);
    const rid = res.headers.get('x-aya-request-id');
    expect(rid).toMatch(/^req_/); // 客户端拿着 id 就能查详情
    await new Promise((r) => setTimeout(r, 400));
    const detail = await (
      await fetch(`${base}/api/v1/stats/requests/${rid}`, { headers: { authorization: 'Bearer sk-test-111' } })
    ).json();
    expect(detail.error).toBe('invalid_api_key');
    // 快照 = method + URL + 全部请求头：双 Bearer / 小写 bearer / 多空格 / 长度不符，看前缀指纹即知
    const snap = JSON.parse(detail.req_raw);
    expect(snap.method).toBe('POST');
    expect(snap.url).toBe('/v1/chat/completions');
    expect(snap.headers['x-client-tag']).toBe('sillytavern');
    expect(snap.headers.authorization).toMatch(/^Bearer Bearer…\d+\(\d+\)$/);
    // 凭据只留指纹：完整 token 不落库（key_id 那套「不落明文」原则同样管住快照）
    expect(detail.req_raw).not.toContain('abcdefg12345678');
  });

  it('正确 Key → 200', async () => {
    const res = await fetch(`${base}/v1/audio/voices`, { headers: { authorization: 'Bearer sk-test-111' } });
    expect(res.status).toBe(200);
  });

  it('chat 带 Key 成功，key_id 落库（脱敏）', async () => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-test-222' },
      body: JSON.stringify({ model: 'm1', messages: [] }),
    });
    expect(res.status).toBe(200);
    await new Promise((r) => setTimeout(r, 400));
    const stats = await (await fetch(`${base}/api/v1/stats/requests`, { headers: { authorization: 'Bearer sk-test-111' } })).json();
    const withKey = stats.items.find((i: { key_id: string }) => i.key_id);
    expect(withKey).toBeTruthy();
    expect(withKey.key_id).toMatch(/^k[0-9a-f]{8}$/); // 短哈希，非明文
  });

  it('管理 API 同样需要鉴权', async () => {
    expect((await fetch(`${base}/api/v1/backends`)).status).toBe(401);
    expect((await fetch(`${base}/api/v1/backends`, { headers: { authorization: 'Bearer sk-test-111' } })).status).toBe(200);
  });

  it('/healthz 不鉴权', async () => {
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
  });
});

describe('看板登录（ui_auth）', () => {
  let aya2: AyaApp;
  let base2: string;
  let mock2: MockBackend;

  beforeAll(async () => {
    mock2 = await startMockBackend();
    const tmp = mkdtempSync(path.join(tmpdir(), 'aya-uiauth-'));
    const cfgPath = path.join(tmp, 'config.yaml');
    writeFileSync(
      cfgPath,
      `
server:
  listen: "127.0.0.1:0"
  api_keys: ["sk-test-111"]
  static_ui: false
  ui_auth: { username: admin, password: "change-me", session_ttl: 1h }
storage: { path: "${path.join(tmp, 'a.db')}" }
backends:
  - { name: mock, type: remote, base_url: "${mock2.url}", health_check: { path: /health } }
models:
  - { name: m1, backend: mock, kind: chat }
`,
    );
    aya2 = createApp(cfgPath);
    await aya2.listen();
    const addr = aya2.app.server.address();
    base2 = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  }, 30000);

  afterAll(async () => {
    await aya2?.shutdown();
    await mock2?.close();
  });

  const cookieOf = (res: Response): string => {
    const sc = res.headers.get('set-cookie') ?? '';
    return sc.split(';')[0] ?? '';
  };

  it('未登录 → /api/v1 401 session_expired；/auth/me 报 ui_auth', async () => {
    const r = await fetch(`${base2}/api/v1/backends`);
    expect(r.status).toBe(401);
    expect((await r.json()).error.code).toBe('session_expired');

    const me = await fetch(`${base2}/api/v1/auth/me`);
    expect(me.status).toBe(401);
  });

  it('错误密码 → 401 invalid_credentials；正确 → Cookie 放行', async () => {
    const bad = await fetch(`${base2}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'wrong' }),
    });
    expect(bad.status).toBe(401);
    expect((await bad.json()).error.code).toBe('invalid_credentials');

    const ok = await fetch(`${base2}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'change-me' }),
    });
    expect(ok.status).toBe(200);
    const j = await ok.json();
    expect(j.user).toBe('admin');
    const cookie = cookieOf(ok);
    expect(cookie).toMatch(/^aya_session=[0-9a-f]{64}$/);

    // Cookie 放行管理 API；数据面 /v1 只认 Key，会话进不去
    // （/v1/models 是唯一免鉴权的 GET，用它测不出「凭据不互用」，故走 /v1/audio/voices）
    const me = await fetch(`${base2}/api/v1/auth/me`, { headers: { cookie } });
    expect(me.status).toBe(200);
    const meJ = await me.json();
    expect(meJ.user).toBe('admin');
    expect(meJ.via).toBe('session');
    expect((await fetch(`${base2}/api/v1/backends`, { headers: { cookie } })).status).toBe(200);
    const v1ViaCookie = await fetch(`${base2}/v1/audio/voices`, { headers: { cookie } });
    expect(v1ViaCookie.status).toBe(401);
    expect((await v1ViaCookie.json()).error.code).toBe('invalid_api_key');

    // 登出 → Cookie 失效
    const out = await fetch(`${base2}/api/v1/auth/logout`, { method: 'POST', headers: { cookie } });
    expect(out.status).toBe(200);
    expect((await fetch(`${base2}/api/v1/backends`, { headers: { cookie } })).status).toBe(401);
  });

  it('凭据不互用：配了 ui_auth 后 Key 进不了管理面', async () => {
    const byKey = await fetch(`${base2}/api/v1/backends`, { headers: { authorization: 'Bearer sk-test-111' } });
    expect(byKey.status).toBe(401);
    const j = await byKey.json();
    expect(j.error.code).toBe('session_expired');
    // 明说是「不对面」而不是让人以为 Key 失效了
    expect(j.error.message).toMatch(/API keys authenticate \/v1 only/);

    const me = await fetch(`${base2}/api/v1/auth/me`, { headers: { authorization: 'Bearer sk-test-111' } });
    expect(me.status).toBe(401);
  });

  it('未配 ui_auth 时管理面退回 API Key', async () => {
    // 第一套 describe 的 aya（配了 api_keys、没配 ui_auth）就是这种形态
    expect((await fetch(`${base}/api/v1/backends`, { headers: { authorization: 'Bearer sk-test-111' } })).status).toBe(200);
  });

  it('配置热加载（凭据未变）不踢已登录会话', async () => {
    const login = await fetch(`${base2}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'change-me' }),
    });
    const cookie = cookieOf(login);
    expect((await fetch(`${base2}/api/v1/backends`, { headers: { cookie } })).status).toBe(200);

    const reload = await fetch(`${base2}/api/v1/config/reload`, { method: 'POST', headers: { cookie } });
    expect(reload.status).toBe(200);
    // 同一份配置 reload：用户名/密码没动 → 会话仍有效
    expect((await fetch(`${base2}/api/v1/backends`, { headers: { cookie } })).status).toBe(200);
  });
});

describe('未配 api_keys：数据面放开，管理面仍归登录会话', () => {
  let aya3: AyaApp;
  let base3: string;
  let mock3: MockBackend;

  beforeAll(async () => {
    mock3 = await startMockBackend();
    const tmp = mkdtempSync(path.join(tmpdir(), 'aya-nokeys-'));
    const cfgPath = path.join(tmp, 'config.yaml');
    writeFileSync(
      cfgPath,
      `
server:
  listen: "127.0.0.1:0"
  static_ui: false
  ui_auth: { username: admin, password: "change-me", session_ttl: 1h }
storage: { path: "${path.join(tmp, 'a.db')}" }
backends:
  - { name: mock, type: remote, base_url: "${mock3.url}", health_check: { path: /health } }
models:
  - { name: m1, backend: mock, kind: chat }
`,
    );
    aya3 = createApp(cfgPath);
    await aya3.listen();
    const addr = aya3.app.server.address();
    base3 = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  }, 30000);

  afterAll(async () => {
    await aya3?.shutdown();
    await mock3?.close();
  });

  it('/v1 不带任何凭据 → 放行（Key 未配置即不校验）', async () => {
    expect((await fetch(`${base3}/v1/audio/voices`)).status).toBe(200);
  });

  it('/v1 带任意 Bearer → 放行，且不被要求登录会话', async () => {
    const r = await fetch(`${base3}/v1/audio/voices`, { headers: { authorization: 'Bearer sk-whatever' } });
    expect(r.status).toBe(200);
    const chat = await fetch(`${base3}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-whatever' },
      body: JSON.stringify({ model: 'm1', messages: [] }),
    });
    expect(chat.status).toBe(200);
  });

  it('/api/v1 无会话 → 401 session_expired（看板面归 ui_auth 管）', async () => {
    const r = await fetch(`${base3}/api/v1/backends`);
    expect(r.status).toBe(401);
    expect((await r.json()).error.code).toBe('session_expired');
  });

  it('登录后会话放行管理面与 /api/v1/voices（音色管理走管理面）', async () => {
    const login = await fetch(`${base3}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'change-me' }),
    });
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    expect((await fetch(`${base3}/api/v1/voices`, { headers: { cookie } })).status).toBe(200);
    // 本例未配 Key，数据面本来就放开，带不带会话都是 200；
    // 会话本身进不了数据面见上一套（配了 Key 时 cookie → 401 invalid_api_key）。
    expect((await fetch(`${base3}/v1/audio/voices`, { headers: { cookie } })).status).toBe(200);
  });

  it('两面全放开时 /api/v1 也放行（本地默认）', async () => {
    const mock4 = await startMockBackend();
    const tmp = mkdtempSync(path.join(tmpdir(), 'aya-open-'));
    const cfgPath = path.join(tmp, 'config.yaml');
    writeFileSync(
      cfgPath,
      `
server: { listen: "127.0.0.1:0", static_ui: false }
storage: { path: "${path.join(tmp, 'a.db')}" }
backends:
  - { name: mock, type: remote, base_url: "${mock4.url}", health_check: { path: /health } }
models:
  - { name: m1, backend: mock, kind: chat }
`,
    );
    const aya4 = createApp(cfgPath);
    await aya4.listen();
    const addr = aya4.app.server.address();
    const base4 = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
    try {
      expect((await fetch(`${base4}/v1/audio/voices`)).status).toBe(200);
      expect((await fetch(`${base4}/api/v1/backends`)).status).toBe(200);
    } finally {
      await aya4.shutdown();
      await mock4.close();
    }
  });
});
