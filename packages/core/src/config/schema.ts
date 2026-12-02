import { z } from 'zod';
import { parseDuration } from '../util/time.js';
import { parseByteSize } from '../util/bytes.js';

/** 时长字段：接受 "5m"/"30s"/数字(ms)，归一化为毫秒 */
const durationMs = z
  .union([z.string(), z.number()])
  .transform((v, ctx) => {
    try {
      return parseDuration(v as string | number);
    } catch (e) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: (e as Error).message });
      return z.NEVER;
    }
  });

/** 字节数字段：接受 "512kb"/"20mb"/数字(字节)，归一化为字节数 */
const byteSize = z
  .union([z.string(), z.number()])
  .transform((v, ctx) => {
    try {
      return parseByteSize(v as string | number);
    } catch (e) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: (e as Error).message });
      return z.NEVER;
    }
  });

const boolDefault = (d: boolean) => z.boolean().optional().transform((v) => v ?? d);
const numDefault = (d: number) => z.number().int().nonnegative().optional().transform((v) => v ?? d);

export const healthCheckSchema = z
  .object({
    path: z.string().default('/health'),
    interval: durationMs.optional(),
    interval_ms: z.number().int().positive().optional(),
    expect_status: z.number().int().optional(),
    fail_threshold: z.number().int().positive().optional(),
  })
  .transform((h) => ({
    path: h.path,
    interval_ms: h.interval_ms ?? (h.interval ? h.interval : 5000),
    expect_status: h.expect_status,
    fail_threshold: h.fail_threshold ?? 3,
  }));

export const backendSchema = z
  .object({
    name: z.string().min(1),
    type: z.enum(['process', 'remote', 'cli', 'passthrough']),
    base_url: z.string().url().optional(),
    command: z.string().optional(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string()).optional(),
    cwd: z.string().optional(),
    cli_timeout: durationMs.optional(),
    cli_timeout_ms: z.number().int().optional(),
    /** 命中即视为后端降级（如 ROCm 初始化失败退回 CPU）的 stdout/stderr 子串，见 cli-runner */
    fail_on_output: z.array(z.string().min(1)).optional(),
    /** cli 型：{edit_prefix} 占位符的取值——请求带参考图（编辑）时注入 prompt 的前缀
     *（如 sd.cpp 的 <lora:…> 标签）；无参考图（纯文生图）时占位符替换为空串 */
    edit_prefix: z.string().optional(),
    output_content_type: z.string().optional(),
    health_check: healthCheckSchema.optional(),
    start_timeout: durationMs.optional(),
    start_timeout_ms: z.number().int().optional(),
    stop_grace_period: durationMs.optional(),
    stop_grace_period_ms: z.number().int().optional(),
    idle_timeout: durationMs.optional(),
    idle_timeout_ms: z.number().int().optional(),
    auto_start: boolDefault(true),
    max_concurrency: numDefault(8),
    queue_size: numDefault(64),
    queue_timeout: durationMs.optional(),
    queue_timeout_ms: z.number().int().optional(),
    restart: z
      .object({
        max_retries: z.number().int().nonnegative().default(3),
        backoff_base: durationMs.optional(),
        backoff_base_ms: z.number().int().optional(),
      })
      .transform((r) => ({
        max_retries: r.max_retries,
        backoff_base_ms: r.backoff_base_ms ?? (r.backoff_base ?? 2000),
      }))
      .optional(),
    auth: z.object({ header: z.string(), value: z.string() }).optional(),
    /** 上游 API Key（注入 Authorization: Bearer）；auth 显式配置时以 auth 为准；
     *  两者都缺省则原样透传客户端的 Authorization（上游 key 同自身设置） */
    api_key: z.string().min(1).optional(),
    /** HTTP 代理（如 http://127.0.0.1:8389）：转发与健康检查都经此代理连接上游；
     *  https 上游走 CONNECT 隧道。仅对有 HTTP 上游的后端（remote/passthrough/process）有意义 */
    proxy: z
      .string()
      .url()
      .refine((v) => /^https?:\/\//.test(v), { message: 'proxy must be an http(s) URL' })
      .optional(),
    /** 端点 → 上游挂载路径（绝对路径，按上游服务根解析），如 { tts: "/v1/audio/speech" } */
    endpoint_paths: z
      .record(
        z.string().min(1),
        z.string().regex(/^\//, { message: 'endpoint_paths values must be absolute paths like /tts' }),
      )
      .optional(),
    required_memory: z.object({ mem_mb: z.number().int().positive() }).optional(),
    priority: z.number().int().optional().transform((v) => v ?? 0),
    evictable: boolDefault(true),
  })
  .passthrough()
  .superRefine((b, ctx) => {
    if ((b.type === 'process' || b.type === 'cli') && !b.command) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['command'], message: `${b.type} backend "${b.name}" requires command` });
    }
    if (b.type === 'remote' && !b.base_url) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['base_url'], message: `remote backend "${b.name}" requires base_url` });
    }
    if (b.type === 'passthrough' && !b.base_url) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['base_url'], message: `passthrough backend "${b.name}" requires base_url` });
    }
    if (b.type === 'cli' && b.api_key) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['api_key'], message: `cli backend "${b.name}" has no HTTP upstream, api_key is meaningless` });
    }
    if (b.type === 'cli' && b.proxy) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['proxy'], message: `cli backend "${b.name}" has no HTTP upstream, proxy is meaningless` });
    }
  })
  .transform((b) => ({
    ...b,
    start_timeout_ms: b.start_timeout_ms ?? (b.start_timeout ?? 300_000),
    stop_grace_period_ms: b.stop_grace_period_ms ?? (b.stop_grace_period ?? 60_000),
    idle_timeout_ms: b.idle_timeout_ms ?? (b.idle_timeout ?? 900_000),
    queue_timeout_ms: b.queue_timeout_ms ?? (b.queue_timeout ?? 120_000),
    cli_timeout_ms: b.cli_timeout_ms ?? (b.cli_timeout ?? 300_000),
  }));

