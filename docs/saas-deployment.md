# Nuwa Pi 3D Agent — Web SaaS 部署与接入指南

本文档说明如何以 **原生 Node.js** 或 **Docker / Docker Compose** 两种方式将本项目部署为面向第三方使用的多租户 Web SaaS 服务，并配置自定义 LLM 端点、API Key 与模型。

---

## 1. SaaS 架构概览

```mermaid
flowchart LR
    Client["第三方业务系统 / Web 浏览器"] -->|HTTP + X-API-Key| Server["Nuwa Web SaaS Server (:8080)"]

    subgraph Runtime["Docker 容器 / 原生 Node.js 进程"]
        Server --> Static["Web 3D Studio 前端 (dist/)"]
        Server --> Auth["多租户 API Key 鉴权 + 限流"]
        Auth --> Queue["并发受控任务队列 (MAX_CONCURRENT_JOBS)"]
        Queue --> Pi["Headless Pi Agent SDK<br/>(无 bash 沙箱，支持自定义 LLM 端点/模型)"]
        Queue --> Sculta["外部独立 CLI: sculta-3d<br/>(GPL-3.0 进程隔离)"]
        Queue --> Remotion["Remotion + Chromium + FFmpeg<br/>(1080p MP4 / 16:9 & 9:16 封面)"]
    end

    Queue --> Storage["租户隔离存储<br/>data/tenants/<tenantId>/jobs/<jobId>/"]
    Queue -.->|可选 Webhook + SSRF 校验| Webhook["第三方回调服务"]
```

---

## 2. LLM 端点、API Key 与模型配置（纯 `.env` 环境变量）

服务端启动时会自动加载根目录 `.env`（原生部署与 Docker Compose 通用），由 [server/services/llmConfig.ts](../server/services/llmConfig.ts) 解析并注入 Pi 的 `AuthStorage` 与 `ModelRegistry`，无需手动编写 `models.json`。

### 场景 A：自定义端点（OpenAI 兼容网关 / OneAPI / NewAPI / vLLM / 代理地址）
```env
ENABLE_PI_AGENT=true
LLM_PROVIDER=custom
LLM_API_PROTOCOL=openai-completions
LLM_BASE_URL=https://your-gateway.example.com/v1
LLM_API_KEY=sk-your-llm-key
LLM_MODEL=gpt-4o
```
- `LLM_API_PROTOCOL` 支持：`openai-completions`（默认）、`openai-responses`、`anthropic-messages`、`google-generative-ai`。
- 自定义注册的模型默认启用 `input: ["text", "image"]`，可直接支持四视图 `preview.png` 的多模态 Visual Self-QA 闭环（请确保所用模型具备视觉读图能力）。
- 可选参数：`LLM_CONTEXT_WINDOW`（默认 `128000`）、`LLM_MAX_TOKENS`（默认 `16384`）、`LLM_REASONING=true|false`、`LLM_THINKING_LEVEL=off|minimal|low|medium|high`。

### 场景 B：官方厂商直连（不设置 `LLM_BASE_URL`）
```env
ENABLE_PI_AGENT=true
ANTHROPIC_API_KEY=sk-ant-...
LLM_MODEL=anthropic/claude-sonnet-4-5
```
或使用 Gemini / OpenAI / OpenRouter：
```env
GEMINI_API_KEY=AIza...
LLM_MODEL=google/gemini-2.5-pro
```
也可以仅替换官方厂商的代理地址（例如保留 `LLM_PROVIDER=anthropic` 并设置 `LLM_BASE_URL=https://your-anthropic-proxy.example.com` + `LLM_API_KEY=...`）。

### 启动后校验 LLM 状态
```bash
curl http://localhost:8080/api/health
```
返回 JSON 中的 `llm` 字段会显示当前生效的 `configured`、`provider`、`modelId`、`baseUrl`、`protocol` 与 `supportsVision`（不会泄露 API Key）。

---

## 3. 两种部署方式

### 方式一：原生 Node.js 部署
前置要求：Node.js `>= 22`、`ffmpeg` / `ffprobe`、本机 Chrome / Chromium（用于 1080p 视频渲染），可选全局安装 `npm i -g sculta-3d@0.4.7` 加速编译。

