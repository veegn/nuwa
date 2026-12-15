---
name: remotion-video-qa
description: 基于 Remotion + @remotion/three + Theatre.js 生产 1080p 2D/3D 知识动画视频、多比例封面及 Node.js DSP 原创音轨，并执行类型校验、逐幕关键帧看图与 ffprobe/volumedetect 音画质检。
---

# Remotion 知识动画合成与音画质检规范

## 1. 架构分工（2D + 3D + DSP 音频）

1. **3D 主角层（`@remotion/three` + `AutoRig` + `TheatreRig`）**：
   - 在 `<ThreeCanvas>` 中复用 `src/rig/autoRig.ts` 与 `src/materials/presets.ts`。
   - 帧驱动**必须 100% 确定性**（严禁依赖 `performance.now()` 或 `Date.now()`）：所有骨骼动画与 Theatre.js 运镜均由 `useCurrentFrame()` 与 `fps` 计算，通过 `sheet.sequence.position = frame / fps` 步进。
2. **2D 信息设计层（去文字化大视觉）**：
   - 每幕最多 1 个主标题 + 2~3 个简短数据徽章，保留 ≥ 6% 安全边距，严禁文字遮挡 3D 角色面部与核心动作。
   - 同步提供 `VideoCover16x9`（1920×1080）与 `VideoCover9x16`（1080×1920）多比例封面 Composition。
3. **原创合成音轨（Node.js DSP）**：
   - 通过 `npm run audio:synth`（`scripts/synth-audio.mjs`）生成 48kHz 16-bit 立体声 WAV (`public/audio/bgm-sfx.wav`)，包含和弦氛围铺底 + 分幕转场卡点 SFX，峰值归一化在 `-2.0 dBFS` 左右，彻底杜绝削波失真。

## 2. 强制质检门禁（按序执行，不可跳过）

### 门禁 1：TypeScript 零报错
```bash
npm run typecheck
```

### 门禁 2：逐幕关键帧抽帧 + 视觉看图
对每一幕的高潮帧执行 `npx remotion still` 导出 PNG 到 `out/qa/`：
```bash
npx remotion still src/remotion/index.ts KnowledgeVideo out/qa/act1-intro.png --frame=45
npx remotion still src/remotion/index.ts KnowledgeVideo out/qa/act2-rig.png --frame=150
npx remotion still src/remotion/index.ts KnowledgeVideo out/qa/act3-materials.png --frame=255
npx remotion still src/remotion/index.ts VideoCover16x9 out/cover-16x9.png --frame=0
npx remotion still src/remotion/index.ts VideoCover9x16 out/cover-9x16.png --frame=0
```
随后使用 `read` 逐张核查：
- 3D 角色渲染清晰、不黑屏、不截断；
- 标题与徽章无重叠、无换行溢出、不遮挡主角面部；
- 封面构图居中醒目、适配 16:9 与 9:16 比例。

### 门禁 3：成片渲染 + `ffprobe` / `ffmpeg volumedetect` 音画校验
渲染 MP4 后（`npm run remotion:render`），必须运行自定义工具 `verify_video_audio`（或 `npm run media:verify -- out/knowledge-video.mp4`），核对：
- 分辨率 `1920x1080`、帧率 `30 fps`、视频编码 `h264`；
- 存在立体声音轨（`channels == 2`, `sample_rate >= 44100`）；
- `max_volume <= -0.5 dB`（无削波）且 `mean_volume > -35 dB`（非静音）。
