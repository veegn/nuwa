import fs from "node:fs";
import path from "node:path";
import { completeSimple, type TextContent } from "@mariozechner/pi-ai";
import type { SaasConfig } from "../config.js";
import { resolveLlmRuntimeForRole } from "./llmConfig.js";
import type { ModelArchetype } from "./archetypeRouter.js";

export type StoryboardPresetId = "plush" | "clay" | "cyber-metal" | "blueprint";
export type StoryboardActionName = "idle" | "wave" | "jump" | "bow" | "apose";

export interface StoryboardActSpec {
  id: number;
  tag: string;
  title: string;
  subtitle: string;
  badges: string[];
  preset: StoryboardPresetId;
  action: StoryboardActionName;
  skeleton: boolean;
  bg: string;
  darkText: boolean;
  durationFrames?: number;
  secondaryPreset?: StoryboardPresetId;
  secondaryBg?: string;
}

export interface StoryboardCoverSpec {
  eyebrow: string;
  headlineTop: string;
  headlineAccent: string;
  headlineTail: string;
  subtitle: string;
  tags: string[];
  preset: StoryboardPresetId;
  action: StoryboardActionName;
}

export interface StoryboardConfig {
  version: number;
  title: string;
  archetype: ModelArchetype;
  generatedBy: "llm" | "deterministic";
  generatedAt: string;
  fps: number;
  acts: StoryboardActSpec[];
  cover: StoryboardCoverSpec;
}

const VALID_PRESETS = new Set<StoryboardPresetId>(["plush", "clay", "cyber-metal", "blueprint"]);
const VALID_ACTIONS = new Set<StoryboardActionName>(["idle", "wave", "jump", "bow", "apose"]);

const ARCHETYPE_LABELS: Record<ModelArchetype, { zh: string; defaultPreset: StoryboardPresetId; action1: StoryboardActionName; action2: StoryboardActionName }> = {
  biped: { zh: "双足手办角色", defaultPreset: "plush", action1: "wave", action2: "jump" },
  quadruped: { zh: "四足萌宠生物", defaultPreset: "plush", action1: "wave", action2: "jump" },
  avian: { zh: "展翅飞禽神兽", defaultPreset: "clay", action1: "wave", action2: "jump" },
  aquatic: { zh: "流线水生生物", defaultPreset: "clay", action1: "wave", action2: "jump" },
  prop: { zh: "硬表面潮玩道具", defaultPreset: "clay", action1: "idle", action2: "wave" },
  mecha: { zh: "可动硬表面机甲", defaultPreset: "cyber-metal", action1: "wave", action2: "jump" },
};

/**
 * Pure deterministic archetype-aware storyboard builder (zero latency, works offline).
 */
