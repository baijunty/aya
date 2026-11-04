import { describe, it, expect } from 'vitest';
import { ModelRouter } from '../src/router/router.js';
import { parseConfigText } from '../src/config/loader.js';
import { AyaError } from '../src/util/errors.js';

const yaml = `
server: { listen: "127.0.0.1:8000" }
backends:
  - name: b-chat
    type: remote
    base_url: "http://127.0.0.1:9999/v1"
  - name: b-asr
    type: process
    command: /bin/sleep
models:
  - name: qwen2.5-7b
    aliases: ["gpt-4o-mini"]
    backend: b-chat
    kind: chat
    context_length: 32768
  - name: whisper
    backend: b-asr
    kind: asr
  - name: d1-3b
    aliases: ["lfm2-d1"]
    backend: b-chat
    kind: decision
    input_modalities: ["text", "image"]
  - name: disabled-model
    backend: b-chat
    kind: chat
    enabled: false
`;

describe('config loader', () => {
  it('解析并填充默认值', () => {
    const cfg = parseConfigText(yaml);
    expect(cfg.backends).toHaveLength(2);
    const b = cfg.backends[0]!;
    expect(b.start_timeout_ms).toBe(300000);
    expect(b.idle_timeout_ms).toBe(900000);
    expect(b.max_concurrency).toBe(8);
    expect(b.evictable).toBe(true);
    expect(cfg.resources.safety_margin_mb).toBe(1024);
    expect(cfg.proxy.max_upload_bytes).toBe(104857600);
  });
  it('时长字符串解析', () => {
    const cfg = parseConfigText(`
backends:
  - { name: b, type: remote, base_url: "http://x/v1", idle_timeout: 5m, start_timeout: 90s }
models: []
`);
    expect(cfg.backends[0]!.idle_timeout_ms).toBe(300000);
    expect(cfg.backends[0]!.start_timeout_ms).toBe(90000);
  });
  it('交叉校验：model 引用不存在的 backend 报错', () => {
    try {
      parseConfigText('backends: []\nmodels:\n  - { name: m, backend: nope, kind: chat }\n');
      expect.unreachable();
    } catch (e) {
      expect((e as Error).message).toContain('unknown backend');
    }
  });
  it('process 型缺 command 报错', () => {
    expect(() => parseConfigText('backends:\n  - { name: b, type: process }\n')).toThrow(/command/);
  });
  it('proxy 字段：http(s) 接受，非 http(s) 协议拒绝，cli 型拒绝', () => {
    const cfg = parseConfigText(`
backends:
  - { name: b, type: passthrough, base_url: "https://api.example.com/v1", proxy: "http://127.0.0.1:8389" }
models: []
`);
    expect(cfg.backends[0]!.proxy).toBe('http://127.0.0.1:8389');
    expect(() =>
      parseConfigText('backends:\n  - { name: b, type: passthrough, base_url: "https://x/v1", proxy: "socks5://127.0.0.1:1080" }\n'),
    ).toThrow(/proxy/);
    expect(() =>
      parseConfigText('backends:\n  - { name: b, type: cli, command: /bin/x, proxy: "http://127.0.0.1:8389" }\n'),
    ).toThrow(/proxy/);
  });
});

