---
name: sculta-3d-modeling
description: 使用 Sculta-Pipe 0.5.1 构建严格水密（WT=ok NM=0 B=0）、具备黏土雕刻/曲面浮雕质感、多部件分色、高质量造型的 3D 模型（支持人形可绑骨角色、神兽飞禽、有机生物与硬表面道具），并执行强制四视图视觉自检与纠偏闭环。
---

# Sculta 3D 建模与视觉自检规范

> **合规划界**：`sculta-3d` 采用 GPL-3.0 协议，仅作为外部 CLI 工具运行（编译输出 `.glb` / `.png` / `.svg`），绝不可导入或打包进前端 `src/`。

## 1. 语法铁律与防错要点（Sculta 0.5.1）

1. **先查再写**：如不确定操作符参数，先调用 `sculta_spec` 工具（支持 `main|curves|scene|deform|uv|remesh|patterns|stdlib|limits`），**严禁凭空猜测语法**。
2. **注释与临时变量**：
   - 注释**只能用 `#`**，严禁 `//`（`//` 是整除运算符）。
   - 临时辅助几何体用 `_` 前缀命名（如 `_wing_half = ...`），`--scene` 不会导出下划线变量。
3. **多部件分色导出（极关键）**：
   - `--scene` 会自动导出**所有非下划线顶层变量**，每个部件独立保留 `| mat("mat_name", color=(r,g,b), roughness=..., metallic=...)`。
   - **严禁**把整只角色/生物用 `union([...]) | color(...)` 合并成一个单色整体！必须按解剖/视觉层次拆分为多个命名部件（通常 6~25 个部件）并配置丰富的多层配色与质感反差（如暗色高光眼 `roughness=0.08` + 金属金饰 `metallic=0.6` + 渐变暖色羽毛/绒面）。
4. **对称部件与可动肢体的关键区别**：
   - **可动左右肢体（双臂、双翅、双耳、双腿、双脚）严禁使用 `mirror("x")` 合并！** 因为 `mirror("x")` 会把左右两侧合并成同一个网格，导致 Three.js 无法独立扇翅、挥手、竖耳或迈腿。正确写法是用参数化函数分别导出左右独立节点：`def make_wing(s=1) = ...`，然后 `left_wing = make_wing(-1) | mat(...)`、`right_wing = make_wing(1) | mat(...)`。
   - 仅静态纯装饰对称件才可使用 `_half | mirror("x")`（且原件必须加 `_` 前缀防重叠）。
5. **实例唯一命名**：同一原型多次 `inst()` 时**必须**显式传入唯一 `name="..."`。

## 2. 造形质量红线与高阶雕刻范式

**严禁退化为「散落球体串联 / 糖葫芦」**：绝不允许用一堆不相连或仅点接触的 `sphere()` 串成翅膀、尾羽或身体！必须善用 Sculta-Pipe 的曲线与曲面原语：

- **黏土融合与软挖槽（0.5.1 雕刻核心）**：使用 `smooth_add(other, r=0.02, voxel_size=0.010)`（简写 `sadd`）与 `smooth_cut(other, r=0.018, voxel_size=0.010)`（简写 `scut`）自然融合眉弓、脸颊、肌肉与眼窝凹槽，天然水密 `WT=ok`；`voxel_size` 保持 `>= 0.008` 控制面数。
- **曲面共形浮雕 / 阴刻（0.5.1 新算子）**：用 `detail | map_surface(target, mode="project"|"wrap"|"radial", dir="front", offset=-0.004)` 把徽章、铠甲饰边、衣领或 `text3d` 共形贴合到弧面，再 `smooth_add`（阳刻）或 `cut`（阴刻）。
- **流线型躯干 / 胸腹 / 器皿**：`revolve([(0, z0), (r1, z1), ..., (0, zn)], segs=36) | scale(sx, sy, sz) | smooth(45)`、或 `ellipsoid(rx, ry, rz)`、`capsule(r, h)`、`hull([...])`、或双向正交 `fillet2d([(x,y,r),...]) | extrude2d(..., plane="xz"|"yz")` 求 `intersect()`。
- **弯曲脖颈 / 飘逸尾羽 / 弧形主翼骨 / 龙身 / 触角**：
  - `bezier(...)` / `nurbs(..., segs=24)` 生成 3D 样条路径；
  - 配合 `sweep(profile2d_8pts, path3d, scales=[0.4, 1.15, 0.85, 0.12], twist=20, cap="round_tip")` 扫掠出**变截面、带扭转与圆润收尖的羽片/翼面/尾翎/发束**，或 `tube(path3d, r=...)` 扫掠圆管。