export function buildDeterministicStoryboard(options: {
  title: string;
  prompt?: string;
  archetype?: ModelArchetype;
  preset?: string;
  partCount?: number;
  jointCount?: number;
  rigScore?: number;
  visualScore?: number;
}): StoryboardConfig {
  const archetype: ModelArchetype = options.archetype || "biped";
  const meta = ARCHETYPE_LABELS[archetype] || ARCHETYPE_LABELS.biped;
  const heroPreset: StoryboardPresetId = VALID_PRESETS.has(options.preset as StoryboardPresetId)
    ? (options.preset as StoryboardPresetId)
    : meta.defaultPreset;
  const cleanTitle = (options.title || "Nuwa 3D Asset").trim().slice(0, 36);
  const shortDesc = (options.prompt || `${cleanTitle} 程序化水密 3D 模型`).trim().slice(0, 48);
  const partCount = options.partCount ?? 12;
  const jointCount = options.jointCount ?? (archetype === "prop" ? 2 : 15);
  const rigScore = options.rigScore ?? 100;
  const visualScore = options.visualScore;

  const isDarkHero = heroPreset === "cyber-metal" || heroPreset === "blueprint";

  return {
    version: 1,
    title: cleanTitle,
    archetype,
    generatedBy: "deterministic",
    generatedAt: new Date().toISOString(),
    fps: 30,
    acts: [
      {
        id: 1,
        tag: `ACT 01 · ${archetype.toUpperCase()} 3D SCULPT`,
        title: cleanTitle,
        subtitle: shortDesc,
        badges: [
          "WT=ok 严格水密",
          `${partCount} 个分色部件`,
          visualScore ? `视觉评审 ${visualScore}/100` : meta.zh,
        ],
        preset: heroPreset,
        action: meta.action1,
        skeleton: false,
        bg: isDarkHero
          ? "radial-gradient(circle at 68% 45%, #1d273b 0%, #0d1320 100%)"
          : "radial-gradient(circle at 68% 45%, #f7f2e9 0%, #e4dccf 100%)",
        darkText: !isDarkHero,
        durationFrames: 120,
      },
      {
        id: 2,
        tag: "ACT 02 · AUTO-RIG & KINEMATICS",
        title: archetype === "prop" ? "精密结构与展台运镜" : `${jointCount} 关节动作绑骨`,
        subtitle:
          archetype === "prop"
            ? "硬表面倒角雕刻 · 精确贴地 z=0 · 360° 影棚光影展示"
            : `Z-up → Y-up 坐标契约 · 骨骼透视自检 ${rigScore}/100 · 零脱节联动`,
        badges: [
          `${jointCount} 活跃关节`,
          `Rig QA ${rigScore}/100`,
          "Theatre.js 运镜",
        ],
        preset: heroPreset === "blueprint" ? "clay" : heroPreset,
        action: meta.action2,
        skeleton: archetype !== "prop",
        bg: "radial-gradient(circle at 68% 45%, #eef3f0 0%, #d4e0db 100%)",
        darkText: true,
        durationFrames: 120,
      },
      {
        id: 3,
        tag: "ACT 03 · PBR SHADERS & BLUEPRINT",
        title: "多材质光影与蓝图解构",
        subtitle: "PBR 绒面 / 软陶 / 赛博金属 / 蓝图线稿 · 支持 GLB / STL / USDZ",
        badges: ["PBR 混合材质", "1080p 30fps", "3D 打印 & AR 导出"],
        preset: heroPreset === "cyber-metal" ? "clay" : "cyber-metal",
        action: "idle",
        skeleton: false,
        bg: "radial-gradient(circle at 68% 45%, #1d273b 0%, #0d1320 100%)",
        darkText: false,
        durationFrames: 120,
        secondaryPreset: "blueprint",
        secondaryBg: "radial-gradient(circle at 68% 45%, #112a4a 0%, #071324 100%)",
      },
    ],
    cover: {
      eyebrow: `NUWA 3D STUDIO · ${archetype.toUpperCase()}`,
      headlineTop: cleanTitle.slice(0, 10),
      headlineAccent: meta.zh,
      headlineTail: "展示",
      subtitle: `${partCount} 部件水密建模 · ${jointCount} 关节自动绑骨 · Visual Self-QA`,
      tags: ["WT=ok 严格水密", `${jointCount}-Joint Rig`, `${partCount} Parts`],
      preset: heroPreset,
      action: meta.action1,
    },
  };
}

/**
 * Sanitize & validate partial or LLM-authored storyboard overrides into a guaranteed-safe `StoryboardConfig`.
 */
