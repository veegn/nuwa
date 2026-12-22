import React from "react";
import { AbsoluteFill, useVideoConfig } from "remotion";
import { Scene3DStage } from "./Scene3DStage";
import type { VideoStoryboardPayload } from "./KnowledgeVideo";
import type { PartMaterialOverridesMap } from "../materials/presets";

export interface VideoCoverProps {
  modelUrl?: string;
  rigUrl?: string;
  materialsUrl?: string;
  partMaterials?: PartMaterialOverridesMap;
  title?: string;
  storyboard?: VideoStoryboardPayload;
}

export const VideoCover: React.FC<VideoCoverProps> = ({
  modelUrl,
  rigUrl,
  materialsUrl,
  partMaterials,
  title,
  storyboard,
}) => {
  const { width, height } = useVideoConfig();
  const isPortrait = height > width;
  const cover = storyboard?.cover;
  const eyebrow = cover?.eyebrow || "PI CODING AGENT · 3D PIPELINE";
  const headlineTop = cover?.headlineTop || (title ? title.slice(0, 12) : "代码生成");
  const headlineAccent = cover?.headlineAccent || "3D 建模";
  const headlineTail = cover?.headlineTail ?? "与动画";
  const subtitle =
    cover?.subtitle || "Sculta 水密建模 · Three.js 15 关节自动绑骨 · Remotion 视觉自检闭环";
  const tags = cover?.tags?.length
    ? cover.tags
    : ["WT=ok 严格水密", "15-Joint AutoRig", "Visual Self-QA"];
  const preset = cover?.preset || "plush";
  const action = cover?.action || "wave";

  return (
    <AbsoluteFill
      style={{
        background: "radial-gradient(circle at 60% 42%, #f8f3ea 0%, #dfd5c5 100%)",
        fontFamily: '-apple-system, BlinkMacSystemFont, "PingFang SC", "Inter", sans-serif',
      }}
    >
      <Scene3DStage
        preset={preset}
        action={action}
        fixedTimeSec={0.22}
        modelUrl={modelUrl}
        rigUrl={rigUrl}
        materialsUrl={materialsUrl}
        partMaterials={partMaterials}
        modelOffsetX={isPortrait ? 0 : 0.44}
        staticCamera={
          isPortrait
            ? { position: [0, 1.18, 3.25], lookAt: [0, 0.95, 0], fov: 38 }
            : { position: [0.35, 0.95, 2.35], lookAt: [0.18, 0.72, 0], fov: 35 }
        }
      />

      <AbsoluteFill
        style={{
          padding: isPortrait ? "100px 84px" : "88px 116px",
          justifyContent: isPortrait ? "space-between" : "center",
          pointerEvents: "none",
        }}
      >
        <div style={{ maxWidth: isPortrait ? "100%" : 820 }}>
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 12,
              background: "rgba(24, 26, 36, 0.88)",
              color: "#f6f3ee",
              padding: "10px 22px",
              borderRadius: 999,
              fontSize: isPortrait ? 24 : 20,
              fontWeight: 700,
              letterSpacing: "0.12em",
              marginBottom: 28,
            }}
          >
            <span
              style={{
                width: 10,
                height: 10,
                borderRadius: "50%",
                background: "#e07a5f",
              }}
            />
            {eyebrow}
          </div>

          <h1
            style={{
              fontSize: isPortrait ? 86 : 92,
              lineHeight: 1.08,
              fontWeight: 900,
              color: "#181a24",
              margin: 0,
              marginBottom: 24,
            }}
          >
            {headlineTop}
            <br />
            <span style={{ color: "#e07a5f" }}>{headlineAccent}</span>
            {headlineTail}
          </h1>

          <p
            style={{
              fontSize: isPortrait ? 32 : 30,
              lineHeight: 1.45,
              color: "#43475c",
              margin: 0,
              maxWidth: 660,
            }}
          >
            {subtitle}
          </p>
        </div>

        {isPortrait && (
          <div
            style={{
              display: "flex",
              justifyContent: "center",
              gap: 16,
              flexWrap: "wrap",
            }}
          >
            {tags.map((tag) => (
              <span
                key={tag}
                style={{
                  background: "rgba(24, 26, 36, 0.82)",
                  color: "#f6f3ee",
                  padding: "12px 24px",
                  borderRadius: 999,
                  fontSize: 24,
                  fontWeight: 600,
                }}
              >
                {tag}
              </span>
            ))}
          </div>
        )}
      </AbsoluteFill>
    </AbsoluteFill>
  );
};
