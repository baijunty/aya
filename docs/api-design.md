# Aya API 设计文档

- 版本：v0.3
- 日期：2026-10-14
- 关联：[需求文档](requirements.md) · [详细设计](design.md)
- 变更：v0.2 新增 B1a 模型主动加载/卸载接口与资源查询接口（资源准入 + 驱逐等待，防 OOM）
- 变更：v0.3 适配统一内存主机：资源维度仅系统内存（`mem_mb`），响应中无显存字段

分两类：**A. OpenAI 兼容转发接口**（`/v1/*`，对客户端）与 **B. 管理/统计接口**（`/api/v1/*`，对前端看板与运维）。

---

## 0. 通用约定

- **Base URL**：`http://<host>:<port>`（默认 `127.0.0.1:8000`）。客户端把 OpenAI SDK 的 `base_url` 指到这里即可。
- **鉴权**：两套凭据各管一面，不交叉。
  - **API Key（`server.api_keys`）→ 数据面 `/v1/*`**：非空时必须 `Authorization: Bearer <key>`，否则 401 `invalid_api_key`；**为空即不校验，`/v1/*` 直接放行**（本地默认）。登录会话不参与数据面鉴权——没配 Key 时程序化调用绝不会被要求「先登录」。**唯一例外：`GET /v1/models` 不校验 Key**（模型列表是发现型接口，客户端拿到 Key 之前也该能列一遍；数据面其余端点、含 `/v1/tts` 与 `/v1/audio/*`，鉴权不变）。
  - **登录会话（`server.ui_auth`）→ 管理面 `/api/v1/*`**：配置后看板必须登录（`aya_session` Cookie，HttpOnly），未登录 401 `session_expired`，前端据此弹登录页。**凭据不互用**：配了 `ui_auth` 后 Bearer Key 也进不了 `/api/v1/*`（401 `session_expired`，message 里点明 Key 只用于 `/v1`）；未配 `ui_auth` 时管理面退回 `api_keys`，两者都没配才放开。
  - `/healthz`、`GET /v1/models`、`/api/v1/auth/login|logout` 与静态前端资源（`/`、`/assets/*`）不鉴权。监听非环回地址而某一面完全无凭据时，启动日志打 WARN。
- **请求 ID**：网关为每个 `/v1` 请求生成 `request_id`，响应头回 `X-Aya-Request-Id`，同时落库，供明细下钻。
- **命中回显**：响应头另带 `X-Aya-Model`（路由到的网关模型名）与 `X-Aya-Backend`（后端名）。不带 `model` 的端点（llama.cpp 形态的 `POST /v1/tts`、`GET /v1/tts?input=`）靠 default 兜底，到底谁念的看这两个头。
- **透传**：`/v1/*` 的请求体、应答体、状态码、关键响应头原样透传；仅注入/覆盖必要头（见各接口）。
- **错误体**（网关自身产生）：
  ```json
  { "error": { "message": "model 'foo' not found", "type": "invalid_request_error", "code": "model_not_found", "param": "model" } }
  ```
  上游后端返回的错误**原样透传**，不改写。

---

## A. OpenAI 兼容转发接口（`/v1/*`）

所有接口按请求 `model` 路由到后端；`model` 支持别名解析。请求体流式透传，响应按下表回传。

> 例外一：llama.cpp 原生的语音入口 `POST /v1/tts`（见 A8c）请求体里根本没有 `model`——路由与上游路径都由网关补齐。
> 例外二：`GET /v1/models` 不鉴权（见 §0）。

### A1. `GET /v1/models` — 模型列表（不鉴权）

返回已启用模型（OpenAI 格式）。配了 `api_keys` 时本接口也不要求 Bearer：客户端列模型不需要凭据，带不带 Key 都回 200。

```json
{
  "object": "list",
  "data": [
    { "id": "qwen2.5-7b-instruct", "object": "model", "created": 1700000000, "owned_by": "aya",
      "architecture": { "input_modalities": ["text"], "output_modalities": ["text"] },
      "context_length": 32768 }
  ]
}
```
> `context_length` 为扩展字段（若客户端 schema 严格可忽略）。别名不单独列出（`id` 为规范名）。
> `architecture` 沿用 llama.cpp 语义：原生决策模型 `output_modalities` 含 `"decisions"`，
> 客户端用 `architecture?.output_modalities?.includes("decisions")` 识别并改走 `/v1/systemone`；
> `input_modalities` 默认按 kind 推导，模型可用 `input_modalities` 配置覆盖（如多模态决策模型 `["text","image"]`）。

### A2. `POST /v1/chat/completions` — 聊天补全

- 请求：OpenAI Chat Completions 体；从 body 提取 `model`、`stream`。
- 非流式：透传 JSON，解析 `usage`（含 `prompt_tokens_details.cached_tokens`）落统计。
- 流式（`stream:true`）：`Content-Type: text/event-stream` 逐块透传，**首个携带 token 的帧**记 TTFT（role-only 起始帧、`: ping` 注释心跳不算，`timeline.first_byte` 记录流打开时刻）；旁路解析末尾 usage chunk。
- 响应头：`X-Aya-Request-Id`、`X-Aya-Model`、`X-Aya-Backend`；流式加 `Cache-Control: no-cache`、`X-Accel-Buffering: no`。

请求示例（客户端视角，与官方一致）：
```json
{ "model": "qwen2.5-7b-instruct", "stream": true,
  "messages": [{"role":"user","content":"你好"}],
  "stream_options": { "include_usage": true } }
```