describe('ModelRouter', () => {
  const cfg = parseConfigText(yaml);
  const router = new ModelRouter(cfg);

  it('精确名匹配', () => {
    const r = router.route('qwen2.5-7b', 'chat');
    expect(r.backend.name).toBe('b-chat');
  });
  it('别名匹配', () => {
    const r = router.route('gpt-4o-mini', 'chat');
    expect(r.model.name).toBe('qwen2.5-7b');
  });
  it('未配置模型 → 404 model_not_found', () => {
    try { router.route('nope', 'chat'); expect.unreachable(); }
    catch (e) { expect(e).toBeInstanceOf(AyaError); expect((e as AyaError).status).toBe(404); }
  });
  it('禁用模型 → 404', () => {
    try { router.route('disabled-model', 'chat'); expect.unreachable(); }
    catch (e) { expect((e as AyaError).code).toBe('model_not_found'); }
  });
  it('kind 与端点不符 → 400 endpoint_kind_mismatch', () => {
    try { router.route('whisper', 'chat'); expect.unreachable(); }
    catch (e) { expect((e as AyaError).code).toBe('endpoint_kind_mismatch'); }
  });
  it('systemone 端点：decision 模型可路由，chat 模型不符', () => {
    const r = router.route('d1-3b', 'systemone');
    expect(r.model.kind).toBe('decision');
    expect(r.model.input_modalities).toEqual(['text', 'image']);
    expect(router.route('lfm2-d1', 'systemone').model.name).toBe('d1-3b');
    try { router.route('qwen2.5-7b', 'systemone'); expect.unreachable(); }
    catch (e) { expect((e as AyaError).code).toBe('endpoint_kind_mismatch'); }
    // 决策模型不做文本生成：chat 端点同样拒绝
    try { router.route('d1-3b', 'chat'); expect.unreachable(); }
    catch (e) { expect((e as AyaError).code).toBe('endpoint_kind_mismatch'); }
  });
  it('listModels 只含启用模型（规范名）', () => {
    const names = router.listModels().map((m) => m.name);
    expect(names).toEqual(['qwen2.5-7b', 'whisper', 'd1-3b']);
  });
});

describe('缺省模型（不带 model 的端点，如 llama.cpp 的 /tts）', () => {
  it('kind 内没有 default → undefined；标了 default → 命中；disabled 不算', () => {
    const base = parseConfigText(`
backends:
  - { name: b, type: remote, base_url: "http://127.0.0.1:9999/v1" }
models:
  - { name: tts-a, backend: b, kind: tts }
  - { name: tts-b, backend: b, kind: tts, default: true }
`);
    expect(new ModelRouter(base).defaultModelForKind('tts')?.name).toBe('tts-b');
    expect(new ModelRouter(base).defaultModelForKind('chat')).toBeUndefined();

    // 没标 default
    const none = parseConfigText(`
backends:
  - { name: b, type: remote, base_url: "http://127.0.0.1:9999/v1" }
models:
  - { name: tts-a, backend: b, kind: tts }
`);
    expect(new ModelRouter(none).defaultModelForKind('tts')).toBeUndefined();

    // 标了 default 但被禁用：不能拿一个不能服务的模型兜底
    const off = parseConfigText(`
backends:
  - { name: b, type: remote, base_url: "http://127.0.0.1:9999/v1" }
models:
  - { name: tts-off, backend: b, kind: tts, default: true, enabled: false }
`);
    expect(new ModelRouter(off).defaultModelForKind('tts')).toBeUndefined();
  });

  it('同一 kind 标了两个 default（都启用）→ 配置报错', () => {
    expect(() =>
      parseConfigText(`
backends:
  - { name: b, type: remote, base_url: "http://127.0.0.1:9999/v1" }
models:
  - { name: tts-a, backend: b, kind: tts, default: true }
  - { name: tts-b, backend: b, kind: tts, default: true }
`),
    ).toThrow(/already has default model/);
  });

  it('backend.endpoint_paths：端点 → 上游挂载路径', () => {
    const cfg = parseConfigText(`
backends:
  - { name: b, type: remote, base_url: "http://127.0.0.1:9999/v1", endpoint_paths: { tts: "/v1/audio/speech" } }
models: []
`);
    expect(cfg.backends[0]!.endpoint_paths).toEqual({ tts: '/v1/audio/speech' });
    expect(() =>
      parseConfigText(`
backends:
  - { name: b, type: remote, base_url: "http://127.0.0.1:9999/v1", endpoint_paths: { tts: "v1/audio/speech" } }
models: []
`),
    ).toThrow(/absolute paths/);
  });
});
