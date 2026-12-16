# Nuwa — 基于 Pi (`pi-coding-agent`) 的 3D 建模与知识动画 Agent

本项目基于 [docs/pi-3d-animation-agent-design.md](docs/pi-3d-animation-agent-design.md) 落地，使用 **[Pi (`pi-coding-agent`)](https://pi.dev)** 的极简内核配合模块化 **Skills** 与 **TypeScript Extensions**，打通 **Sculta 水密 3D 建模 → Three.js 15 关节自动绑骨与材质赋能 → Theatre.js 运镜 → Remotion 知识动画与音画自检** 的端到端 Visual Self-QA 闭环。

## 目录结构

```text
nuwa/
├── AGENTS.md                           # 项目级总规约（坐标系、画风、GPL-3.0 边界、QA 门禁）
├── .pi/
│   ├── settings.json                   # Pi 包、Skills 与 Extensions 自动发现配置
│   ├── skills/
│   │   ├── sculta-3d-modeling/SKILL.md # 管线 A：Sculta 建模、A-Pose 关节契约与四视图自检
│   │   ├── threejs-rig-qa/SKILL.md     # 管线 B：Three.js 材质升级、15 关节 AutoRig 与 Playwright 验收
│   │   └── remotion-video-qa/SKILL.md  # 管线 C：Remotion 2D/3D 视频合成、DSP 音轨与音画校验
│   └── extensions/
│       └── visual-qa-tools.ts          # /sculta-qa、/preview-server 与 3 个 LLM 自定义工具
├── sculta/
│   ├── plush-doll.sculta               # 15 关节 A-Pose 水密示例角色（Nuwa Studio Bear）
│   ├── preview.png                     # 1024px 四视图预览图（F/R/T/ISO）
│   └── blueprint.svg                   # 矢量工程蓝图 SVG
├── public/
│   ├── model-sculta.glb                # Sculta 编译导出的分体 GLB
│   ├── model-rig.json                  # 从 # @joint 注释自动提取的 15 关节坐标契约
│   ├── theatre-state.json              # Theatre.js 相机 + LookAt 运镜状态文件
│   └── audio/bgm-sfx.wav               # Node.js DSP 原创合成 48kHz 立体声配乐与转场音效
├── src/
│   ├── rig/autoRig.ts                  # 15 关节层级 AutoRig、joint.attach()、骨骼透视与动作库
│   ├── materials/presets.ts            # Plush / Clay / Cyber Metal / Blueprint 四套材质预设
│   ├── camera/theatreRig.ts            # Theatre.js 确定性帧步进相机驱动
│   ├── main.ts                         # Three.js 交互式 Studio 预览应用
│   └── remotion/                       # Remotion 1080p 知识动画与 16:9 / 9:16 封面合成
└── scripts/
    ├── sculta-qa.mjs                   # 外部 CLI 调用 sculta-3d 编译并验证 WT=ok NM=0 B=0
    ├── playwright-qa.mjs               # 无头浏览器 WebGL 交互实测 + Console 零报错验收
    ├── synth-audio.mjs                 # 纯 Node.js DSP 音频合成（-2.0 dBFS 归一化）
    └── verify-media.mjs                # ffprobe + ffmpeg volumedetect 音画校验
```

## 快速开始

### 1. 安装依赖与浏览器内核

```bash
npm install
npx playwright install chromium
```

### 2. 启动 Pi 3D Agent

```bash
# 使用项目内已安装的 pi-coding-agent（或全局 npm i -g @mariozechner/pi-coding-agent）
npx pi
```

进入 Pi 后可使用：
- `/sculta-qa sculta/plush-doll.sculta`：一键编译 `.glb` + 四视图 `sculta/preview.png` + 蓝图 `sculta/blueprint.svg` + `public/model-rig.json`
- `/preview-server start` / `/preview-server stop`：安全托管启停本地 Vite 预览服务
- 内置 LLM 工具：`sculta_build_and_qa`、`manage_preview_server`、`verify_video_audio`
- 使用 `/tree` 在多轮造型看图试错后清理中间截图分支，保持上下文精简

### 3. 三大管线独立验证命令

```bash
# 管线 A：Sculta 建模编译与严格水密自检
npm run sculta:qa

# 类型检查（涵盖 src/ 与 .pi/extensions/）
npm run typecheck

# 管线 B：Three.js 预览与 Playwright 自动化视觉验收（需先安装 chromium）
npm run dev
npm run qa:browser

# 管线 C：DSP 音频合成、Remotion 关键帧抽帧、封面导出与音画校验
npm run audio:synth
npm run media:verify -- public/audio/bgm-sfx.wav
npm run remotion:still
npm run remotion:cover
npm run remotion:render
npm run media:verify -- out/knowledge-video.mp4 --width 1920 --height 1080 --fps 30
```

## Web SaaS 生产部署（面向第三方服务）

本项目以 Web SaaS 形式对外提供服务（[server/index.ts](server/index.ts)），内置多租户 API Key 鉴权、限流、无 `bash` 沙箱化 Headless Pi 建模、自定义 LLM 端点/API Key/模型环境变量注入、SSE 实时进度推送与动态 Remotion 视频渲染。

- 详细 LLM 配置、REST/SSE API 文档与 **原生 Node.js / Docker** 两种部署指南见：[docs/saas-deployment.md](docs/saas-deployment.md)
- 快速启动生产服务：

```bash
cp .env.example .env
# 方式 1：原生 Node.js 运行（自动加载根目录 .env）
npm run build && npm run start
# 方式 2：Docker Compose 一键部署
docker compose up -d --build
# 验证多租户 SaaS API、LLM 端点配置与租户隔离：
npm run qa:saas
```

## 合规说明（GPL-3.0 隔离边界）

`sculta-3d`（`wrong-nebula/sculta`）采用 GPL-3.0 协议。本仓库严格仅通过外部 CLI（`npx -y sculta-3d`）将其作为离线资产编译器使用，输出 `.glb` / `.png` / `.svg` 静态数据文件供 Three.js 与 Remotion 消费，前端代码 `src/` 零引入 `sculta-3d` 源码或 WASM 运行时。
