# Nuwa — Pi 3D Modeling & Knowledge Animation Agent Conventions

本项目是基于 **[Pi (`pi-coding-agent`)](https://pi.dev)** 构建的程序化 3D 建模、WebGL 自动绑骨与知识动画生产工作区。所有在此仓库中工作的 Agent 必须严格遵守以下总规约。

---

## 1. 核心工程原则（Visual Self-QA Loop）

1. **参数化建模 + 视觉看图纠偏**：所有 3D 模型、WebGL 渲染与视频画面交付前，必须经过「编译/出图 → `read` 读取截图 → 视觉核查 → 纠偏复验」的强制闭环。
2. **禁止跳过看图验收**：不得仅凭代码逻辑或 CLI 退出码 0 就宣称视觉任务完成。
3. **上下文卫生（`/tree`）**：高频看图会迅速消耗上下文。多轮造型试错完成后，利用 Pi 的 `/tree` 树状会话或压缩机制，仅在主干保留最终通过 QA 的脚本与结论。

---

## 2. 坐标系与关节契约（不可违背）

| 维度 | Sculta (`.sculta`) | Three.js / Remotion (`src/`) |
| :--- | :--- | :--- |
| **垂直轴** | `+Z` 向上 (Z-up) | `+Y` 向上 (Y-up) |
| **正面朝向** | `-Y` 为正面 | `+Z` 为正面（glTF 导出自动映射） |
| **单位与落脚点** | 米 (`m`)；模型脚底严格贴齐 `z = 0` | 米 (`m`)；模型脚底严格贴齐 `y = 0` |
| **坐标换算公式** | `(x, y, z)` | `(x, z, -y)`（见 `src/rig/autoRig.ts` 的 `scultaToThree()`） |
| **左右肢体符号** | 左臂 `-X` / 右臂 `+X` | 绕 Z 轴外展/抬臂时左右旋转符号**相反**，必须在正面截图验证动作方向 |

---

## 3. 开源协议合规边界（GPL-3.0 强制隔离）

- `wrong-nebula/sculta` (`sculta-3d`) 采用 **GPL-3.0** 协议。
- **强制规则**：`sculta-3d` **仅允许作为外部 CLI 资产编译工具**（通过 `npx -y sculta-3d` 或 `/sculta-qa` / `sculta_build_and_qa` 生成 `.glb` / `.png` / `.svg` 静态资产文件）。
- **严禁**在 `src/` 前端或 Remotion 代码中 `import` 或静态打包 `sculta-3d` 源码或 WASM 运行时。

---

## 4. 三大生产管线与对应 Skills

开始任务前，先按任务类型加载对应 Skill（位于 `.pi/skills/`）：

1. **管线 A · 3D 建模与蓝图**：`.pi/skills/sculta-3d-modeling/SKILL.md`
   - 产物：`sculta/<name>.sculta` → `public/<name>.glb` + `sculta/preview.png` + `sculta/blueprint.svg`
   - 门禁：所有部件严格水密 `WT=ok NM=0 B=0` + 四视图 `read` 人工/视觉确认无穿模。
2. **管线 B · Three.js 材质、15 关节自动绑骨与浏览器实测**：`.pi/skills/threejs-rig-qa/SKILL.md`
   - 产物：`src/rig/autoRig.ts`、`src/materials/presets.ts`、`src/camera/theatreRig.ts`、`src/main.ts`
   - 门禁：通过 `manage_preview_server` 启动本地服务（禁止直接用 `bash` 跑 `npm run dev` 阻塞），使用 `pi-playwright` 或 `npm run qa:browser` 抓取正面默认视角、核心动作（Wave/Jump/Bow）与骨骼透视截图，并确认 Console/PageError 为 **0**。
3. **管线 C · Remotion 知识动画与音画校验**：`.pi/skills/remotion-video-qa/SKILL.md`
   - 产物：`src/remotion/`、`public/audio/bgm-sfx.wav`、`out/*.mp4`、`out/cover-*.png`
   - 门禁：`npm run typecheck`（`tsc --noEmit`）零报错 → `npx remotion still` 逐幕抽帧看图检查无文字重叠与裁切 → `verify_video_audio`（`ffprobe` + `ffmpeg volumedetect`）校验分辨率、帧率、立体声与峰值无削波。

---

## 5. 默认视觉风格契约

- **画风基准**：高质感毛绒/潮玩手办质感（高 `sheen` 柔绒 + 低粗糙 `clearcoat` 高光眼眸），配合柔和三点影棚光与中性暖灰渐变背景。
- **默认配色板（Nuwa Studio Palette）**：
  - 主体暖象牙白 `#f3eadc` / 陶土暖橙 `#e07a5f` / 鼠尾草青 `#81b29a` / 午夜靛蓝 `#3d405b` / 暖琥珀金 `#f2cc8f`
  - 眼睛与高光黑 `#181a24`（`roughness: 0.08`, `clearcoat: 1.0`）
- **信息层级**：知识动画遵循「视觉主角优先、去文字化大字卡片、安全边距 ≥ 6%」，严禁大段密集说明文字覆盖 3D 主体。

---

## 6. 禁止事项

- 禁止直接用 `bash` 运行无退出的 `vite` / `npm run dev`；必须通过扩展工具 `manage_preview_server` 启停。
- 禁止在 `.sculta` 脚本中用 `//` 写注释（在 Sculta 0.4.7 中 `//` 是整除运算符，注释必须用 `#`）。
- 禁止在同一原型多次 `inst()` 时省略唯一 `name="..."`。
- 禁止修改 `public/` 中的二进制 `.glb` 源码替代更新 `.sculta` 源文件（`.sculta` 是几何唯一真源）。
