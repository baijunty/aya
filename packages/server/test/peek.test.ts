import { describe, it, expect } from 'vitest';
import { Readable } from 'node:stream';
import { scanHeadFields, peekRequest } from '../src/proxy/peek.js';

const scan = (s: string) => scanHeadFields(Buffer.from(s, 'utf8'));

describe('scanHeadFields（JSON 前缀字节级扫描）', () => {
  it('model 在最前（OpenAI 请求常见形态）', () => {
    expect(scan('{"model":"gpt-4o","messages":[]}')).toEqual({ model: 'gpt-4o' });
  });

  it('model 在 stream 之后也能拿到，stream 一并识别', () => {
    expect(scan('{"stream":true,"model":"m1"}')).toEqual({ model: 'm1', stream: true });
    expect(scan('{"model":"m1","stream":true}')).toEqual({ model: 'm1', stream: true });
    expect(scan('{"stream":false,"model":"m1"}')).toEqual({ model: 'm1', stream: false });
  });

  it('键与冒号/值之间的空白', () => {
    expect(scan('{ "model" : "m1" , "stream" : true }')).toEqual({ model: 'm1', stream: true });
  });

  it('嵌套对象/数组里的 "model" 不误中', () => {
    expect(scan('{"a":{"model":"inner"},"model":"real"}')).toEqual({ model: 'real' });
    expect(scan('{"messages":[{"role":"user","content":"model\":\"evil"}],"model":"real"}')).toEqual({
      model: 'real',
    });
  });

  it('字符串值里的结构字符/转义不破坏状态机', () => {
    expect(scan('{"note":"},{\\"model\\":\\"fake\\"}","model":"real"}')).toEqual({ model: 'real' });
  });

  it('model 为 null / 非字符串 → 不提取', () => {
    expect(scan('{"model":null}')).toEqual({});
    expect(scan('{"model":{"x":1}}')).toEqual({});
  });

  it('截断前缀：model 值已闭合即返回', () => {
    expect(scan('{"model":"m1","messages":[{"content":"abc')).toEqual({ model: 'm1' });
  });

  it('截断在 model 值中间 → 不误报', () => {
    expect(scan('{"model":"m1')).toEqual({});
    expect(scan('{"model":"m')).toEqual({});
  });

  it('UTF-8 多字节内容不干扰', () => {
    expect(scan('{"messages":[{"content":"你好世界，模型名在中文里不会出现"}],"model":"m1"}')).toEqual({
      model: 'm1',
    });
  });

  it('无 model 的前缀返回空', () => {
    expect(scan('{"messages":[{"role":"user"}')).toEqual({});
  });
});

async function collect(r: NodeJS.ReadableStream): Promise<number> {
  let n = 0;
  for await (const c of r) n += (c as Buffer).length;
  return n;
}

describe('peekRequest（JSON）', () => {
  it('请求体 > PEEK_MAX(256KB)：整体 parse 不可能成功，靠前缀扫描拿到 model 且流完整', async () => {
    const big = 'x'.repeat(300 * 1024);
    const body = JSON.stringify({ model: 'big-model', messages: [{ role: 'user', content: big }] });
    const raw = Readable.from(Buffer.from(body, 'utf8'));
    const peeked = await peekRequest(raw, 'application/json');
    expect(peeked.model).toBe('big-model');
    expect(await collect(peeked.body)).toBe(Buffer.byteLength(body));
  });

  it('大请求体分小块喂入（模拟 TCP 分块边界）也能拿到 model', async () => {
    const big = 'x'.repeat(300 * 1024);
    const body = Buffer.from(JSON.stringify({ model: 'big-model', stream: true, messages: [{ role: 'user', content: big }] }), 'utf8');
    // 故意用与 model 字段错位的小块
    const raw = Readable.from((function* () {
      for (let i = 0; i < body.length; i += 4093) yield body.subarray(i, i + 4093);
    })());
    const peeked = await peekRequest(raw, 'application/json');
    expect(peeked.model).toBe('big-model');
    expect(peeked.stream).toBe(true);
    expect(await collect(peeked.body)).toBe(body.length);
  });

  it('小请求体走整体 parse（fields 摘要可用）', async () => {
    const body = JSON.stringify({ model: 'm', messages: [1, 2, 3], max_tokens: 10 });
    const peeked = await peekRequest(Readable.from(Buffer.from(body)), 'application/json');
    expect(peeked.model).toBe('m');
    expect(peeked.fields).toMatchObject({ max_tokens: 10, messages_count: 3 });
  });

  it('缺 model 的小请求体 → model undefined（路由层报 missing_model）', async () => {
    const peeked = await peekRequest(Readable.from(Buffer.from('{"messages":[]}')), 'application/json');
    expect(peeked.model).toBeUndefined();
  });

  it('contentChars：成功记录用的请求体前缀，独立于 maxRawBytes', async () => {
    const body = JSON.stringify({ model: 'm', messages: [{ role: 'user', content: '你好，介绍一下上海' }] });
    const peeked = await peekRequest(Readable.from(Buffer.from(body, 'utf8')), 'application/json', {
      contentChars: 24,
    });
    // 没开 log_raw_on_error（maxRawBytes=0）也照样留前缀
    expect(peeked.rawHead).toBeUndefined();
    expect(peeked.contentHead).toBe(body.slice(0, 24));
  });

  it('contentChars 按字符计：中文正文分块到达也不会被字节窗口截短', async () => {
    const body = Buffer.from(
      JSON.stringify({ model: 'm', messages: [{ role: 'user', content: '中'.repeat(500) }] }),
      'utf8',
    );
    const peeked = await peekRequest(chunked(body, 97), 'application/json', { contentChars: 200 });
    expect(peeked.contentHead).toBe(body.toString('utf8').slice(0, 200));
  });
});

