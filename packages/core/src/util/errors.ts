/** 网关统一错误（api-design.md §D） */
export class AyaError extends Error {
  constructor(
    public readonly status: number,
    public readonly type: string,
    public readonly code: string,
    message: string,
    public readonly param?: string,
  ) {
    super(message);
    this.name = 'AyaError';
  }

  toJSON(): { error: { message: string; type: string; code: string; param?: string } } {
    return {
      error: {
        message: this.message,
        type: this.type,
        code: this.code,
        ...(this.param ? { param: this.param } : {}),
      },
    };
  }
}

export const AyaErrors = {
  missingModel: (detail?: string) =>
    new AyaError(400, 'invalid_request_error', 'missing_model', detail ?? 'missing "model" in request', 'model'),
  missingInput: (endpoint: string) =>
    new AyaError(
      400, 'invalid_request_error', 'missing_input',
      `missing "input" text for ${endpoint} (JSON field "input" or query ?input=)`, 'input'),
  invalidRequest: (msg: string, param?: string) =>
    new AyaError(400, 'invalid_request_error', 'invalid_request', msg, param),
  endpointKindMismatch: (endpoint: string, model: string, kind: string) =>
    new AyaError(
      400, 'invalid_request_error', 'endpoint_kind_mismatch',
      `model "${model}" (kind=${kind}) cannot serve endpoint "${endpoint}"`, 'model'),
  invalidApiKey: () =>
    new AyaError(401, 'authentication_error', 'invalid_api_key', 'invalid or missing API key'),
  invalidCredentials: () =>
    new AyaError(401, 'authentication_error', 'invalid_credentials', 'invalid username or password'),
  /**
   * 管理面缺/过期会话。`viaApiKey=true` 表示调用方拿 Bearer Key 来撞管理接口：
   * 两套凭据各管一面，Key 不算登录，这里把它说明白，省得对方以为 Key 权限不够。
   */
  sessionExpired: (viaApiKey = false) =>
    new AyaError(
      401, 'authentication_error', 'session_expired',
      viaApiKey
        ? 'login session missing or expired (API keys authenticate /v1 only; /api/v1 needs the dashboard login cookie)'
        : 'login session missing or expired',
    ),
  modelNotFound: (name: string) =>
    new AyaError(404, 'invalid_request_error', 'model_not_found', `model "${name}" not found`, 'model'),
  backendNotFound: (name: string) =>
    new AyaError(404, 'invalid_request_error', 'backend_not_found', `backend "${name}" not found`, 'backend'),
  voiceNotFound: (id: string) =>
    new AyaError(404, 'invalid_request_error', 'voice_not_found', `voice "${id}" not found`, 'voice'),
  payloadTooLarge: (max: number) =>
    new AyaError(413, 'invalid_request_error', 'payload_too_large', `upload exceeds max_upload_bytes (${max})`),
  queueFull: (backend: string) =>
    new AyaError(429, 'rate_limit_error', 'queue_full', `backend "${backend}" queue is full`, 'backend'),
  queueTimeout: (backend: string, detail?: string) =>
    new AyaError(504, 'timeout', 'queue_timeout',
      `queue wait timed out on backend "${backend}"${detail ? `: ${detail}` : ''}`),
  backendStartFailed: (backend: string, detail?: string) =>
    new AyaError(502, 'bad_gateway', 'backend_start_failed',
      `backend "${backend}" failed to start${detail ? `: ${detail}` : ''}`),
  upstreamUnreachable: (backend: string, detail?: string) =>
    new AyaError(502, 'bad_gateway', 'upstream_unreachable',
      `upstream "${backend}" unreachable${detail ? `: ${detail}` : ''}`),
  cliFailed: (backend: string, detail?: string) =>
    new AyaError(502, 'bad_gateway', 'cli_failed',
      `cli backend "${backend}" failed${detail ? `: ${detail}` : ''}`),
  backendDegraded: (backend: string, detail: string) =>
    new AyaError(502, 'bad_gateway', 'backend_degraded',
      `cli backend "${backend}" reported a fatal condition and was killed: ${detail}`),
  upstreamStall: (backend: string) =>
    new AyaError(502, 'bad_gateway', 'upstream_stall', `upstream "${backend}" produced no bytes within idle timeout`),
  backendStopped: (backend: string) =>
    new AyaError(503, 'service_unavailable', 'backend_stopped',
      `backend "${backend}" is stopped and auto_start is disabled`, 'backend'),
  backendDraining: (backend: string) =>
    new AyaError(503, 'service_unavailable', 'backend_draining', `backend "${backend}" is draining`, 'backend'),
  backendCrashed: (backend: string) =>
    new AyaError(503, 'service_unavailable', 'backend_crashed', `backend "${backend}" has crashed`, 'backend'),
  resourceUnavailable: (detail: string) =>
    new AyaError(503, 'service_unavailable', 'resource_unavailable', `insufficient memory: ${detail}`),
  loadInProgress: (backend: string) =>
    new AyaError(409, 'invalid_request_error', 'load_in_progress',
      `backend "${backend}" has an in-progress load task`, 'backend'),
};