### A3. `POST /v1/completions` — 文本补全（P1）

同 A2 语义，OpenAI Legacy Completions 体；`model` 路由，流式透传。

### A4. `POST /v1/embeddings` — 向量（P1）

透传；统计记 `prompt_tokens`（来自 usage），无 token 输出。

### A5. `POST /v1/images/generations` — 图片生成

- JSON 请求透传；`model` 路由（kind=image）。
- 统计摘要记 `n`、`size`、`response_format`；token 不适用（记 0，`req_summary` 存图片参数）。
- 响应透传（b64_json 或 url）。
- cli 型后端（如 sd.cpp 的 sd-cli）：网关解析 `prompt`/`size`/`n`/`seed` 注入命令占位符
  （`{prompt}` `{width}` `{height}` `{seed}` `{batch_count}` `{output_pattern}`），spawn 生成 PNG 后
  以 OpenAI images JSON（`data[].b64_json`）返回。
- Turbo 加速（Qwen-Image-2.1-Turbo）：纯后端参数，网关无特判——蒸馏权重 +
  `--sigmas qwen-image-2.1-turbo --steps 8 --cfg-scale 1.0 --sampling-method euler`
  （sigma 预设 = 1.0,0.978453,...,0.0，实际步数由 sigma 个数决定）。单独注册一个 cli 后端与
  模型名（如 `qwen-image-turbo`）即可与基础版并存、按 `model` 路由切换。
- MOSS-Image（SFT）：同为纯后端参数。sd.cpp 侧组件为 5B DiT + Qwen3.5-9B 文本编码器
  （`--llm`）+ FLUX.2 VAE，且**必须**传官方 Qwen3.5 `tokenizer.json`（`--tokenizer`，
  其词表与 sd.cpp 内置 Qwen 词表不同）。默认 `--cfg-scale 3.0`、discrete 调度（flow shift 5）、
  20 步 euler；宽高需为 16 的倍数。仅文生图，后端 args 不配 `{ref_image}`。
- MiniMax-H3-Image（MiniMax）：同为纯后端参数（sd.cpp docs/minimax_h3_image.md）。
  组件为 pruned DiT（含六步 PDD 输出头）+ MiniMax-H3 Qwen3-VL-32B 文本编码器
  （`--llm`，safetensors 自带 vision tower）+ H3-Image 专用 VAE（视频 VAE 不兼容）。
  官方固定 `--cfg-scale 1.0`（蒸馏无引导通道，`negative_prompt` 不生效）、euler、
  `--sigmas minimax-h3-image` 六步调度；尺寸向上对齐 32 倍数。文生图与参考图编辑共用
  同一套权重，后端 args 配 `{ref_image}` 即同时服务 generations 与 edits。

### A5b. `POST /v1/images/edits` — 图片编辑

- 两种请求形态，均路由到 kind=image 的 cli 后端：
  - **multipart/form-data**（OpenAI 官方形态）：`model` + `prompt` + `image`（可多个 `image[]`）
    文件部分，可选 `n`/`size`/`seed`/`negative_prompt` 字段；受 `max_upload_bytes` 限制。
  - **JSON**：`prompt` + `image`（base64 字符串或其数组，兼容 `data:image/...;base64,` 前缀）。
- 参考图落盘临时目录后经 `{ref_image}` 占位符注入命令（sd.cpp 为 `-r`，多张展开为
  `-r a.png -r b.png`，顺序保持）；请求无参考图时该 flag 连同占位符一并剔除，
  同一后端可同时服务 generations。
- 响应与 A5 相同（`data[].b64_json`）；`req_summary` 额外记 `ref_images` 张数。
- 后端 args 里没有 `{ref_image}` 的模型（如 MOSS-Image，sd.cpp 侧仅支持文生图）不消费参考图：
  edits 请求会按 prompt 正常出图但忽略上传的图片，选择模型时需自行区分。
- Qwen-Image-2.1 编辑要求：文本编码器需带 vision tower（safetensors int8_convrot 自带；
  GGUF 文本编码器需配套 `--llm_vision` mmproj）。分辨率取 `size`，建议 32 的倍数。

### A5c. `POST /v1/video` — 视频生成（任务制异步）

视频生成动辄十几分钟，同步等待不现实，本端点为**任务制**（参照 Kling/Luma 形态）：
提交返回 202 + 任务对象，轮询查状态，完成后取成片。任务持久化在 SQLite（重启不丢队列），
编排在 `server/src/video/jobs.ts`（单 worker 串行消费，经 `acquireCli` 过并发闸门与内存准入）。

| 端点 | 说明 |
| --- | --- |
| `POST /v1/video` | 提交任务 → `202` + task 对象 |
| `GET /v1/video` | 任务列表（`?limit=&offset=`，新→旧） |
| `GET /v1/video/:id` | 任务详情（`status`: queued/processing/succeeded/failed/canceled，`progress` 0-100，`stage`） |
| `GET /v1/video/:id/content` | 下载成片（`video/webm` / `video/mp4`；未就绪 409） |
| `DELETE /v1/video/:id` | queued 取消；终态删除任务与文件；processing 拒绝 409 |