// —— multipart ——

const BOUNDARY = '----ayaPeekTest';

type MpPart =
  | { kind: 'field'; name: string; value: string }
  | { kind: 'file'; name: string; filename: string; mime: string; data: Buffer };

function multipartBody(parts: MpPart[]): { body: Buffer; contentType: string } {
  const chunks: Buffer[] = [];
  for (const p of parts) {
    chunks.push(Buffer.from(`--${BOUNDARY}\r\n`, 'utf8'));
    chunks.push(
      p.kind === 'file'
        ? Buffer.from(
            `Content-Disposition: form-data; name="${p.name}"; filename="${p.filename}"\r\nContent-Type: ${p.mime}\r\n\r\n`,
            'utf8',
          )
        : Buffer.from(`Content-Disposition: form-data; name="${p.name}"\r\n\r\n`, 'utf8'),
    );
    chunks.push(p.kind === 'file' ? p.data : Buffer.from(p.value, 'utf8'));
    chunks.push(Buffer.from('\r\n', 'utf8'));
  }
  chunks.push(Buffer.from(`--${BOUNDARY}--\r\n`, 'utf8'));
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${BOUNDARY}` };
}

/** 按 socket 读块大小切片喂入，复现真实 HTTP 请求的分块节奏 */
function chunked(buf: Buffer, size = 64 * 1024): Readable {
  return Readable.from(
    (function* () {
      for (let i = 0; i < buf.length; i += size) yield buf.subarray(i, i + size);
    })(),
  );
}

describe('peekRequest（multipart）', () => {
  it('字段顺序 image → prompt → model（DSH 插件实际顺序）：model 排在 1.7MB 图片后也能拿到，流完整', async () => {
    // 回归：旧实现 raw 同时 tee 给 out 和 busboy，out 无人消费 → 16KB 缓冲灌满 →
    // 背压 pause 掉请求流 → busboy 读不到图片后面的 model → 3 秒超时 missing_model。
    const img = Buffer.alloc(1700 * 1024, 0x5a);
    const { body, contentType } = multipartBody([
      { kind: 'file', name: 'image', filename: 'a.png', mime: 'image/png', data: img },
      { kind: 'field', name: 'prompt', value: '把背景换成星空' },
      { kind: 'field', name: 'model', value: 'qwen-image-edit' },
    ]);
    const t0 = Date.now();
    const peeked = await peekRequest(chunked(body), contentType);
    expect(peeked.model).toBe('qwen-image-edit');
    // 不该再靠 3 秒超时兜底放行
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(await collect(peeked.body)).toBe(body.length);
    expect(peeked.uploadBytes).toBeGreaterThan(0);
  });

  it('model 排在图片前同样正常，且只缓冲到 model 即放行', async () => {
    const img = Buffer.alloc(300 * 1024, 0x11);
    const { body, contentType } = multipartBody([
      { kind: 'field', name: 'model', value: 'm-first' },
      { kind: 'file', name: 'image', filename: 'a.png', mime: 'image/png', data: img },
    ]);
    const peeked = await peekRequest(chunked(body), contentType);
    expect(peeked.model).toBe('m-first');
    expect(await collect(peeked.body)).toBe(body.length);
  });

  it('转发流逐字节完整：重建流与原 body 一致', async () => {
    const img = Buffer.from(Array.from({ length: 200_000 }, (_, i) => i % 251));
    const { body, contentType } = multipartBody([
      { kind: 'file', name: 'image', filename: 'a.bin', mime: 'application/octet-stream', data: img },
      { kind: 'field', name: 'model', value: 'm1' },
    ]);
    const peeked = await peekRequest(chunked(body, 4093), contentType);
    const got: Buffer[] = [];
    for await (const c of peeked.body) got.push(c as Buffer);
    expect(Buffer.concat(got).equals(body)).toBe(true);
  });

  it('无 model 字段：流读完即返回 undefined，不等超时', async () => {
    const { body, contentType } = multipartBody([{ kind: 'field', name: 'prompt', value: 'hi' }]);
    const t0 = Date.now();
    const peeked = await peekRequest(Readable.from(body), contentType);
    expect(peeked.model).toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(await collect(peeked.body)).toBe(body.length);
  });

  it('超过 maxUploadBytes → 以 payload_too_large 拒绝', async () => {
    const img = Buffer.alloc(256 * 1024, 0x7f);
    const { body, contentType } = multipartBody([
      { kind: 'file', name: 'image', filename: 'a.png', mime: 'image/png', data: img },
      { kind: 'field', name: 'model', value: 'm1' },
    ]);
    await expect(peekRequest(chunked(body), contentType, { maxUploadBytes: 64 * 1024 })).rejects.toMatchObject({
      status: 413,
      code: 'payload_too_large',
    });
  });
});
