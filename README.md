# Aya — AI 模型请求转发管理与统计系统

本地/私有环境的 **AI 模型请求转发网关**：对外提供统一的 OpenAI 兼容 API，对内完成模型路由、后端进程托管（按需拉起 / 闲置卸载 / 崩溃重启）、资源感知加载（防 OOM）与请求统计看板。

详细设计见 [docs/requirements.md](docs/requirements.md) · [docs/design.md](docs/design.md) · [docs/api-design.md](docs/api-design.md)。

## 特性

- **OpenAI 兼容转发**：`/v1/chat/completions`（含 SSE 流式）、`/v1/completions`、`/v1/embeddings`、`/v1/images/generations`、`/v1/images/edits`（参考图 multipart 或 JSON base64，经 `{ref_image}` 占位符注入 CLI 后端如 sd-cli `-r`）、`/v1/audio/transcriptions`（multipart 流式）、`/v1/audio/speech`（二进制流透传）。请求体流式透传不缓冲，OpenAI SDK 只改 `base_url` + `model` 即可使用。
- **视频生成（任务制）**：`POST /v1/video` 提交（prompt + 可选参考图 + size 480p/720p/1080p + duration ≤10s，JSON base64 或 multipart）→ `202` 返回任务 → `GET /v1/video/{id}` 轮询进度 → `GET /v1/video/{id}/content` 取成片（webm/mp4）。MiniMax-H3 音视频联合生成；>720p 自动两阶段（草稿采样 + latent bicubic 潜空间放大精修）加速；SQLite 持久队列、单 GPU 串行消费、内存准入、保留期清理。详见 [docs/api-design.md](docs/api-design.md) A5c。
- **llama.cpp 原生语音入口**：`POST /v1/tts`（`input`/`prompt` 别名、`lang`、`voice`、`speaker_ref(_b64)`、`response_format`、`stream`、采样参数）与一行取音频的 `GET /v1/tts?input=文本&voice=音色`——`voice` 传自定义音色 id/name 即克隆；请求体不带 `model`，网关按 `?model=` → `kind: tts` 的 `default` 模型路由，上游默认打服务根 `/tts`（`backend.endpoint_paths` 可改写到 `/v1/audio/speech`）。入口统一在 `/v1` 下，服务根不再挂 `/tts`。
- **决策模型（System One）**：`/v1/systemone`（llama.cpp TypeSafe-compatible System One API）——`kind: decision` 模型对 `state` 回答 `choice`/`score`/`noul` 类型题，返回概率化决策（`answers` + `usage.input_tokens`），支持 `images`/`files` 图片输入（需 mmproj）；`/v1/models` 的 `architecture.output_modalities` 含 `decisions` 供客户端识别。
- **后端进程托管**：配置命令拉起 llama.cpp / vLLM / 任意自带 OpenAI API 的推理进程；健康检查、按需冷启动、闲置超时优雅卸载（杀进程组确保内存释放）、崩溃退避重启、并发闸门与排队。
- **纯转发上游（passthrough）**：把远程 OpenAI 兼容 API（如 `http://127.0.0.1:8731/v1`）直接挂为后端——不托管进程、不做健康探测，恒可服务，上游不可达快速失败。上游 api key 三种配法：`api_key: "sk-xxx"` 注入 Bearer（独立于网关自身 `api_keys`，可不同）；或 `auth` 显式头；或都不配——原样透传客户端的 Authorization（上游 key 同自身设置）。
- **资源感知加载（防 OOM）**：统一内存主机只判定系统内存（MemAvailable），按**及时内存情况**准入——运行中后端按进程树（含子进程）实测驻留（`/proc/<pid>/smaps_rollup` 跨树求和）参与扣减，声明值仅作加载窗口预留；一切进程启动前做准入检查 + 并发预留记账；加载**严格串行**（同一时刻只加载一个引擎，后到者等前序加载完毕重新估算，防并行瞬时峰值合计 OOM）；内存不足时按「低优先级 → 闲置最久」选择驱逐候选，等待其闲置后卸载腾挪；内存被**运行中的一次性 cli**（生图/TTS）预留时按瞬态占用处理——cli 无常驻进程可停、不参与驱逐，但预留随进程退出必然释放，故静默等其跑完而非毫秒级 503；准入判定用**即时读数**（`/proc/meminfo` 现读）而非周期缓存快照，正在 `draining` 或**刚刚卸载**的后端按「在途释放」等待而非按「无候选」拒绝——否则会出现「旧模型刚被杀掉，新模型连吃几个 503」（内核归还几十 GB 需要时间，周期快照还停在旧余量上）；超时返回 503 `resource_unavailable` 附阻塞详情，绝不赌一把启动。
- **模型主动加载/卸载**：`POST /api/v1/models/{name}/load|unload`，支持同步等待与任务状态查询。
- **日志与统计**：每请求落库（TTFT、延迟、token、缓存命中、时间线），SQLite 存储 + 异步批量写入；聚合统计 API + 内置 React 看板（总览/趋势/明细下钻/后端状态与内存面板，顶栏统一自动刷新 5s/10s/30s/60s/关）。
- **运维**：鉴权分两面、凭据不互用——API Key（`server.api_keys`）只管数据面 `/v1/*`（未配即放行，key 短哈希脱敏落库；`GET /v1/models` 例外，作为发现型接口不校验 Key），看板登录（`server.ui_auth` 用户名密码 + HttpOnly 会话 Cookie）只管管理面 `/api/v1/*`；配置热加载、结构化日志、`/healthz`；后端 stdout/stderr 归档按 `logs` 策略增长（默认按天切 + 保留 3 天 + 单文件 20MB 截断，可 `mode: run` 只留本次运行）。

