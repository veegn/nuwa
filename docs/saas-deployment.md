# Nuwa Pi 3D Agent — Web SaaS 部署与第三方接入指南

本文档说明如何将本仓库从「本地 CLI / Vite 开发模式」部署为面向第三方客户与外部系统的 **多租户 Web SaaS 服务**。

---

## 1. SaaS 总体架构

```mermaid
flowchart LR
    Client["第三方业务系统 / Web 浏览器"] -->|HTTPS + X-API-Key| Proxy["Nginx / Cloud LB<br/>(SSE 无缓冲透传)"]
    Proxy --> Server["Nuwa SaaS Web Server<br/>(Node.js :8080)"]

    subgraph Runtime["Single Container / Pod Runtime"]
        Server --> Static["Vite Web 3D Studio<br/>(dist/ 静态前端)"]
        Server --> Auth["多租户 API Key 鉴权<br/>+ 滑动窗口限流"]
        Auth --> Queue["并发受控任务队列<br/>(MAX_CONCURRENT_JOBS)"]
        Queue --> Pi["Headless Pi Agent SDK<br/>(无 bash 沙箱，仅 read/write/edit/sculta)"]
        Queue --> Sculta["外部独立 CLI: sculta-3d<br/>(GPL-3.0 进程隔离)"]
        Queue --> Remotion["Remotion + Chromium + FFmpeg<br/>(按任务动态 props 渲染 MP4/封面)"]
    end

    Queue --> Storage["租户隔离存储<br/>data/tenants/<tenantId>/jobs/<jobId>/"]
    Queue -.->|可选回调 + SSRF 校验| Webhook["第三方 Webhook"]
```

### 核心 SaaS 工程改造亮点
1. **安全沙箱化的 Headless Pi 执行（`server/services/piAgentRunner.ts`）**
   - 第三方用户输入通过 `@mariozechner/pi-coding-agent` 的 `createAgentSession()` 在独立任务目录运行。
   - **严格禁用原始 `bash` 工具**，工具白名单仅开放 `read` / `write` / `edit` 与任务目录锁定的 `sculta_build_and_qa`，杜绝 Prompt Injection 引发的远程命令执行风险。
2. **多租户隔离与限流（`server/auth.ts`、`server/services/jobManager.ts`）**
   - 通过环境变量 `SAAS_API_KEYS="tenantA:sk_a,tenantB:sk_b"` 将不同 API Key 映射到独立 `tenantId`。
   - 资产目录严格按 `data/tenants/<tenantId>/jobs/<jobId>/` 物理隔离，跨租户访问直接返回 `404`。
   - 支持每租户每分钟请求限流（`RATE_LIMIT_RPM`）及 Webhook SSRF 校验（禁止回调内网/回环地址）。
3. **GPL-3.0 合规边界保持**
   - `sculta-3d` 在 Docker 镜像中作为独立全局 CLI 安装（`npm i -g sculta-3d`），仅通过子进程 CLI 调用输出 `.glb` / `.png` / `.svg` 静态资产，与闭源 SaaS 前后端代码零耦合。
4. **前端 SaaS 工作台与动态资产热加载**
   - Web 端集成可折叠「新建 3D 任务 / API」抽屉，支持自然语言生成、Sculta 代码直编、SSE 实时进度、一键热切换 Three.js 场景、导出 GLB/SVG/PNG 与异步触发 1080p 视频渲染。

---

## 2. 第三方 REST & SSE API 参考

当服务端配置了 `SAAS_API_KEYS` 时，所有 `/api/v1/jobs/*` 请求需携带 `X-API-Key: <key>` 或 `Authorization: Bearer <key>`（SSE `EventSource` 支持 `?apiKey=<key>`）。

### 2.1 健康检查与能力探测
```bash
curl http://localhost:8080/api/health
curl http://localhost:8080/api/v1/meta
```

### 2.2 提交 3D 生成任务（三种模式）

**模式 A：自然语言 AI 生成（需配置 `ANTHROPIC_API_KEY` / `GEMINI_API_KEY` / `OPENAI_API_KEY`）**
```bash
curl -X POST http://localhost:8080/api/v1/jobs/generate \
  -H "Content-Type: application/json" \
  -H "X-API-Key: sk_live_acme_replace_me" \
  -d '{
    "name": "cyber-fox-mascot",
    "prompt": "生成一个戴护目镜的 Q 版毛绒小狐狸，标准 A-Pose，15 关节可绑骨",
    "preset": "plush",
    "webhookUrl": "https://api.partner.com/webhooks/nuwa"
  }'
```

