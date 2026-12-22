import React from "react";
import { AbsoluteFill, Audio, interpolate, spring, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import { Scene3DStage } from "./Scene3DStage";
import type { ActionName } from "../rig/autoRig";
import type { MaterialPresetId, PartMaterialOverridesMap } from "../materials/presets";

export interface ActSpec {
  id: number;
  tag: string;
  title: string;
  subtitle: string;
  badges: string[];
  preset: MaterialPresetId;
  action: ActionName;
  skeleton: boolean;
  bg: string;
  darkText: boolean;
  durationFrames?: number;
  secondaryPreset?: MaterialPresetId;
  secondaryBg?: string;
}

export interface VideoStoryboardPayload {
  title?: string;
  acts?: ActSpec[];
  cover?: {
    eyebrow?: string;
    headlineTop?: string;
    headlineAccent?: string;
    headlineTail?: string;
    subtitle?: string;
    tags?: string[];
    preset?: MaterialPresetId;
    action?: ActionName;
  };
}

const DEFAULT_ACTS: ActSpec[] = [
  {
    id: 1,
    tag: "PIPELINE A · SCULTA-PIPE",
    title: "程序化水密 3D 建模",
    subtitle: "零 GPU 极速生成 · 1024px 四视图自检 · 工程蓝图",
    badges: ["WT=ok NM=0 B=0", "173ms 编译", "A-Pose 分体 GLB"],
    preset: "plush",
    action: "wave",
    skeleton: false,
    bg: "radial-gradient(circle at 68% 45%, #f7f2e9 0%, #e4dccf 100%)",
    darkText: true,
    durationFrames: 120,
  },
  {
    id: 2,
    tag: "PIPELINE B · THREE.JS AUTO-RIG",
    title: "15 关节自动绑骨",
    subtitle: "Z-up → Y-up 坐标契约 · joint.attach() 无损轴心装配",
    badges: ["15 关节层级", "骨骼透视 QA", "Theatre.js 运镜"],
    preset: "plush",
    action: "jump",
    skeleton: true,
    bg: "radial-gradient(circle at 68% 45%, #eef3f0 0%, #d4e0db 100%)",
    darkText: true,
    durationFrames: 120,
  },
  {
    id: 3,
    tag: "PIPELINE C · SHADER & VIDEO QA",
    title: "多材质赋能与成片合成",
    subtitle: "PBR 绒面 / 赛博金属 / 蓝图线稿 · DSP 音画全自动质检",
    badges: ["4 套材质预设", "1080p 30fps", "无削波立体声"],
    preset: "cyber-metal",
    action: "idle",
    skeleton: false,
    bg: "radial-gradient(circle at 68% 45%, #1d273b 0%, #0d1320 100%)",
    darkText: false,
    durationFrames: 120,
    secondaryPreset: "blueprint",
    secondaryBg: "radial-gradient(circle at 68% 45%, #112a4a 0%, #071324 100%)",
  },
];

export interface KnowledgeVideoProps {
  modelUrl?: string;
  rigUrl?: string;
  materialsUrl?: string;
  partMaterials?: PartMaterialOverridesMap;
  title?: string;
  storyboard?: VideoStoryboardPayload;
}

export const KnowledgeVideo: React.FC<KnowledgeVideoProps> = ({
  modelUrl,
  rigUrl,
  materialsUrl,
  partMaterials,
  title,
  storyboard,
}) => {
  const frame = useCurrentFrame();
  const { fps, durationInFrames } = useVideoConfig();

  const acts = storyboard?.acts && storyboard.acts.length > 0 ? storyboard.acts : DEFAULT_ACTS;
  let actIndex = acts.length - 1;
  let actStart = 0;
  let actDuration = acts[acts.length - 1].durationFrames || 120;
  let cursor = 0;
  for (let i = 0; i < acts.length; i++) {
    const dur = acts[i].durationFrames || 120;
    if (frame < cursor + dur || i === acts.length - 1) {
      actIndex = i;
      actStart = cursor;
      actDuration = dur;
      break;
    }
    cursor += dur;
  }
  const act = acts[actIndex];
  const actLocalFrame = Math.max(0, frame - actStart);

  // Switch seamlessly to secondary preset (e.g. Blueprint shader) in second half of finale act
  const useSecondary = Boolean(act.secondaryPreset && actLocalFrame >= Math.floor(actDuration / 2));
  const effectivePreset: MaterialPresetId = useSecondary ? act.secondaryPreset! : act.preset;
  const effectiveBg = useSecondary && act.secondaryBg ? act.secondaryBg : act.bg;

  const entrance = spring({
    frame: actLocalFrame,
    fps,
    config: { damping: 18, stiffness: 120 },
  });

  const translateY = interpolate(entrance, [0, 1], [28, 0]);
  const fadeOutStart = Math.max(18, actDuration - 12);
  const opacity = interpolate(actLocalFrame, [0, 12, fadeOutStart, actDuration], [0, 1, 1, 0.25], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  const progressPct = (frame / Math.max(1, durationInFrames - 1)) * 100;
  const primaryColor = act.darkText ? "#181a24" : "#f5f7fb";
  const secondaryColor = act.darkText ? "#4c5064" : "#b5c2d9";
  const chipBg = act.darkText ? "rgba(24, 26, 36, 0.08)" : "rgba(123, 224, 255, 0.14)";
  const chipBorder = act.darkText ? "rgba(24, 26, 36, 0.16)" : "rgba(123, 224, 255, 0.35)";
  const effectiveTitle = storyboard?.title || title;

  return (
    <AbsoluteFill
      style={{
        background: effectiveBg,
        fontFamily: '-apple-system, BlinkMacSystemFont, "PingFang SC", "Inter", sans-serif',
      }}
    >
      {/* Original Node.js DSP synthesized stereo BGM + act-transition SFX */}
      <Audio src={staticFile("audio/bgm-sfx.wav")} />

      {/* 3D Character Hero offset right so editorial typography has clean negative space */}
      <Scene3DStage
        preset={effectivePreset}
        action={act.action}
        skeletonVisible={act.skeleton}
        modelUrl={modelUrl}
        rigUrl={rigUrl}
        materialsUrl={materialsUrl}
        partMaterials={partMaterials}
        modelOffsetX={0.42}
      />

      {/* Safe-margin 2D Editorial Overlay (left 46%, >= 6% outer padding, zero character overlap) */}
      <AbsoluteFill
        style={{
          padding: "76px 116px",
          justifyContent: "space-between",
          pointerEvents: "none",
        }}
      >
        {/* Top bar */}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 12,
              fontSize: 20,
              fontWeight: 700,
              letterSpacing: "0.14em",
              color: primaryColor,
            }}
          >
            <span
              style={{
                width: 12,
                height: 12,
                borderRadius: "50%",
                backgroundColor: "#e07a5f",
                display: "inline-block",
              }}
            />
            {effectiveTitle ? `NUWA · ${effectiveTitle.toUpperCase()}` : "NUWA · PI 3D AGENT"}
          </div>
          <div
            style={{
              fontSize: 18,
              fontWeight: 600,
              fontFamily: "ui-monospace, Menlo, monospace",
              color: secondaryColor,
            }}
          >
            ACT 0{actIndex + 1} / 0{acts.length} · FRAME {String(frame).padStart(3, "0")}
          </div>
        </div>

        {/* Left-anchored title card */}
        <div
          style={{
            maxWidth: 760,
            opacity,
            transform: `translateY(${translateY}px)`,
          }}
        >
          <div
            style={{
              fontSize: 20,
              fontWeight: 700,
              letterSpacing: "0.14em",
              color: "#e07a5f",
              marginBottom: 18,
            }}
          >
            {act.tag}
          </div>
          <h1
            style={{
              fontSize: 74,
              lineHeight: 1.12,
              fontWeight: 800,
              color: primaryColor,
              margin: 0,
              marginBottom: 22,
            }}
          >
            {act.title}
          </h1>
          <p
            style={{
              fontSize: 28,
              lineHeight: 1.45,
              color: secondaryColor,
              margin: 0,
              marginBottom: 34,
              maxWidth: 680,
            }}
          >
            {act.subtitle}
          </p>

          <div style={{ display: "flex", flexWrap: "wrap", gap: 14 }}>
            {act.badges.map((badge) => (
              <span
                key={badge}
                style={{
                  fontSize: 22,
                  fontWeight: 600,
                  color: primaryColor,
                  background: chipBg,
                  border: `1.5px solid ${chipBorder}`,
                  borderRadius: 999,
                  padding: "10px 22px",
                }}
              >
                {badge}
              </span>
            ))}
          </div>
        </div>

        {/* Bottom timeline progress bar */}
        <div style={{ display: "flex", alignItems: "center", gap: 20 }}>
          <div
            style={{
              flex: 1,
              height: 6,
              borderRadius: 999,
              background: act.darkText ? "rgba(24,26,36,0.12)" : "rgba(255,255,255,0.16)",
              overflow: "hidden",
            }}
          >
            <div
              style={{
                width: `${progressPct}%`,
                height: "100%",
                borderRadius: 999,
                background: "linear-gradient(90deg, #e07a5f 0%, #81b29a 100%)",
              }}
            />
          </div>
          <span
            style={{
              fontSize: 16,
              fontWeight: 600,
              letterSpacing: "0.08em",
              color: secondaryColor,
            }}
          >
            VISUAL SELF-QA VERIFIED
          </span>
        </div>
      </AbsoluteFill>
    </AbsoluteFill>
  );
};
