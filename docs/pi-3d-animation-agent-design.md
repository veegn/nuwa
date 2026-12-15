# 基于 Pi (`pi-coding-agent`) 的 3D 建模与知识动画 Agent 技术方案

> **文档定位**：将“程序化 3D 建模（Sculta）+ 实时渲染与自动绑骨（Three.js / Theatre.js）+ 知识动画合成（Remotion）+ 视觉看图自检闭环”沉淀为一套基于 **[Pi (`pi-coding-agent`)](https://pi.dev)** 的可落地、可扩展、低耦合的工程化 Agent 方案。

---

## 1. 方案目标与核心设计哲学

本方案旨在使用 Pi 的极简内核（`read` / `write` / `edit` / `bash`）配合模块化 **Skills** 与 **TypeScript Extensions**，构建一个能够自主完成以下闭环任务的视觉创作 Agent：

1. **高精水密 3D 资产生成**：用声明式管道快速建模，导出 `.glb`、`.stl`、四视图预览与工程蓝图 `.svg`。
2. **WebGL 材质升级与自动绑骨**：将静态 `.glb` 接入 Three.js，升级 PBR / 绒面着色器，按约定关节坐标自动装配层级骨骼并驱动交互动画。
3. **2D/3D 知识动画视频生产**：基于 Remotion 合成 1080p 动画、混音配乐与卡点音效，输出配套多比例封面。
4. **强制视觉自检闭环（Visual Self-QA Loop）**：所有视觉产物在交付前必须经过“出图 → 多模态读图 → 纠偏重出”的自动化验证，杜绝穿模、朝向错误、文字重叠与运行时报错。

> **核心工程原则**：大模型无法直接“用鼠标捏 3D 模型”，但极擅长写参数化代码并通过视觉看图纠偏。整个系统的上限取决于两点：**参数化表达的简洁度** + **视觉反馈闭环的速度**。

---

## 2. 总体系统架构

```mermaid
flowchart TD
    User["用户需求 (3D 角色 / 道具 / 知识视频)"] --> PiCore["Pi Core Harness (pi-coding-agent)"]

    subgraph Orchestration["Pi 编排与定制层 (.pi/)"]
        Skills["Agent Skills (.pi/skills/)<br/>建模规范 / 画风契约 / 质检 SOP"]
        Ext["TS Extensions (.pi/extensions/)<br/>/sculta-qa 命令 / DevServer 托管"]
        Tree["Tree Session (/tree)<br/>多风格创意分叉与无损回退"]
        LLM["多模态主力模型<br/>(代码 + 视觉读图能力)"]
    end

    PiCore <--> Orchestration

    subgraph Engines["三大视觉生产引擎 (CLI / Code 驱动)"]
        Sculta["Sculta 0.4.6 (Rust/WASM)<br/>声明式水密建模 · 90ms 四视图 · SVG 蓝图"]
        Three["Three.js + Theatre.js<br/>绒面 PBR 材质 · 15 关节自动绑骨 · 3D 运镜"]
        Remotion["Remotion + Node DSP + FFmpeg<br/>2D/3D 视频合成 · 音频混音 · 响度校验"]
    end

    PiCore -- "bash / write / edit" --> Engines

    subgraph QA["自动化视觉质检闭环 (Visual Self-QA)"]
        QuadPNG["Sculta 零 GPU 四视图<br/>(正 / 右 / 顶 / ISO · ~90ms)"]
        Playwright["pi-playwright 无头浏览器<br/>WebGL 截图 / 交互点击 / Console 零报错"]
        StillQA["Remotion 关键帧抽帧<br/>逐幕布局与文字防重叠检查"]
    end

    Sculta --> QuadPNG
    Three --> Playwright
    Remotion --> StillQA
    QA -- "read PNG / 视觉纠偏" --> LLM
```

---

## 3. 核心生产管线设计

### 3.1 管线 A：Sculta 声明式 3D 建模与毫秒级自检

- **适用场景**：风格化 Q 版角色分体件、硬表面道具、机械/建筑模型、3D 打印件、矢量工程蓝图 SVG。
- **执行流程**：
  1. **坐标系与关节契约先行**：统一采用 Z-up（米为单位），脚底贴齐 `z = 0`，正面朝向 `-Y`（导出 glTF 自动映射为 Three.js 的 Y-up、正面朝 `+Z`）；提前在脚本头部注释写明肩/肘/髋/膝/颈的精确轴心坐标。
  2. **分体 A-Pose 建模**：利用 `revolve`、`bezier + sweep`、`tube`、`bevel`、`extrude2d` 与 `inst` 实例化去重构建部件，并通过 `group("char/left_upper_arm")` 等输出层级 glTF 节点。
  3. **90ms 四视图自检**：执行单条 CLI 同时完成水密检测、四视图渲染、蓝图导出与 `.glb` 编译：
     ```bash
     npx -y sculta-3d eval --scene \
       --out public/model-sculta.glb \
       --render sculta/preview.png --size 1024 \
       --draw sculta/blueprint.svg \
       sculta/model.sculta
     ```
  4. **视觉纠偏**：Agent 使用 `read` 读取 `sculta/preview.png`，检查正/右/顶/等轴四视角是否存在穿模、倾角反向、实例覆盖等问题，修正后复验直至 `WT=ok` 且视觉无瑕疵。

### 3.2 管线 B：Three.js 材质赋能、自动绑骨与浏览器实测

因为 Sculta 仅生成静态几何与基础 PBR，该管线在 Three.js 侧补齐高阶质感与骨骼动画：

```mermaid
sequenceDiagram
    participant Sculta as Sculta (.glb)
    participant Loader as Three.js GLTFLoader
    participant Rig as Auto-Rig 引擎
    participant Browser as pi-playwright

    Sculta->>Loader: 导出分体 A-Pose GLB (含命名分组)
    Loader->>Loader: 遍历材质升级为 MeshPhysicalMaterial (sheen + bumpMap)
    Loader->>Rig: 按约定关节坐标构建 15 个 Group 关节层级
    Rig->>Rig: joint.attach(scultaPart) 保留世界位姿并重设旋转轴心
    Rig->>Browser: 启动 Vite 本地预览
    Browser->>Browser: 点击动作按钮 / 开启骨骼透视 / 抓取 Console 报错
    Browser-->>Rig: 返回实拍截图，触发 Agent 视觉验收
```

- **材质升级策略**：程序化生成 `CanvasTexture` 微纤维凹凸贴图 + `MeshPhysicalMaterial({ sheen: 1.0, roughness: 0.92 })` 还原毛绒质感；眼睛等高光部位保留低粗糙度 `clearcoat: 1.0` 形成质感反差。
- **自动绑骨关键技巧**：在每个关节轴心处预置过渡圆球，使用 `joint.attach(part)` 而非 `add()`，避免手工换算偏移矩阵，并支持挂载 `depthTest: false` 的骨骼透视点线辅助检查。
- **进阶扩展**：如需电影级运镜，可接入 **Theatre.js**，开发期用 `@theatre/studio` 调好 `Camera + LookAtTarget` 导出 `state.json`，生产/渲染期用 `sheet.sequence.position = frame / fps` 确定性步进驱动。

### 3.3 管线 C：Remotion 知识动画合成与音画校验

- **架构分工**：2D 线稿/图表层 + `@remotion/three` 3D 层 + Node.js DSP 原创合成 BGM/SFX 音轨。
- **强制质检门禁**：
  1. `tsc --noEmit` 类型零报错；
  2. 每幕抽取高潮定帧（`npx remotion still`）并用视觉模型逐张检查文字重叠、徽章溢出与裁切；
  3. 导出 MP4 后自动执行 `ffprobe` 与 `ffmpeg -af volumedetect` 校验分辨率、帧率、立体声音轨及响度峰值（确保无削波）。

---

## 4. Pi 环境配置与插件选型

### 4.1 推荐基础依赖与扩展

| 组件 | 安装方式 | 职责 |
| :--- | :--- | :--- |
| **Pi 核心** | `npm i -g @mariozechner/pi-coding-agent` | 极简 Agent 循环、树状会话、工具调用 |
| **浏览器自动化** | `pi install npm:pi-playwright` + `npx playwright install chromium` | 实时打开本地 WebGL 展示页、触发交互并截屏 |
| **视觉桥接（可选）** | `pi install npm:pi-vision` | 仅在主力模型为纯文本模型时启用；主力为多模态模型时无需安装 |
| **MCP 适配（可选）** | `pi install npm:pi-mcp-adapter` | 如需连接 `sculta-mcp` 或其他外部 MCP 服务时启用 |
| **3D 建模内核** | `npx -y sculta-3d`（或项目 devDependency） | 零 GPU 快速水密建模与蓝图生成 |

### 4.2 项目级 `.pi/settings.json` 示例

```json
{
  "packages": [
    "pi-playwright"
  ],
  "defaultModel": "claude-sonnet-4-5",
  "skills": [
    ".pi/skills"
  ],
  "extensions": [
    ".pi/extensions"
  ]
}
```

> **模型选型建议**：3D 与动画 Agent 强依赖**空间几何推理 + 精细视觉看图纠偏**，主力模型务必选择原生支持图像输入的一线多模态模型（如 Gemini Pro / Claude Sonnet / GPT 系列）；日常批量文本改动可通过 Pi 的 `/model` 快捷键按需切换轻量模型控成本。

---

## 5. 推荐目录结构与可复用模板

### 5.1 仓库目录规范

```text
visual-agent-workspace/
├── AGENTS.md                         # 项目级总规约（配色、坐标系、禁止事项）
├── .pi/
│   ├── settings.json                 # Pi 包与扩展配置
│   ├── skills/
│   │   ├── sculta-3d-modeling/
│   │   │   └── SKILL.md              # Sculta 建模、四视图自检与 A-Pose 规范
│   │   ├── threejs-rig-qa/
│   │   │   └── SKILL.md              # Three.js 自动绑骨 + Playwright 验收规范
│   │   └── remotion-video-qa/
│   │       └── SKILL.md              # Remotion 去文字化动画 + 关键帧质检规范
│   └── extensions/
│       └── visual-qa-tools.ts        # 自定义工具与斜杠命令（/sculta-qa、服务托管）
├── sculta/                           # .sculta 源码、四视图 preview.png、blueprint.svg
├── public/                           # 导出的 .glb、音频 WAV、静态资源
├── src/                              # Three.js / Theatre.js / Remotion 源码
└── out/                              # 最终视频 MP4、封面 PNG、QA 抽帧
```

### 5.2 核心 Skill 模板（`.pi/skills/sculta-3d-modeling/SKILL.md`）

```markdown
---
name: sculta-3d-modeling
description: 使用 Sculta-Pipe 构建水密 3D 模型、执行四视图视觉自检，并输出可供 Three.js 自动绑骨的 A-Pose GLB 与蓝图 SVG。
---

# Sculta 3D 建模与自检规范

## 1. 语法与建模前检查
- 首次编写前必须运行 `npx -y sculta-3d spec` 确认当前版本支持的操作符。
- 注释仅使用 `#`（禁止 `//`）；禁止使用 `%` 取模（奇偶交替用 `cos(pi * i)`）。
- 复用同一原型多次调用 `inst()` 时，**必须**显式传入唯一 `name="..."`，防止实例覆盖。

## 2. 坐标系与可绑骨规范
- Z-up，单位米，模型底部严格对齐 `z = 0`，正面朝向 `-Y`。
- 角色模型必须采用对称 **A-Pose**，按关节拆分为独立 `group("char/<part>")`，并在肩/肘/髋/膝轴心预置圆球防止弯曲裂开。
- 在文件顶部注释记录所有关节坐标，供 Three.js `buildAutoRig()` 对齐使用。

## 3. 强制四视图自检门禁（不可跳过）
每次修改 `.sculta` 后必须执行：
`npx -y sculta-3d eval --scene --out public/<name>.glb --render sculta/preview.png --size 1024 --draw sculta/blueprint.svg sculta/<name>.sculta`

随后必须使用 `read` 工具打开 `sculta/preview.png`，逐项核对：
1. 正/右/顶/ISO 四视图均无穿模、部件错位或旋转反向；
2. 对称部件（双耳、双袖口、双靴口）左右完整；
3. 命令行输出所有部件 `WT=ok NM=0 B=0`（严格水密）。
全部通过后方可进入 Three.js 渲染与绑骨阶段。
```

### 5.3 自定义 Extension 示例（`.pi/extensions/visual-qa-tools.ts`）

用于解决 Pi 终端下“一键跑 Sculta 自检”以及“安全启停 Vite 开发服务器而不阻塞 `bash` 工具”的问题：

```ts
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { spawn, type ChildProcess } from "node:child_process";

let devServer: ChildProcess | null = null;

export default function visualQaExtension(pi: ExtensionAPI) {
  // 1. 注册 /sculta-qa 快捷命令：编译 GLB + 渲染四视图 + 导出蓝图
  pi.registerCommand("sculta-qa", {
    description: "Compile a .sculta file into GLB, 1024px quad PNG, and SVG blueprint",
    handler: async (args, ctx) => {
      const target = args.trim() || "sculta/plush-doll.sculta";
      ctx.ui.notify(`Compiling ${target} with sculta-3d...`, "info");
      const res = await pi.exec("npx", [
        "-y", "sculta-3d", "eval", "--scene",
        "--out", "public/model-sculta.glb",
        "--render", "sculta/preview.png", "--size", "1024",
        "--draw", "sculta/blueprint.svg",
        target,
      ]);
      if (res.code !== 0) {
        ctx.ui.notify(`Sculta error: ${res.stderr}`, "error");
        return;
      }
      ctx.ui.notify("Build OK! Inspect sculta/preview.png to verify geometry.", "success");
    },
  });

  // 2. 注册受托管的本地 Dev Server 工具，避免 bash 阻塞或产生僵尸进程
  pi.registerTool({
    name: "manage_preview_server",
    description: "Start or stop the local Vite preview server cleanly in background",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["start", "stop"] },
        cwd: { type: "string" },
        port: { type: "number" },
      },
      required: ["action"],
    },
    execute: async ({ action, cwd = ".", port = 5173 }) => {
      if (action === "stop") {
        devServer?.kill("SIGTERM");
        devServer = null;
        return "Preview server stopped.";
      }
      if (devServer) return `Preview server already running on http://localhost:${port}`;
      devServer = spawn("npx", ["vite", "--port", String(port), "--strictPort"], {
        cwd,
        stdio: "ignore",
        detached: false,
      });
      await new Promise((r) => setTimeout(r, 1200));
      return `Preview server started at http://localhost:${port}`;
    },
  });

  // 会话退出时自动清理子进程
  pi.on("session_shutdown", () => {
    devServer?.kill("SIGTERM");
    devServer = null;
  });
}
```

---

## 6. 关键工程风险与避坑设计

1. **坐标系与旋转正负号错位**
   - **风险**：Sculta 使用 Z-up，Three.js 使用 Y-up；左右臂位于 `-X` / `+X`，绕 Z 轴外展旋转符号相反，极易出现“帽子向前滑成眼罩”、“挥手插到脑后”。
   - **对策**：将坐标系换算规则与左右肢体旋转符号写入 `SKILL.md` 顶部检查项，并强制 Playwright 在默认正面视角下点击核心动作后截屏复核。
2. **多轮看图导致上下文迅速膨胀**
   - **风险**：高频读入多张 1024px / 1080p PNG 会快速消耗 Token 预算。
   - **对策**：利用 Pi 的 **`/tree` 树状会话** 或上下文压缩——当某一轮造型试错完成后，在主干分支仅保留最终通过质检的脚本与结论，丢弃中间废弃的纠偏截图分支。
3. **后台进程泄漏与 `bash` 超时**
   - **风险**：直接用 `bash` 执行 `npm run dev` 会阻塞工具返回。
   - **对策**：通过上文 5.3 节的 `manage_preview_server` Extension 统一托管子进程，并在 `session_shutdown` 钩子中释放端口。
4. **开源协议合规边界（GPL-3.0）**
   - **风险**：`wrong-nebula/sculta` 采用 **GPL-3.0** 协议。
   - **对策**：**严格作为独立外部 CLI 资产编译工具使用**（产出 `.glb` / `.svg` / `.png` 数据文件供 Three.js / Remotion 消费），**不要**将 `sculta` 的源码或 WASM 运行时静态打包进闭源商业前端应用中，即可保持清晰合规边界。

---

## 7. 分阶段落地路线图

- **Phase 1 · MVP 闭环（1 天）**：安装 `pi-coding-agent` + `pi-playwright`，落地 `sculta-3d-modeling` Skill，跑通“文字需求 → Sculta 四视图自检 → Three.js 展示与截图验收”最小闭环。
- **Phase 2 · 工程增强（2~3 天）**：编写 `visual-qa-tools.ts` Extension 托管 Vite 与 `/sculta-qa` 命令；沉淀通用的 `AutoRig` 模板与多套材质预设（绒面 / 黏土 / 赛博金属 / 蓝图线稿）。
- **Phase 3 · 影视化管线（1 周）**：将 **Theatre.js** 时间轴状态文件（`state.json`）与 **Remotion** 逐帧渲染打通（`sheet.sequence.position = frame / fps`），实现从“3D 资产建模 → 交互预演 → 1080p 成片视频”的全自动 Agent 工厂。