请求（JSON 或 multipart，multipart 的 `image` 为文件部分）：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `model` | kind=video 的 default 模型 | 如 `minimax-h3-video` |
| `prompt` | 必填 | 画面+声音描述（H3 音视频联合生成，自带音轨） |
| `image` | — | 参考图（JSON base64 / dataURL，或 multipart 文件） |
| `image_mode` | `reference` | 图像模式，见下「图像模式」：`reference`=参考引用；`first_frame`=首帧生成 |
| `size` | `480p` | `480p`(864×480)/`720p`(1280×736)/`1080p`(1920×1088) 或 `WxH`（自动 32 对齐） |
| `duration` | 5 | 秒，≤10；帧数向上对齐 17k+5 网格 @24fps（5s→124 帧） |
| `draft_size` | 自动 | 两阶段草稿分辨率覆盖（见下） |
| `format` | `webm` | `mp4` 由 ffmpeg 后转（libopenh264+aac） |
| `seed` | -1 | |

**分辨率两阶段**（>720p 的加速策略）：目标像素 ≤720p 单段直出；>720p 走 sd-cli 原生两阶段——
草稿（默认 720p，可用 `draft_size` 降到 480p 换速度）采样后 `--hires --hires-upscaler "Latent (bicubic)"
--hires-steps 4 --hires-denoising-strength 0.4` 在潜空间放大精修到目标（1080p 放大比 1.5×，训练域内）。
`first_frame` 与两阶段互斥（sd.cpp 关键帧 + hires 不支持），提交时即 400。

**图像模式**（`image_mode`，只传图不传该字段时**一律按 `reference` 处理**，想首帧必须显式声明）：

| 模式 | 语义 | 权重 / sd-cli flag | 组合限制 |
| --- | --- | --- | --- |
| `reference`（缺省） | 参考引用：图作主体/风格条件，画面按 prompt 重新构图 | Ref2VA，`-r` | 可与 >720p 两阶段组合 |
| `first_frame` | 首帧生成：图即视频第一帧，向后延展 | fl2va，`-i` | 与两阶段互斥（>720p 提交即 400） |

校验规则：`first_frame` 未带图 → 400；`first_frame` + `size` >720p → 400（改 `reference` 或降尺寸）。
首帧模式建议目标 `size` 与图片宽高比接近（差异大时首帧被拉伸到目标分辨率）。提交响应/任务详情
的 `params.image_mode` 回显实际生效模式，可据此确认走的是哪条路。

```bash
# 首帧生成（JSON，base64 图）
curl -X POST $BASE/v1/video -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"prompt":"镜头缓缓推进，海浪涌动","image":"data:image/png;base64,...",
       "image_mode":"first_frame","duration":5}'

# 参考引用（multipart 文件；不写 image_mode 即 reference）
curl -X POST $BASE/v1/video -H "Authorization: Bearer $KEY" \
  -F prompt="主体在雨中旋转，霓虹反光" -F image=@subject.png -F duration=5
```

**cli 后端占位符**（video 型用法，见 config.yaml `video-sdcpp-minimax-h3`）：
`{dit_model}` 由网关按模式注入（参考图→`dit_model_ref2va` 字段，无图/首帧→`dit_model_fl2va`；
字段名刻意避开 `dit_model`，否则被 interpolateArgs 的 cfg 同名字段抢先替换）；`{ref_flag}` 随模式取
`-r`/`-i`，无图时与 `{ref_image}` 一并剔除；`{extra_args}` 展开两阶段的 `--hires` 参数组（新增的
条件参数块占位符）。进度由 sd-cli 日志行解析（get_learned_condition→sampling→decode→saving）。

**统计**：提交记 `endpoint=video`（202）；每次生成完成补记 `endpoint=video_generate`
（latency=真实生成时长，看板按后端维度可下钻）。成片存 `video.dir`（缺省 storage 同目录 `videos/`），
`video.retention_days`（默认 7）到期连文件带记录清理；`video.max_queue`（默认 32）限在途任务数，超出 429。

**MiniMax-H3 实测基线**（gfx1151 统一内存，GPU 空闲整卡驻留，2026-11-16 经本端点跑通）：
864×480×56 帧（2s）端到端 327s；864×480×124 帧（5s，缺省规格）874s ≈ 14.5 min（采样 ~13 min）。
权重 51.5 GiB 整卡驻留，**不可加 `--offload-to-cpu`**（统一内存下双份驻留换页卡死）；
与 flash_serve（RSS ~69 GiB / GTT ~23 GiB）**互斥**——共存时 ROCm 只剩 ~36 GiB，整卡与
`--max-vram` 流送都会在 compute 缓冲分配处 OOM，需等它闲置自退。
`required_memory` 57 GiB 参与准入（挡内存真不够的场景；flash_serve 的 GPU 占用要看 GTT 才知道）。

**轮询语义**：`progress` 单调不回退。`stage` 依次为 `queued` → `starting`（spawn+权重加载，
约占 1/3 墙钟，此段不细分）→ `encoding_text`(15) → `sampling`(20→58，按 sd-cli 的 `N/M - x.it`
步数线性推进) → `sampling_done`(60) → `hires_sampling`(62→88，仅两阶段) → `decoding`(90) /
`decoding_audio`(93) → `saving`(97) → `done`(100)。失败时 `status=failed` 且 `error` 带后端摘要，
完整日志在 `data/logs/<backend>.log`。

### A6. `POST /v1/audio/transcriptions` — ASR（语音转文字）

- **multipart/form-data**：`file`（音频）+ `model` + 可选 `language`/`prompt`/`response_format`/`temperature`。
- 网关用 busboy 边读边取 `model` 字段路由，`file` 流式转发（受 `max_upload_bytes` 限制，超限 413）。
- 响应透传（json/text/srt/vtt/verbose_json）。统计：`req_summary` 记音频字节数与（若可得）时长，token 记 0。