export function normalizeStoryboardConfig(
  raw: Record<string, unknown>,
  fallback: StoryboardConfig,
): StoryboardConfig {
  const title =
    typeof raw.title === "string" && raw.title.trim() ? raw.title.trim().slice(0, 48) : fallback.title;
  const actsRaw = Array.isArray(raw.acts) ? raw.acts : [];
  const acts: StoryboardActSpec[] =
    actsRaw.length > 0
      ? actsRaw.slice(0, 5).map((item, idx) => {
          const obj = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
          const fb = fallback.acts[idx] || fallback.acts[fallback.acts.length - 1];
          const preset = VALID_PRESETS.has(obj.preset as StoryboardPresetId)
            ? (obj.preset as StoryboardPresetId)
            : fb.preset;
          const action = VALID_ACTIONS.has(obj.action as StoryboardActionName)
            ? (obj.action as StoryboardActionName)
            : fb.action;
          const durationFrames =
            typeof obj.durationFrames === "number" && Number.isFinite(obj.durationFrames)
              ? Math.max(60, Math.min(240, Math.round(obj.durationFrames)))
              : fb.durationFrames ?? 120;
          const badges = Array.isArray(obj.badges)
            ? obj.badges
                .map((b) => String(b).trim())
                .filter(Boolean)
                .slice(0, 4)
            : fb.badges;
          const bg = typeof obj.bg === "string" && obj.bg.trim() ? obj.bg.trim() : fb.bg;
          const darkText = typeof obj.darkText === "boolean" ? obj.darkText : fb.darkText;
          return {
            id: idx + 1,
            tag:
              typeof obj.tag === "string" && obj.tag.trim()
                ? obj.tag.trim().slice(0, 40)
                : fb.tag,
            title:
              typeof obj.title === "string" && obj.title.trim()
                ? obj.title.trim().slice(0, 24)
                : fb.title,
            subtitle:
              typeof obj.subtitle === "string" && obj.subtitle.trim()
                ? obj.subtitle.trim().slice(0, 64)
                : fb.subtitle,
            badges: badges.length > 0 ? badges : fb.badges,
            preset,
            action,
            skeleton: typeof obj.skeleton === "boolean" ? obj.skeleton : fb.skeleton,
            bg,
            darkText,
            durationFrames,
            secondaryPreset: VALID_PRESETS.has(obj.secondaryPreset as StoryboardPresetId)
              ? (obj.secondaryPreset as StoryboardPresetId)
              : fb.secondaryPreset,
            secondaryBg:
              typeof obj.secondaryBg === "string" && obj.secondaryBg.trim()
                ? obj.secondaryBg.trim()
                : fb.secondaryBg,
          };
        })
      : fallback.acts;

  const coverObj = (raw.cover && typeof raw.cover === "object"
    ? raw.cover
    : {}) as Record<string, unknown>;
  const cover: StoryboardCoverSpec = {
    eyebrow:
      typeof coverObj.eyebrow === "string" && coverObj.eyebrow.trim()
        ? coverObj.eyebrow.trim().slice(0, 40)
        : fallback.cover.eyebrow,
    headlineTop:
      typeof coverObj.headlineTop === "string" && coverObj.headlineTop.trim()
        ? coverObj.headlineTop.trim().slice(0, 14)
        : fallback.cover.headlineTop,
    headlineAccent:
      typeof coverObj.headlineAccent === "string" && coverObj.headlineAccent.trim()
        ? coverObj.headlineAccent.trim().slice(0, 12)
        : fallback.cover.headlineAccent,
    headlineTail:
      typeof coverObj.headlineTail === "string"
        ? coverObj.headlineTail.trim().slice(0, 10)
        : fallback.cover.headlineTail,
    subtitle:
      typeof coverObj.subtitle === "string" && coverObj.subtitle.trim()
        ? coverObj.subtitle.trim().slice(0, 64)
        : fallback.cover.subtitle,
    tags:
      Array.isArray(coverObj.tags) && coverObj.tags.length > 0
        ? coverObj.tags
            .map((t) => String(t).trim())
            .filter(Boolean)
            .slice(0, 4)
        : fallback.cover.tags,
    preset: VALID_PRESETS.has(coverObj.preset as StoryboardPresetId)
      ? (coverObj.preset as StoryboardPresetId)
      : fallback.cover.preset,
    action: VALID_ACTIONS.has(coverObj.action as StoryboardActionName)
      ? (coverObj.action as StoryboardActionName)
      : fallback.cover.action,
  };

  return {
    ...fallback,
    title,
    acts,
    cover,
  };
}