## 快速开始

```bash
pnpm install
pnpm -r build
cp config.example.yaml config.yaml   # 模板内路径为 path/to/… 占位，换成本机实际路径
node packages/server/dist/index.js --config config.yaml
```

打开 `http://127.0.0.1:8000/` 查看统计看板；`/healthz` 健康检查。

客户端接入（与官方 OpenAI 用法一致）：

```python
from openai import OpenAI
client = OpenAI(base_url="http://127.0.0.1:8000/v1", api_key="sk-any")
client.chat.completions.create(model="qwen2.5-0.5b", messages=[{"role": "user", "content": "你好"}])
```

文字转语音（llama.cpp 原生入口，`GET` 一行拿音频文件）：

```bash
# voice 可省；传 POST /v1/audio/voices 上传过的音色 id 或 name 即克隆该音色
curl -OJ "http://127.0.0.1:8000/v1/tts?input=%E4%BD%A0%E5%A5%BD&voice=myvoice"

# 不带 model 时到底用了谁：响应头 X-Aya-Model / X-Aya-Backend
curl -s -D - -o /dev/null "http://127.0.0.1:8000/v1/tts?input=%E4%BD%A0%E5%A5%BD" | grep -i x-aya
```

`?input=` 之外还可带 `voice`、`lang`、`response_format`、`n_predict` 等；请求体不带 `model` 时需给 `&model=`，或给某个 `kind: tts` 模型标 `default: true`。语音入口只有 `/v1/tts`（与 `/v1/audio/speech` 并列在 `/v1` 下）；上游若按 llama.cpp 挂在服务根，网关自行补路径。

配置说明见 [config.example.yaml](config.example.yaml)（含 process / remote / passthrough / cli 四类后端与逐字段注释；填好本机路径后存为 `config.yaml`，该文件不入库）。

## 开发

```bash
pnpm -r test        # vitest：core 纯逻辑单测 + server 集成测试（mock 后端）
pnpm -r typecheck   # tsc --noEmit
pnpm --filter @aya/server dev   # tsx 热跑（读仓库根 config.yaml）
pnpm --filter @aya/web dev      # 前端 dev（代理到 8000）
```

目录结构：

```
packages/core     纯逻辑：配置 schema、路由、状态机、闲置判定、资源准入（可脱离进程单测）
packages/server   Fastify 网关：转发引擎、进程管理、资源管理、SQLite 统计、管理 API
packages/web      React + Vite + ECharts 统计看板（构建产物由网关静态托管）
```

## 端到端验证（真实小模型）

```bash
cp config-e2e.example.yaml config-e2e.yaml   # 填入本机 llama-server 与 gguf 路径
node packages/server/dist/index.js --config config-e2e.yaml
```

模板 [config-e2e.example.yaml](config-e2e.example.yaml) 配置了三个真实小模型后端（llama.cpp，CPU 模式；填好本机路径后另存为 `config-e2e.yaml`，该副本不入库）：

| 模型 | 后端 | 验证点 |
|---|---|---|
| Qwen2.5-0.5B-Instruct (q8) | qwen-chat | chat 冷启动、SSE 流式、别名 gpt-4o-mini、闲置 90s 卸载 |
| Qwen3-VL-Embedding-2B | embed | embeddings 冷启动、usage 统计 |
| Qwen3-ASR-1.7B | asr | multipart 音频上传流式转发 |

已验证：冷启动 2s 应答、流式逐块透传、闲置卸载后内存实际释放、OpenAI Python SDK 直连（models/chat/stream/embeddings）。

## Docker

```bash
docker build -t aya .
docker compose up
```

## 状态码与错误码

网关自身错误统一 OpenAI 风格 `{"error":{"message","type","code"}}`；上游错误原样透传。完整表见 [docs/api-design.md §D](docs/api-design.md)。