### A7. `POST /v1/audio/translations` — 语音翻译（P2）

同 A6。

### A8. `POST /v1/audio/speech` — TTS（文字转语音）

- JSON 请求（`model`、`input`、`voice`、`response_format`、`speed`）透传。
- 响应为**二进制音频流**（`audio/mpeg|wav|...`），边收边发，累计 `resp_bytes`。
- 统计：`req_summary` 记 `input` 字符数、`voice`、`response_format`；token 记 0。
- cli 型后端：`voice` 传自定义音色 id 或 name（见 A8b），网关把音色样本经 `{speaker_file}` 占位符注入命令。

### A8b. 自定义音色（OpenAI custom voices 风格）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/v1/audio/voices` | multipart 上传：`name`（必填）、`audio_sample`（音频样本文件，必填）、`consent`（可选）。返回 voice 对象 `{id, object:"audio.voice", created_at, name, type:"audio_sample"}` |
| GET | `/v1/audio/voices` | 音色列表 `{object:"list", data:[...]}` |
| POST | `/v1/audio/voices/{id}` | JSON `{name}` 改名 |
| DELETE | `/v1/audio/voices/{id}` | 删除（连同样本文件） |

同一套 handler 双挂载到管理面 `/api/v1/voices[...]`（方法、参数、响应完全一致）：音色是网关侧存的资源，增删改属管理动作，而看板只有登录会话拿不到 Key，故前端走 `/api/v1/voices` 这一份；程序化调用走 `/v1/audio/voices`（认 API Key）。

样本存 `data/voices/<id>.<ext>`，元数据在 SQLite `voices` 表。`/v1/audio/speech` 的 `voice` 按 id 精确匹配，未命中再按 name（大小写不敏感）；都不存在 → 404 `voice_not_found`。

### A8c. `POST /v1/tts` / `GET /v1/tts?input=` — llama.cpp 原生语音合成

请求形态对齐 llama.cpp server 的 `POST /tts`（[tools/server/README.md](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md)），但**入口收在网关的 `/v1` 下**——服务根不再挂 `/tts`（llama.cpp 客户端把 base 后的路径写成 `/v1/tts` 即可，其余照旧）。响应是上游音频字节（`audio/wav` 等）原样透传，因此 `curl -o out.wav` 直接得到语音文件。

与 `/v1/audio/speech` 的两点实质差别，网关各自做了适配：

| | `/v1/audio/speech`（OpenAI） | `/v1/tts`（llama.cpp 形态） |
|---|---|---|
| 路由依据 | 请求体 `model` | 请求体不带 `model`（一个实例只挂一个 TTS 模型）→ 依次取 JSON/multipart 的 `model` 字段、`?model=`，都没有时用 `kind: tts` 中标了 `default: true` 的模型；仍无 → 400 `missing_model`（提示怎么写） |
| 上游挂载路径 | `base_url` 下的 `/v1/audio/speech` | **上游服务根** `/tts`（llama.cpp 不在 `/v1` 下挂它；网关入口在 `/v1` 与此无关）；上游只有 OpenAI 形态时用 `backend.endpoint_paths: { tts: "/v1/audio/speech" }` 改写 |

请求参数（JSON；文本缺失 → 400 `missing_input`）：

| 字段 | 说明 |
|---|---|
| `input` | 待合成文本。别名 `prompt`（llama.cpp）、`text`；网关统一归一为 `input` 下发 |
| `model` | 可选，仅供网关路由；缺省时补上兜底选中的模型名（OpenAI 形态的上游把它当必填） |
| `lang`、`voice` | 语种 / 音色（模型相关，如 `zh`、`serena`）。`voice` **同样可用 `?voice=` 传**：命中自定义音色库（A8b，按 id 精确、再按 name 大小写不敏感）即克隆该音色——cli 后端经 `{speaker_file}` 注入样本；命中不了按「模型自带音色名」理解并原样下发，不报 404（`/v1/audio/speech` 入口维持原有的 `voice_not_found`） |
| `speaker_ref_b64` | base64 参考音频（音色克隆）。multipart 形态也可上传 `speaker_ref` 文件（文件优先，同 llama.cpp） |
| `response_format` | `wav`（默认）/ `pcm` |
| `stream` | `true`：边合成边回传（透传上游的分块字节） |
| `top_k`、`top_p`、`repeat_penalty`、`seed`、`n_predict` | 采样与生成上限，原样下发上游 |

```shell
# 1) llama.cpp 原生形态
curl -X POST http://127.0.0.1:8000/v1/tts \
  -H "Content-Type: application/json" \
  -d '{"model":"qwen3-tts","input":"你好，这句由网关后面的 TTS 模型念出来。","lang":"zh"}' \
  -o out.wav

# 2) ?input= 简版：一行 curl（或浏览器）直接拿语音文件，响应带 Content-Disposition: attachment
#    voice 可以是模型自带音色名，也可以是 POST /v1/audio/voices 上传过的音色 id / name（=克隆）
curl -OJ "http://127.0.0.1:8000/v1/tts?input=%E4%BD%A0%E5%A5%BD&model=qwen3-tts&voice=voice_1a2b3c4d5e6f"

# 3) multipart 上传参考音色
curl -X POST http://127.0.0.1:8000/v1/tts \
  -F "model=qwen3-tts" -F "input=用这个声音念一遍" \
  -F "speaker_ref=@/path/to/reference.wav;type=audio/wav" -o out.wav
```