/**
 * Generate a subject-tailored `StoryboardConfig` using the Orchestrator LLM when available,
 * gracefully falling back to the deterministic archetype-aware storyboard offline.
 */
export async function generateDynamicStoryboard(options: {
  config: SaasConfig;
  title: string;
  prompt?: string;
  archetype?: ModelArchetype;
  preset?: string;
  partCount?: number;
  jointCount?: number;
  rigScore?: number;
  visualScore?: number;
  partNames?: string[];
  customInstruction?: string;
}): Promise<StoryboardConfig> {
  const fallback = buildDeterministicStoryboard(options);
  const runtime = resolveLlmRuntimeForRole(options.config, "orchestrator");
  if (!runtime.model) return fallback;

  try {
    const apiKey = await runtime.modelRegistry.getApiKeyForProvider(runtime.model.provider);
    if (!apiKey) return fallback;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    try {
      const response = await completeSimple(
        runtime.model,
        {
          systemPrompt: [
            "You are a 3D Motion Graphics & Knowledge Video Director for Nuwa 3D Studio.",
            "Design a crisp 3-act 1080p showcase storyboard JSON tailored strictly to the user's 3D model subject (NOT generic software intro text).",
            "Rules:",
            "- Keep titles punchy (<= 14 Chinese chars or 26 English chars), subtitles <= 42 chars, 3 concise badges per act.",
            "- Allowed presets: plush | clay | cyber-metal | blueprint. Allowed actions: idle | wave | jump | bow | apose.",
            "- Return ONLY valid JSON (no markdown fences) matching: {\"title\":\"...\",\"acts\":[{\"tag\":\"...\",\"title\":\"...\",\"subtitle\":\"...\",\"badges\":[...],\"preset\":\"plush\",\"action\":\"wave\",\"skeleton\":false}],\"cover\":{\"eyebrow\":\"...\",\"headlineTop\":\"...\",\"headlineAccent\":\"...\",\"headlineTail\":\"...\",\"subtitle\":\"...\",\"tags\":[...]}}",
          ].join("\n"),
          messages: [
            {
              role: "user",
              content: [
                `Model Title: ${options.title}`,
                `Archetype: ${options.archetype || "biped"}`,
                ...(options.prompt ? [`Subject Description: ${options.prompt}`] : []),
                ...(options.partNames?.length ? [`Key Parts: ${options.partNames.slice(0, 12).join(", ")}`] : []),
                `Stats: ${options.partCount ?? 12} watertight parts, ${options.jointCount ?? 15} joints, Rig QA ${options.rigScore ?? 100}/100`,
                ...(options.customInstruction ? [`Director Custom Instruction: ${options.customInstruction}`] : []),
              ].join("\n"),
              timestamp: Date.now(),
            },
          ],
        },
        {
          apiKey,
          maxTokens: 700,
          reasoning: "minimal",
          signal: controller.signal,
        },
      );

      const rawText = response.content
        .filter((c): c is TextContent => c.type === "text")
        .map((c) => c.text)
        .join("\n")
        .trim()
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```$/i, "")
        .trim();
      const first = rawText.indexOf("{");
      const last = rawText.lastIndexOf("}");
      if (first >= 0 && last > first) {
        const parsed = JSON.parse(rawText.slice(first, last + 1)) as Record<string, unknown>;
        return {
          ...normalizeStoryboardConfig(parsed, fallback),
          generatedBy: "llm",
          generatedAt: new Date().toISOString(),
        };
      }
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // Graceful fallback to deterministic storyboard
  }

  return fallback;
}

export function readStoryboardFile(jobDir: string): StoryboardConfig | null {
  const filePath = path.join(jobDir, "storyboard.json");
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as StoryboardConfig;
  } catch {
    return null;
  }
}

export function writeStoryboardFile(jobDir: string, storyboard: StoryboardConfig): string {
  const filePath = path.join(jobDir, "storyboard.json");
  fs.writeFileSync(filePath, `${JSON.stringify(storyboard, null, 2)}\n`, "utf8");
  return filePath;
}