**模式 B：Sculta-Pipe 脚本直编（无需 LLM Key，~200ms 级出图）**
```bash
curl -X POST http://localhost:8080/api/v1/jobs/generate \
  -H "Content-Type: application/json" \
  -H "X-API-Key: sk_live_acme_replace_me" \
  -d '{
    "name": "custom-flange",
    "scultaSource": "units(\"m\")\npart = box(0.3, 0.3, 0.1) | bevel(\"vertical\", 0.04, segs=3) | align_z0(0.0)",
    "preset": "blueprint"
  }'
```

**模式 C：基于内置模板快速构建**
```bash
curl -X POST http://localhost:8080/api/v1/jobs/generate \
  -H "Content-Type: application/json" \
  -H "X-API-Key: sk_live_acme_replace_me" \
  -d '{
    "name": "demo-bear",
    "templateId": "plush-doll",
    "preset": "plush"
  }'
```

### 2.3 监听 SSE 实时进度与拉取产物
```bash
# 实时 SSE 进度流
curl -N "http://localhost:8080/api/v1/jobs/<jobId>/events" \
  -H "X-API-Key: sk_live_acme_replace_me"

# 查询任务状态与产物链接
curl "http://localhost:8080/api/v1/jobs/<jobId>" \
  -H "X-API-Key: sk_live_acme_replace_me"

# 下载产物（支持 model.glb / preview.png / blueprint.svg / rig.json / source.sculta / video.mp4 / cover-16x9.png）
curl -o model.glb "http://localhost:8080/api/v1/jobs/<jobId>/artifacts/model.glb" \
  -H "X-API-Key: sk_live_acme_replace_me"

# 异步触发该任务的 1080p Remotion 知识视频 + 16:9/9:16 封面渲染
curl -X POST "http://localhost:8080/api/v1/jobs/<jobId>/render-video" \
  -H "X-API-Key: sk_live_acme_replace_me"
```

---

## 3. 部署方式

### 方式一：本地 / 单机生产模式（Node.js）
```bash
cp .env.example .env
# 编辑 .env 配置 SAAS_API_KEYS 与大模型 API Key
npm ci
npm run build
npm run audio:synth
npm run start
```
默认监听 `http://0.0.0.0:8080`，同时提供 Web Studio 界面与 `/api/v1/*` API。

### 方式二：Docker Compose（推荐中小规模独立部署）
```bash
cp .env.example .env
# 基础部署（直接暴露 8080）
docker compose up -d --build

# 含生产 Nginx 反向代理（自动处理 SSE 无缓冲与静态缓存，暴露 80）
docker compose --profile proxy up -d --build
```
> **注意**：`docker-compose.yml` 已配置 `shm_size: "1gb"`，确保 Chromium/Remotion WebGL 渲染不因 `/dev/shm` 默认 64MB 而崩溃。

### 方式三：Kubernetes / 云原生集群部署
参考 [deploy/k8s-deployment.yaml](../deploy/k8s-deployment.yaml)：
1. 构建并推送镜像：`docker build -t ghcr.io/your-org/nuwa-pi-3d-saas:latest .`
2. 修改 Secret 中的 `SAAS_API_KEYS` 与大模型 Key，执行 `kubectl apply -f deploy/k8s-deployment.yaml`。
3. 集群已预置 `/api/health` 的 `readinessProbe` / `livenessProbe`、1Gi `emptyDir` `/dev/shm` 与 HPA 自动扩缩容。

---

## 4. 水平扩展与生产演进建议

当前版本使用本地持久化卷（`DATA_DIR`）+ 进程内任务队列，可零依赖单容器跑通完整 SaaS 服务。当多副本（`replicas > 1`）高并发部署时，建议按以下顺序平滑升级：
1. **共享对象存储**：将 `data/tenants/...` 产物上传至 S3 / Cloudflare R2 / OSS，并返回带 TTL 的预签名 URL（Presigned URL）给前端与第三方。
2. **分布式队列与状态**：将 `SaasJobManager` 内存队列替换为 Redis + BullMQ，拆分 **API 网关 Pod（轻 CPU）** 与 **3D/Remotion 渲染 Worker Pod（高 CPU / 可选 GPU）**。
3. **计费与配额**：基于 `tenantId` 接入使用量计量（按建模次数、LLM Token 消耗与 1080p 视频渲染时长计费）。