- `GET` 形态由网关把查询串拼成上面的 JSON 请求体：方法下发时转 `POST`（llama.cpp 只注册了 `post("/tts")`），`n_predict`/`seed`/`top_p` 等按原生类型下发，客户端的 query 不再重复带给上游。
- 四类后端都可用：`process`/`remote`/`passthrough` 走 HTTP 转发（音频流原样透传，含 `stream=true`）；`cli` 型（一次性 `llama-tts`）按文本 spawn 生成文件回传，`speaker_ref`/`speaker_ref_b64` 落盘后经 `{speaker_file}` 注入命令。
- 用了哪个模型：响应头 `X-Aya-Model` / `X-Aya-Backend`（`curl -i` 直接看到），事后可按 `X-Aya-Request-Id` 在 `/api/v1/stats/requests/<id>` 下钻。
- 统计：`endpoint=tts`；`req_summary` 记 `tts_via`（`query`/`body`/`raw`）、`input_chars`、`voice`、`lang`、`response_format`、`stream`、`speaker_ref`。

### A8d. `POST /v1/systemone` — 决策模型（System One）

llama.cpp **TypeSafe-compatible System One API** 透传（非流式）：对 `state` 回答带类型的题，返回概率化决策。仅 `kind: decision` 模型可路由（其余 kind → 400 `endpoint_kind_mismatch`）。

请求体（`model` 必填，网关按其路由；其余字段原样透传上游）：

```json
{
  "model": "d1-3b",
  "state": "Customer message: I was charged twice for my order last week and nobody has replied.",
  "images": ["data:image/png;base64,..."],
  "questions": {
    "route":   { "type": "choice", "instructions": "Which team should handle this?",
                 "criteria": { "billing": null, "shipping": null, "technical": null } },
    "angry":   { "type": "noul", "instructions": "Is the customer angry?" },
    "urgency": { "type": "score", "instructions": "How urgent is this?",
                 "criteria": ["can wait", "this week", "today", "right now"] }
  }
}
```

- `state`：字符串/对象/数组（非字符串按 JSON 文本给模型）；纯图片提问可为 `null`（lfm2-d1 系）。
- `images`/`files`：data URL 数组，需模型支持图片且后端加载了 mmproj。
- `questions[].type`：`choice`（criteria 为选项→描述映射）/ `score`（2~10 级描述数组）/ `noul`（可选 true/false 描述）。

响应（上游原样透传）：

```json
{
  "model": "...",
  "answers": {
    "route":   { "type": "choice", "choice": "billing",
                 "probabilities": { "billing": 0.97, "shipping": 0.01, "technical": 0.02 },
                 "confidence": 0.96 },
    "angry":   { "type": "noul", "noul": 0.2 },
    "urgency": { "type": "score", "score": 1.58,
                 "legend": { "0": "can wait", "1": "this week", "2": "today", "3": "right now" },
                 "probabilities": { "0": 0.09, "1": 0.43, "2": 0.27, "3": 0.2 }, "confidence": 0.23 }
  },
  "usage": { "input_tokens": 152, "output_tokens": 0 }
}
```

统计落库：`usage.input_tokens/output_tokens` 方言映射为 `prompt_tokens/completion_tokens`（决策不产 token，completion 恒 0）；`req_summary` 记 `questions_count`、`state_chars`、`images` 数，不记正文。上游错误原样透传（如缺 `questions` → 400）。

### A9. `GET /healthz` — 健康检查（不鉴权）

```json
{
  "status": "ok",
  "uptime_s": 3600,
  "backends": [
    { "name": "qwen-vllm", "state": "ready", "inflight": 2, "idle_remaining_ms": 540000 },
    { "name": "whisper-local", "state": "stopped", "inflight": 0 }
  ]
}
```
`status`：任一后端 `crashed` → `degraded`；否则 `ok`。（供探活，不阻断流量。）

---

## B. 管理 / 统计接口（`/api/v1/*`）

供前端看板与运维使用。鉴权归 `ui_auth`（登录会话）管，配了就必须登录——此时 Bearer Key 不能替代登录（数据面 `/v1/*` 反过来也只认 `api_keys`，见 §0）。时间参数统一用**毫秒时间戳** `from`/`to`，缺省 `to=now`、`from=now-7d`。

### B0. 看板登录（`ui_auth` 配置后启用）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/v1/auth/login` | 不鉴权。JSON `{username, password}`；成功下发 `Set-Cookie: aya_session=<64hex>; HttpOnly; SameSite=Lax; Max-Age=<ttl>` 并返回 `{status,user,expires_at}`；错误 401 `invalid_credentials` |
| POST | `/api/v1/auth/logout` | 清除会话 Cookie（幂等） |
| GET | `/api/v1/auth/me` | 鉴权。返回 `{ui_auth, user, via}`（via=session/api_key/anonymous；`api_key` 只在未配 `ui_auth` 时出现）；未登录 401 `session_expired`，前端据此弹登录页 |

会话为内存态（网关重启失效），TTL 由 `server.ui_auth.session_ttl` 控制（缺省 7d）；密码仅存 SHA-256 摘要，比较用 timingSafeEqual。前端任意管理请求收到 401 即回到登录页。配置热加载时若用户名/密码/TTL 未变，已有会话**保留**（改一行无关配置不会把已登录的人踢下线）；改了凭据才全量失效。