```bash
cp .env.example .env
# 按需编辑 .env 中的 SAAS_API_KEYS 以及 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL

npm ci
npm run build
npm run audio:synth
npm run start
```
服务默认监听 `http://0.0.0.0:8080`（自动加载根目录 `.env`），访问首页即可打开 Web 3D Studio。

### 方式二：Docker / Docker Compose 部署（推荐）
[Dockerfile](../Dockerfile) 已内置多阶段构建、Node 22、Chromium、FFmpeg、中文字体与独立 `sculta-3d` CLI，并以非 root 用户运行。

```bash
cp .env.example .env
# 编辑 .env 配置 SAAS_API_KEYS 和 LLM 参数

docker compose up -d --build
```
- 持久化数据卷：`nuwa_data` 挂载至 `/var/lib/nuwa/data`。
- 共享内存：`shm_size: "1gb"` 确保 Chromium / WebGL 渲染稳定。
- 健康检查：`GET /api/health`。
- 如前侧已有宿主机反向代理（如 Nginx / Caddy / Cloudflare），请在 `/api/v1/jobs/*/events` 路由关闭代理缓冲（`proxy_buffering off`）以保证 SSE 实时推送。

---

## 4. 第三方 REST & SSE API 快速接入

配置 `SAAS_API_KEYS` 后，所有 `/api/v1/jobs/*` 请求均需携带 `X-API-Key: <key>` 或 `Authorization: Bearer <key>`（SSE `EventSource` 可通过 `?apiKey=<key>` 传参）。

```bash
# 1. 提交自然语言 AI 建模任务（由沙箱化 Pi Agent 执行）
curl -X POST http://localhost:8080/api/v1/jobs/generate \
  -H "Content-Type: application/json" \
  -H "X-API-Key: sk_live_acme_replace_me" \
  -d '{
    "name": "cyber-fox-mascot",
    "prompt": "生成一个戴护目镜的 Q 版毛绒小狐狸，标准 A-Pose，15 关节可绑骨",
    "preset": "plush"
  }'

# 2. 提交 Sculta-Pipe 源码直编任务（无需 LLM Key，~200ms 级出图）
curl -X POST http://localhost:8080/api/v1/jobs/generate \
  -H "Content-Type: application/json" \
  -H "X-API-Key: sk_live_acme_replace_me" \
  -d '{
    "name": "demo-bear",
    "templateId": "plush-doll",
    "preset": "plush"
  }'

# 3. 订阅 SSE 实时进度
curl -N "http://localhost:8080/api/v1/jobs/<jobId>/events" \
  -H "X-API-Key: sk_live_acme_replace_me"

# 4. 下载产物（model.glb / preview.png / blueprint.svg / rig.json / source.sculta / video.mp4 / cover-16x9.png）
curl -o model.glb "http://localhost:8080/api/v1/jobs/<jobId>/artifacts/model.glb" \
  -H "X-API-Key: sk_live_acme_replace_me"

# 5. 异步渲染该任务的 1080p 视频与 16:9 / 9:16 封面
curl -X POST "http://localhost:8080/api/v1/jobs/<jobId>/render-video" \
  -H "X-API-Key: sk_live_acme_replace_me"

# 6. 在线检索 CC0 / CC-BY 公开参考模型（自动过滤禁商用 NC / 禁修改 ND / 传染性 SA）
curl "http://localhost:8080/api/v1/references/search?q=狐狸&limit=6" \
  -H "X-API-Key: sk_live_acme_replace_me"

# 7. 基于 CC 公开模型发起二创任务（支持 rebuild 视觉参考重建 / kitbash GLB 几何直引加配件）
curl -X POST http://localhost:8080/api/v1/jobs/generate \
  -H "Content-Type: application/json" \
  -H "X-API-Key: sk_live_acme_replace_me" \
  -d '{
    "name": "fox-explorer-remix",
    "prompt": "参考公开小狐狸模型，给它戴上探险家护目镜与红色围巾",
    "autoSearchReference": true,
    "remixMode": "rebuild",
    "preset": "plush"
  }'
```