- **程序化泥塑/石雕肌理与凹槽着色**：在干净的高细分几何体（如 `icosphere(r, subdiv=3)`）或 `smooth_add` 之前使用 `deform("noise", amount=0.004..0.012, scale=8..16, octaves=3, seed=...)`；配合 `vcolor(low=..., high=..., axis="z", ao=0.28) | mat("name", color=(1,1,1), roughness=0.72)` 烘焙雕刻凹槽 AO。
- **鸟喙 / 利爪 / 犄角 / 尖刺**：`cone(r0, r1, h, segs=20)` 配合 `rot(rx, ry, rz)` 精准朝向 `-Y`（正面）。
- **连接处严丝合缝**：相邻部件（头-颈-胸-腹、翼根-胸侧、尾羽根-尾椎、腿-躯干-爪/底座）必须在几何上**深度重叠嵌入 15%~30%**，彻底杜绝任何悬空缝隙！

## 3. 坐标系、落地与可绑骨契约

1. **坐标系**：Z-up，单位米（`units("m")`），**正面朝向 `-Y`**（导出 glTF 到 Three.js 后自动成为 Y-up、正面朝 `+Z`）。
2. **强制落地 `z = 0`**：模型最低点（双脚、爪、底座或栖木）**必须严格贴齐 `z = 0`**（允许误差 `±0.01m`），严禁整体悬空！如是展翅飞禽/神兽，可让双爪稳立于 `z = 0` 或设计雅致的云纹/岩石底座贴齐 `z = 0` 并与双爪紧密衔接。
3. **通用动作绑骨契约（人形、动物、飞禽均必须配置）**：
   - 支持 18 个标准关节名：`hips`、`chest`、`head`、`left_ear`、`right_ear`、`left_shoulder`、`left_elbow`、`left_wrist`、`right_shoulder`、`right_elbow`、`right_wrist`、`left_hip`、`left_knee`、`left_ankle`、`right_hip`、`right_knee`、`right_ankle`、`tail`。
   - **所有角色与生物模型（包括人形、小兔子、凤凰、飞龙等）都必须在文件顶部写明实际用到的 `# @joint <name> <x> <y> <z>`（Sculta Z-up 轴心坐标）和每个导出部件的 `# @bind <part_name> <joint_name>`**：
     - 头部及其所有五官/装饰（`head`、`neck`、`beak`、`eyes`、`crown`、`crest`、`snout`、`nose`、`hat`）**必须全部 `# @bind` 到 `head`**（或同在 `group("char/head")`），严禁遗漏导致动作时五官与头分离！
     - 左右耳朵（如小兔子竖耳）分别导出 `left_ear` / `right_ear` 并 `# @bind` 到 `left_ear` / `right_ear`，关节轴心放在耳根处。
     - 左右翅膀或手臂分别导出 `left_wing` / `right_wing`（或 `left_upper_arm` / `right_upper_arm`）并 `# @bind` 到 `left_shoulder` / `right_shoulder`，关节轴心放在翼根/肩部贴近躯干处。
     - 尾羽/尾巴导出后 `# @bind` 到 `tail`，关节轴心放在尾根贴近躯干处。
     - 人形角色保持标准对称 A-Pose，肩/肘/髋/膝预置过渡球。

## 4. 强制四视图自检与纠偏闭环（不可跳过、不可带病交卷）

每次编写或修改 `source.sculta` 后，必须执行以下闭环：
1. 调用 `sculta_build_and_qa` 编译并检查返回结果：
   - 必须满足 `WT=ok NM=0 B=0`；
   - 仔细核查 `qualityWarnings`（部件数量、多色材质数、落地 `minZ`、是否误用纯球体堆叠）。
2. **必须**使用 `read` 工具打开 `preview.png`，逐项审视 **正面(F) / 右侧(R) / 顶视(T) / 等轴(ISO)** 四视图：
   - 整体剪影是否一眼认得出目标主题（如凤凰需有清晰尖喙、优雅弯颈、层叠展翅、飘逸多股长尾羽、立爪/底座）？
   - 是否存在部件悬空、明显间隙、穿模、朝向反了（正面非 `-Y`）、颜色单调或球体串珠感？
   - 底部是否平稳落在 `z = 0`？
3. **发现任何视觉瑕疵时，严禁直接结束并口头承认“尚未达标”！** 必须立即修改 `source.sculta` → 重新调用 `sculta_build_and_qa` → 再次 `read("preview.png")` 复验，直到四视图真正美观、连贯、分色清晰。
4. 最终回复必须以明确验收行结尾：`QA_VERDICT: PASS`（仅当四视图与水密全部达标时输出）。