### B1. 后端与模型管理

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/backends` | 所有后端运行时状态 |
| POST | `/api/v1/backends/{name}/start` | 手动启动（process 型） |
| POST | `/api/v1/backends/{name}/stop` | 手动停止（drain 后停） |
| POST | `/api/v1/backends/{name}/restart` | 重启 |
| POST | `/api/v1/models/{name}/load` | **主动加载模型**（资源准入 + 必要时驱逐等待，见 B1a） |
| POST | `/api/v1/models/{name}/unload` | **主动卸载模型**（优雅 drain 后停止，可 force，见 B1a） |
| GET | `/api/v1/resources` | 设备内存快照、占用/预留与进行中加载任务（见 B1a） |
| GET | `/api/v1/models` | 配置视角的模型列表（含 kind、backend、enabled、别名） |
| POST | `/api/v1/config/reload` | 触发配置热加载，返回 diff 摘要 |
| GET | `/api/v1/events?backend=&limit=100` | 最近后端事件（start/stop/crash/idle_stop） |

`GET /api/v1/backends` 响应：
```json
{ "backends": [
  { "name": "qwen-vllm", "type": "process", "state": "ready",
    "inflight": 1, "queued": 0, "uptime_ms": 120000,
    "last_activity_ms": 1730000000000, "idle_remaining_ms": 540000,
    "idle_timeout_ms": 900000,
    "counters": { "starts": 3, "stops": 2, "crashes": 0, "idle_stops": 2 } }
]}
```
`idle_remaining_ms` = `idle_timeout - (now - last_activity)`，前端「闲置倒计时」直接用。

### B1a. 模型主动加载 / 卸载（资源感知）

#### `POST /api/v1/models/{name}/load?wait=true&timeout_ms=600000`

主动为该模型对应后端加载模型：资源准入（不足则按策略**等待既有模型闲置并卸载腾挪**）→ 启动进程 → 等待就绪。请求触发的 auto_start 与崩溃重启走同一准入。

- 幂等：已 `ready` → 200 `already_loaded`；`starting`/`evicting` 中 → 202，请求**附加到进行中的加载任务**（不重复启动）。
- `wait=true`（默认）：阻塞至就绪/失败/超时；超时但任务仍在进行 → **202**（任务后台继续，可轮询本接口或 B1）。`wait=false`：立即 202。
- remote 后端：200 `status:"noop"`（无进程可管理，仅健康确认）。

响应（200/202 同构）：

```json
{ "model": "qwen2.5-7b-instruct", "backend": "qwen-vllm",
  "status": "pending_resources",
  "resources": {
    "need_mb": 17408,                  // 声明 16384 + 安全余量 1024
    "free_mb": 6000, "total_mb": 65536
  },
  "waiting_for": [ { "backend": "whisper-local", "reason": "idle_inflight", "inflight": 1 } ]
}
```

`status` ∈ `ready | already_loaded | loading | pending_resources`；`waiting_for` 列出正在等待其闲置后卸载的后端。

失败（503，驱逐等待超时或无可驱逐候选）：

```json
{ "error": {
    "message": "insufficient memory: need 17408MB (incl. margin), free 6000MB; blocked by qwen-72b (mem 40000MB, evictable=false)",
    "type": "service_unavailable", "code": "resource_unavailable" } }
```

#### `POST /api/v1/models/{name}/unload?force=false`

主动优雅停止该模型对应后端（drain 进行中请求 → SIGTERM → 超时 SIGKILL），与闲置卸载同执行路径，事件 reason=`manual_unload`；`force=true` 跳过 drain 等待。

```json
{ "model": "whisper-large-v3", "backend": "whisper-local", "status": "stopping",
  "affects_models": ["whisper-large-v3", "whisper-small"] }
```

- 后端服务多个模型时 `affects_models` 提示影响面（卸载以**后端**为粒度）。
- 该后端存在进行中的加载任务 → 409 `load_in_progress`。
- remote 后端 → 200 `status:"noop"`。

#### `GET /api/v1/resources`

```json
{ "ts": 1729600000000,
  "mem": { "total_mb": 65536, "free_mb": 24000 },   // free=MemAvailable 语义（统一内存）
  "reserved": [ { "backend": "qwen-vllm", "mem_mb": 17408, "phase": "running", "live_mb": 16900 } ],
  "loading": "gufo-14b",
  "load_ops": [ { "backend": "gufo-14b", "state": "evicting",
                  "victims": ["whisper-local"], "waiters": 2, "deadline": 1729600600000 } ] }