export const modelSchema = z.object({
  name: z.string().min(1),
  aliases: z.array(z.string()).optional(),
  backend: z.string().min(1),
  kind: z.enum(['chat', 'completion', 'embedding', 'image', 'asr', 'tts', 'decision', 'video']),
  /** /v1/models architecture.input_modalities 覆盖（如多模态决策模型 ["text","image"]）；缺省按 kind 默认 */
  input_modalities: z.array(z.string().min(1)).optional(),
  context_length: z.number().int().positive().optional(),
  max_tokens: z.number().int().positive().optional(),
  enabled: boolDefault(true),
  /** 该 kind 的缺省模型（不带 model 的端点如 /v1/tts 靠它路由）；同 kind 多个 → 配置报错 */
  default: boolDefault(false),
});

export const resourcesSchema = z.object({
  enabled: boolDefault(true),
  probe_interval: durationMs.optional(),
  probe_interval_ms: z.number().int().optional(),
  safety_margin_mb: numDefault(1024),
  evict_wait_timeout: durationMs.optional(),
  evict_wait_timeout_ms: z.number().int().optional(),
  allow_evict_busy: boolDefault(false),
}).transform((r) => ({
  enabled: r.enabled,
  probe_interval_ms: r.probe_interval_ms ?? (r.probe_interval ?? 5000),
  safety_margin_mb: r.safety_margin_mb,
  evict_wait_timeout_ms: r.evict_wait_timeout_ms ?? (r.evict_wait_timeout ?? 600_000),
  allow_evict_busy: r.allow_evict_busy,
}));

export const serverSchema = z.object({
  listen: z.string().default('127.0.0.1:8000'),
  // 数据面凭据：管 /v1/*（模型调用）。空数组 = 不配 Key，/v1 直接放行（本地默认）。
  // 空串 Key 会让 Key 校验「开着但没人能用」，所以直接不允许配出来。
  api_keys: z.array(z.string().min(1)).default([]),
  static_ui: boolDefault(true),
  // 管理面凭据：管 /api/v1/*（前端看板登录，会话 Cookie）。配了之后看板必须登录，
  // 且 Bearer Key 不再能进管理面——两套凭据各管一面、互不替代。
  // 未配 ui_auth 时管理面退回 API Key；两者都没配才完全放开（本地默认）。
  ui_auth: z
    .object({
      username: z.string().min(1),
      password: z.string().min(1),
      session_ttl: durationMs.optional(),
      session_ttl_ms: z.number().int().optional(),
    })
    .optional()
    .transform((u) =>
      u ? { ...u, session_ttl_ms: u.session_ttl_ms ?? (u.session_ttl ?? 7 * 24 * 3600_000) } : undefined,
    ),
});

