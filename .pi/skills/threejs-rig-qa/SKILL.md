---
name: threejs-rig-qa
description: 将 Sculta 导出的分体 A-Pose GLB 接入 Three.js，升级 PBR 绒面/黏土/赛博金属/蓝图材质，按关节契约执行 15 关节 AutoRig 绑骨，接入 Theatre.js 运镜，并通过 Playwright 完成 WebGL 浏览器视觉与零报错验收。
---

# Three.js 材质赋能、自动绑骨与浏览器实测规范

## 1. 坐标转换与 15 关节 AutoRig 原则

1. **坐标系映射**：Sculta 导出 glTF 到 Three.js 时自动由 Z-up（正面 `-Y`）转换为 Y-up（正面 `+Z`）。
   - `public/model-rig.json` 中由 `# @joint` 解析出的坐标，在 `src/rig/autoRig.ts` 中统一通过 `scultaToThree(x, y, z) => (x, z, -y)` 映射。
2. **`joint.attach(part)` 核心技巧**：
   - 先按父子层级构建 15 个 `THREE.Group` 关节节点（`hips` → `spine` → `chest` → `neck` / `head` / 左右肩肘腕；`hips` → 左右髋膝踝）并更新矩阵 `root.updateMatrixWorld(true)`。
   - 绑定 Sculta 导出的命名部件（如 `char/left_upper_arm`）时，**必须使用 `joint.attach(part)` 而非 `joint.add(part)`**，以在保留世界位姿的同时把旋转轴心无缝切换到该关节中心。
3. **左右旋转符号校验（高危避坑点）**：
   - 左臂位于 `-X`、右臂位于 `+X`：
     - 抬臂/外展绕 Z 轴旋转时，左臂与右臂旋转符号**相反**（左臂抬起为负/右臂抬起为正，或依初始朝向在正面视图验证）。
     - 前摆绕 X 轴旋转时，向前抬为负 X 旋转（右手定则：+X 向右、+Y 向上、+Z 朝向镜头）。
   - 每次新增动作后，必须在正面视角触发该动作并截屏复核，杜绝「挥手插到脑后」「膝盖反折」。

## 2. 材质升级与预设体系（`src/materials/presets.ts`）

- **`plush`（默认绒面潮玩）**：程序化生成 `CanvasTexture` 微纤维凹凸贴图（bumpMap），将主体材质升级为 `MeshPhysicalMaterial({ sheen: 1.0, sheenRoughness: 0.65, roughness: 0.92, bumpScale: 0.004 })`；眼睛/瞳孔等高光件保留低粗糙度 `roughness: 0.08, clearcoat: 1.0`，形成强质感反差。
- **`clay`（手办软陶）**：柔和漫反射与微颗粒凹凸，`roughness: 0.78`，暖色影棚高光。
- **`cyber-metal`（赛博金属）**：高金属度拉丝材质（`metalness: 0.85, roughness: 0.24`）+ 眼部/徽章微发光（`emissive`）。
- **`blueprint`（工程蓝图）**：深蓝科技底色 + 高亮描边线框感，便于结构审视。

## 3. 骨骼透视与 Theatre.js 运镜

- `AutoRig` 内置 `setSkeletonVisible(true)`，使用 `depthTest: false` 的发光关节点与连线覆盖显示在角色前方，用于一眼排查关节偏移。
- 电影级运镜使用 `src/camera/theatreRig.ts` 加载 `public/theatre-state.json`（含 `CameraPos` 与 `LookAtTarget` 轨道），开发期交互预览与 Remotion 逐帧渲染共享同一套确定性时间轴 `setTimelineFrame(frame, fps)`。

## 4. 强制浏览器视觉与 Console 零报错门禁

1. **托管启停 Vite**：使用 Pi 扩展工具 `manage_preview_server`（`action: "start"`）启动本地预览服务，**严禁**在 `bash` 中直接运行 `npm run dev`。
2. **自动化实测与截屏**：使用 `pi-playwright` 打开 `http://localhost:5173`（或执行 `npm run qa:browser`），按顺序检查并保存截图到 `out/qa/`：
   - `01-front-plush.png`：默认正面视角 + `plush` 绒面材质。
   - `02-action-wave.png`：点击 `[data-testid="action-wave"]` 触发挥手动画，核对右手/左手方向无穿模、未插到脑后。
   - `03-skeleton-xray.png`：开启 `[data-testid="toggle-skeleton"]` 骨骼透视，核对 15 个关节准确落在肩/肘/髋/膝/颈轴心处。
   - `04-preset-cyber.png`：切换 `[data-testid="preset-cyber-metal"]` 检查材质升级正常。
3. **零报错校验**：确认 `console.error` 与 `pageerror` 计数均为 **0**。
4. **看图复核**：使用 `read` 工具逐张查看 `out/qa/*.png`，确认画面无黑屏、无穿模、光影自然。
5. 测试完成后调用 `manage_preview_server`（`action: "stop"`）释放端口。