```

前端「设备内存面板」与「正在等待 xxx 模型闲置卸载」提示的数据源；`free_mb` 基于 MemAvailable（含可回收缓存），与 OOM 规避口径一致。`mem_mb` 为记账值（加载窗口=声明值含余量）；`phase=running` 时附 `live_mb` 进程树（含子进程）实测驻留总量——准入按及时口径：running 后端扣进程树实测文件页驻留，驱逐腾挪按实测驻留总量估算。`loading` 为当前持有全局加载锁（正在加载）的后端——加载严格串行，其余加载任务排队等待（`load_ops` 中呈 `admitting`）。

### B2. 统计概览

`GET /api/v1/stats/summary?from=&to=&model=&endpoint=`

```json
{
  "range": { "from": 1729000000000, "to": 1729600000000 },
  "requests": { "total": 1234, "ok": 1200, "fail": 34, "success_rate": 0.972 },
  "tokens": { "prompt": 900000, "completion": 210000, "total": 1110000, "cached": 300000 },
  "cache_hit_rate": 0.333,
  "latency_ms": { "avg": 820, "p50": 610, "p95": 2100, "p99": 3400 },
  "ttft_ms": { "avg": 180, "p95": 420 },
  "by_model": [ { "model": "qwen2.5-7b-instruct", "requests": 1000, "tokens": 900000 } ]
}
```

### B3. 趋势序列（图表）

`GET /api/v1/stats/series?from=&to=&granularity=hour&metric=requests&model=&endpoint=`

- `granularity` ∈ `minute|hour|day`（默认按范围自适应：≤2d→hour，≤31d→day，其余→hour）。
- `metric` ∈ `requests|latency|ttft|pp|tg|tokens|cache`（默认 `requests`；`latency`/`ttft` 返回 avg+p95，单位 ms）。
- `pp`/`tg` 为 prefill / decode 速度趋势（avg+p95，单位 tok/s），口径与 B4 明细列一致：仅统计**流式且 TTFT 量到 token 帧**的请求，pp=(prompt−cached)/(ttft−排队)，tg=completion/(latency−ttft)；配合 `model=` 可看单个 chat 模型的速度走势。

```json
{ "granularity": "hour", "metric": "requests",
  "series": [ { "bucket": 1729000800000, "value": 42 }, ... ] }
```
`metric=latency` 时点为 `{ "bucket":..., "avg":..., "p95":... }`；`tokens` 返回 `{bucket, prompt, completion}`。

### B4. 请求明细（分页 + 过滤）

`GET /api/v1/stats/requests?from=&to=&model=&endpoint=&status=ok|fail&stream=1&page=1&page_size=50`

```json
{ "total": 1234, "page": 1, "page_size": 50,
  "items": [
    { "request_id": "req_ab12...", "ts_start": 1729600000123, "model": "qwen2.5-7b-instruct",
      "endpoint": "chat", "api_path": "/v1/chat/completions", "backend": "qwen-vllm", "is_stream": true,
      "status_code": 200, "ok": true, "latency_ms": 730, "ttft_ms": 150,
      "total_tokens": 512, "cached_tokens": 128 }
  ] }