export const storageSchema = z.object({
  type: z.literal('sqlite').default('sqlite'),
  path: z.string().default('./data/aya.db'),
  retention_days: z.number().int().positive().default(90),
});

/**
 * 后端 stdout/stderr 归档（<data_dir>/logs/<backend>.log）的增长策略。
 * 默认按天切：跨天时把旧文件改名为 <backend>-YYYY-MM-DD.log 另存，当天另起新文件，
 * 超过 keep_days 的历史文件自动删除——日志只在「当天/最近几天」内堆积，不会无限增长。
 */
export const logsSchema = z
  .object({
    /** run=每次拉起后端清空，只留本次运行（cli 后端每请求一次 spawn，即只留最近一次请求）；
     *  day=按天切，保留最近 keep_days 天（默认）；append=单文件一直追加（旧行为，仅配合 max_bytes 使用） */
    mode: z.enum(['run', 'day', 'append']).optional(),
    /** day 模式下保留几天的历史文件；0 = 只留当天 */
    keep_days: z.number().int().nonnegative().optional(),
    /** 单个日志文件大小上限，超限即截断保留最新内容（旧内容丢弃）；0 = 不限 */
    max_bytes: byteSize.optional(),
  })
  .transform((l) => ({
    mode: l.mode ?? ('day' as const),
    keep_days: l.keep_days ?? 3,
    max_bytes: l.max_bytes ?? 20 * 1024 * 1024,
  }));

export const proxySchema = z.object({
  idle_response_timeout: durationMs.optional(),
  idle_response_timeout_ms: z.number().int().optional(),
  max_upload_bytes: z.number().int().positive().optional(),
  log_raw_on_error: boolDefault(true),
  raw_log_max_bytes: z.number().int().positive().optional(),
}).transform((p) => ({
  idle_response_timeout_ms: p.idle_response_timeout_ms ?? (p.idle_response_timeout ?? 120_000),
  max_upload_bytes: p.max_upload_bytes ?? 104_857_600,
  log_raw_on_error: p.log_raw_on_error,
  raw_log_max_bytes: p.raw_log_max_bytes ?? 8192,
}));

/**
 * /v1/video 异步视频任务。dir 缺省在 loader 里按 storage.path 同目录的 videos/ 兜底
 * （storage.path 的相对路径解析先于这里，见 loadConfigFile）。
 */
export const videoSchema = z.object({
  dir: z.string().optional(),
  retention_days: z.number().int().positive().default(7),
  max_queue: z.number().int().positive().default(32),
});

export const appConfigSchema = z
  .object({
    server: serverSchema.default({}),
    storage: storageSchema.default({}),
    logs: logsSchema.default({}),
    resources: resourcesSchema.default({}),
    proxy: proxySchema.default({}),
    video: videoSchema.default({}),
    backends: z.array(backendSchema).default([]),
    models: z.array(modelSchema).default([]),
  })
  .superRefine((cfg, ctx) => {
    const names = new Set<string>();
    for (const b of cfg.backends) {
      if (names.has(b.name)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `duplicate backend name "${b.name}"` });
      }
      names.add(b.name);
    }
    // 每个 kind 最多一个 default：不带 model 的端点（/v1/tts）靠它定位，多义不如报错
    const defaultByKind = new Map<string, string>();
    for (const m of cfg.models) {
      if (!m.default) continue;
      const prev = defaultByKind.get(m.kind);
      if (prev) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom, path: ['models', m.name, 'default'],
          message: `kind "${m.kind}" already has default model "${prev}"`,
        });
      } else {
        defaultByKind.set(m.kind, m.name);
      }
    }
    const modelNames = new Set<string>();
    for (const m of cfg.models) {
      if (modelNames.has(m.name)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `duplicate model name "${m.name}"` });
      }
      modelNames.add(m.name);
      if (!names.has(m.backend)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom, path: ['models', m.name, 'backend'],
          message: `model "${m.name}" references unknown backend "${m.backend}"`,
        });
      }
    }
  });

export type ParsedAppConfig = z.infer<typeof appConfigSchema>;
