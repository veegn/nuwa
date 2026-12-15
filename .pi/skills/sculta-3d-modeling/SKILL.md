---
name: sculta-3d-modeling
description: 使用 Sculta-Pipe 构建严格水密（WT=ok NM=0 B=0）的 3D 模型、执行 1024px 四视图视觉自检，并输出可供 Three.js 自动绑骨的 A-Pose 分体 GLB 与工程蓝图 SVG。
---

# Sculta 3D 建模与视觉自检规范

> **合规划界**：`sculta-3d` 采用 GPL-3.0 协议，只允许作为外部 CLI 工具运行（编译输出 `.glb` / `.png` / `.svg`），绝不可导入或打包进前端 `src/`。

## 1. 建模前语法核查

1. 首次编写或升级版本后，先运行 `npx -y sculta-3d spec` 确认支持的操作符与参数名（可选查看子主题：`npx -y sculta-3d spec scene`、`npx -y sculta-3d spec curves`）。
2. **注释语法**：注释**只能使用 `#`**。切勿使用 `//`（在 Sculta 0.4.7 中 `//` 是整除运算符）。
3. **奇偶/周期逻辑**：可用 `cos(pi * i)` 处理对称与正负交替；临时辅助几何体用 `_` 前缀命名（如 `_cut = ...`），防止被 `--scene` 导出。
4. **实例唯一命名**：复用同一原型多次调用 `inst()` 时，**必须**显式传入唯一 `name="..."`（例如 `name="left_button"`、`name="right_button"`），防止后次调用覆盖前次实例。
5. **平滑着色与分段**：曲面角色件优先使用 `revolve`、`sphere`、`capsule/cyl`、`bezier + sweep`、`tube` 与 `| smooth(40)`，避免生硬棱角。

## 2. 坐标系与 15 关节可绑骨契约

所有可动角色模型必须遵守以下契约，以便 Three.js `buildAutoRig()` 无缝绑定：

1. **坐标系**：Z-up，单位米（默认 `m`），模型脚底最下端严格对齐 `z = 0`，**正面朝向 `-Y`**（导出 glTF 后在 Three.js 自动成为 Y-up、正面朝向 `+Z`）。
2. **标准 A-Pose 分体建模**：
   - 左右对称建模（左侧在 `-X`，右侧在 `+X`）。
   - 手臂自然斜向下外展约 25°~35°（或水平过渡到自然下垂），腿部微张开不互相接触。
   - **关节过渡球**：在肩、肘、腕、髋、膝、踝、颈的轴心位置预置重叠球体（与邻接肢体自然融合），避免骨骼弯曲时出现裂缝。
3. **命名分组规范（glTF 节点层级）**：
   使用 `| group("char/<part>")` 将部件分配到标准节点名（供 `src/rig/autoRig.ts` 自动按名装配）：
   - `char/hips`（骨盆/下腹）
   - `char/torso`（躯干/上衣）
   - `char/neck`（颈部过渡）
   - `char/head`（头部、面部、五官、耳朵、帽子/发饰）
   - `char/left_upper_arm`, `char/left_forearm`, `char/left_hand`
   - `char/right_upper_arm`, `char/right_forearm`, `char/right_hand`
   - `char/left_thigh`, `char/left_shin`, `char/left_foot`
   - `char/right_thigh`, `char/right_shin`, `char/right_foot`
4. **头部关节契约注释**：在 `.sculta` 文件顶部以 `# @joint <name> <x> <y> <z>` 记录所有 15 个关节的世界坐标（Sculta Z-up 坐标），例如：
   ```text
   # @joint hips 0.000 0.000 0.440
   # @joint spine 0.000 0.000 0.560
   # @joint chest 0.000 0.000 0.720
   # @joint neck 0.000 0.000 0.870
   # @joint head 0.000 0.000 0.940
   # @joint left_shoulder -0.175 0.000 0.805
   ...
   ```
   `scripts/sculta-qa.mjs` 会自动解析这些 `# @joint` 注释并同步导出到 `public/model-rig.json`，让 Three.js 与 Remotion 直接消费精确关节坐标！

## 3. 强制四视图自检门禁（不可跳过）

每次新建或修改 `.sculta` 后，必须调用自定义工具 `sculta_build_and_qa`（或运行 `npm run sculta:qa -- sculta/<name>.sculta` / Pi 命令 `/sculta-qa`）：

```bash
npx -y sculta-3d eval --scene --strict \
  --out public/model-sculta.glb \
  --render sculta/preview.png --size 1024 \
  --draw sculta/blueprint.svg \
  sculta/<name>.sculta
```

随后**必须**使用 `read` 工具打开 `sculta/preview.png`，逐项视觉验收：
1. **水密性**：命令行输出所有导出部件必须满足 `WT=ok NM=0 B=0`（无非流形边、无开放边界）。
2. **四视角完整性**：正面（Front）、右侧（Right）、顶视（Top）、等轴（ISO）四个子图均无穿模、悬空、倾角反向（如帽檐滑落遮眼、脚掌朝后）。
3. **左右对称性**：双耳、双臂、双腿、鞋袜、饰品左右对称完整，无 `inst()` 漏名导致的单侧消失。
4. **落地检查**：正面与右侧视图中，双脚底部平贴地面基准线 `z = 0`，既不悬空也不陷入地底。

全部通过后，方可进入管线 B（Three.js 渲染与自动绑骨）。