```
列表为**精简字段**；完整字段走 B5。

### B5. 单请求详情（下钻）

`GET /api/v1/stats/requests/{request_id}`

```json
{
  "request_id": "req_ab12...", "ts_start": 1729600000123, "ts_end": 1729600000853,
  "client_addr": "127.0.0.1", "key_id": "k1",
  "endpoint": "chat", "api_path": "/v1/chat/completions", "model": "qwen2.5-7b-instruct", "backend": "qwen-vllm",
  "is_stream": true, "status_code": 200, "ok": true, "error": null,
  "latency_ms": 730, "backend_ms": 700, "ttft_ms": 150,
  "prompt_tokens": 400, "completion_tokens": 112, "total_tokens": 512,
  "cached_tokens": 128, "tokens_estimated": false,
  "req_bytes": 812, "resp_bytes": 4096,
  "req_summary": { "max_tokens": 512, "temperature": 0.7 },
  "req_content": "{\"model\":\"qwen2.5-7b-instruct\",\"messages\":[{\"role\":\"user\",\"content\":\"介绍一下上海",
  "timeline_ms": { "queue": 0, "backend_start": 0, "backend_ttfb": 140, "total": 730 }
}
```
`timeline_ms` 供前端画「到达→排队→后端启动→首包→完成」时间线。
`api_path` 是客户端实际打进来的路径（不含查询串）。`endpoint` 是多对一的归类——image 同时挂 `/v1/images/generations` 与 `/v1/images/edits`、asr 挂 `/v1/audio/transcriptions` 与 `/v1/audio/translations`、tts 挂 `/v1/audio/speech` 与 `/v1/tts`——「这条请求走的哪条 API」只有路径本身说得清，看板列表的「路径」列与详情标题下都直接显示。后台补记的记录（视频生成 `video_generate`）没有 HTTP 入口，为 `null`；`api_path` 落库之前的历史行同样为 `null`，前端按端点推断一个代表值并标「推断」。
`req_content` 是 chat 请求体前 200 字符（**正常返回也记**，与 `proxy.log_raw_on_error` 无关）；失败请求另有 `req_raw`/`resp_raw`（请求体/上游错误响应头部），其余端点成功请求两者皆空。

### B5a. 清理过期请求明细

`POST /api/v1/stats/requests/purge`

请求体 JSON：`{ "before": <epoch ms>, "dry_run": true|false }`。`before` 必须是不晚于当前时刻的时间戳；删除 `ts_start < before` 的 request_logs，并按同一时间点清理 backend_events（与每日 retention 行为一致）。

- `dry_run=true` 只统计不删除，供前端确认框展示条数：

```json
{ "dry_run": true, "before": 1728950400000, "would_delete": 1234, "events_would_delete": 5 }
```

- `dry_run=false`（缺省）实际删除：

```json
{ "dry_run": false, "before": 1728950400000, "deleted": 1234, "events_deleted": 5 }
```

注意：DELETE 只释放库内空闲页，SQLite 文件本身不缩小（后续写入会复用空闲页）。`before` 缺失/非法或指向未来 → 400 `invalid_request`。

### B6. 后端维度统计

`GET /api/v1/stats/backends?from=&to=`

```json
{ "backends": [
  { "backend": "qwen-vllm", "starts": 3, "stops": 2, "crashes": 0, "idle_stops": 2,
    "requests": 1000, "uptime_ms": 5400000 }
]}
```

---

## C. 前端页面 ↔ 接口映射

| 页面 | 调用 |
|---|---|
| 总览 Overview | B2 summary（今日/7d/30d 切换） |
| 趋势 Trends | B3 series（请求量、延迟、token、模型占比；pp/tg 速度趋势 + 模型过滤） |
| 请求明细 Requests | B4 requests（过滤分页，含「路径」列）→ 点击行 B5 详情下钻（标题下显示请求 API 路径 `api_path`，可复制）；B5a purge 按时间段清理过期数据（dry_run 预览条数 + 确认框） |
| 后端状态 Backends | B1 backends（状态/闲置倒计时）+ B1a load/unload 按钮 + GET resources 内存面板 + B6 累计 + 手动 start/stop/restart |

自动刷新：顶栏统一节拍 5s/10s/30s/60s/关（默认 10s，localStorage 记忆），总览/趋势/请求明细/后端状态跟随同一节拍；标签页切后台自动暂停、回到前台立即补一次。面板右上角显示「刷新中 / 更新于」，后端状态的闲置倒计时与运行时长在两次轮询之间按秒本地插值。时间范围为全局状态，切页保持，并随刷新节拍一起滑动。

---

## D. 状态码与错误码（网关侧）

| HTTP | type | code | 触发 |
|---|---|---|---|
| 400 | invalid_request_error | missing_model | 缺 `model` 或 JSON 非法（`/v1/tts` 没给 model 且该 kind 无 `default` 模型时也是它） |
| 400 | invalid_request_error | missing_input | 语音合成拿不到待合成文本（`input`/`prompt`/`text`/`?input=` 全缺） |
| 400 | invalid_request_error | endpoint_kind_mismatch | 接口与模型 kind 不符 |
| 401 | authentication_error | invalid_api_key | 数据面 `/v1/*`：配了 `api_keys` 但 Bearer 缺失/错误（数据面只认 Key，会话不算） |
| 401 | authentication_error | invalid_credentials | 看板登录用户名/密码错误 |
| 401 | authentication_error | session_expired | 管理面 `/api/v1/*`：配了 `ui_auth` 但会话 Cookie 缺失/过期（带 Bearer Key 也算，message 会点明 Key 只用于 `/v1`） |
| 404 | invalid_request_error | model_not_found | 模型未配置/禁用 |
| 404 | invalid_request_error | backend_not_found | 管理接口后端名不存在 |
| 413 | invalid_request_error | payload_too_large | 上传超 `max_upload_bytes` |
| 429 | rate_limit_error | queue_full | 后端排队已满 |
| 502 | bad_gateway | backend_start_failed | 后端启动失败/超时 |
| 502 | bad_gateway | cli_failed | cli 型后端非零退出/超时/无产出 |
| 502 | bad_gateway | backend_degraded | cli 型后端输出命中 `fail_on_output`（如 GPU 不可用静默退回 CPU），已整组杀进程快速失败 |
| 502 | bad_gateway | upstream_stall | 上游空闲超时（无字节） |
| 503 | service_unavailable | backend_stopped | 后端未运行且 `auto_start=false` |
| 503 | service_unavailable | backend_draining | 后端正在优雅停止 |
| 504 | timeout | queue_timeout | 排队等待超时（含资源紧张等待腾挪超时） |
| 503 | service_unavailable | resource_unavailable | 加载资源不足且驱逐等待超时/无可驱逐候选（附阻塞详情） |
| 409 | invalid_request_error | load_in_progress | 目标后端存在进行中的加载任务 |

上游后端自身返回的 4xx/5xx 与错误体**原样透传**，不套用上表。

---

## E. 兼容性说明

- 目标：`openai` Python/Node SDK 仅改 `base_url` + `api_key` + `model` 即可用。
- 流式遵循 OpenAI SSE 帧格式（`data: {chunk}\n\n` … `data: [DONE]\n\n`），网关不改写帧内容。
- `usage` 依赖上游遵循 `stream_options.include_usage`；上游不带 usage 时走本地估算（流式对累计的增量文本编码 completion tokens）并打 `tokens_estimated` 标记。
- 上游回 `gzip/deflate/br/zstd` 压缩响应（远端 API 的常态）时，网关只为统计解一份明文，转发给客户端的字节流与 `content-encoding` 头原样保留，由客户端自行解压；`resp_bytes` 记压缩后的线上字节数。
- 扩展字段（`context_length`、`X-Aya-Request-Id`、`X-Aya-Model`、`X-Aya-Backend`、`/api/v1/*`）均为增量，不影响标准 OpenAI 客户端。
- llama.cpp 原生形态的 `POST /v1/tts`（及 `GET /v1/tts?input=`）与 OpenAI 的 `/v1/audio/speech` 并存：前者请求体不带 `model`，网关按「请求体字段 → `?model=` → `kind: tts` 的 `default` 模型」路由；上游路径默认取上游服务根 `/tts`（llama.cpp 的挂载位置，与网关入口在 `/v1` 下无关），只有 OpenAI 形态的上游用 `backend.endpoint_paths` 改写到 `/v1/audio/speech`。
- 语音入口统一在 `/v1` 下：服务根 `/tts` 已撤销（无路由，404），原直连 `/tts` 的 llama.cpp 客户端改指 `/v1/tts`。
- `GET /v1/models` 不校验 API Key（发现型接口），数据面其余端点鉴权不变。
