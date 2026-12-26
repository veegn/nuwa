import fs from "node:fs";
import path from "node:path";
import { completeSimple, type ImageContent, type TextContent } from "@mariozechner/pi-ai";
import type { SaasConfig } from "../config.js";
import type { ModelArchetype } from "./archetypeRouter.js";
import { resolveLlmRuntimeForRole } from "./llmConfig.js";
import type { ScultaCompileResult } from "./scultaCompiler.js";

export interface TokenUsageBucket {
  input: number;
  output: number;
  total: number;
}

export type ViewMatchLevel = "high" | "medium" | "low";

export interface ReferenceConsistencyReport {
  hasReference: boolean;
  consistencyScore: number;
  frontMatch: ViewMatchLevel;
  sideMatch: ViewMatchLevel;
  backMatch: ViewMatchLevel;
  matchedFeatures: string[];
  mismatchedFeatures: string[];
}

export interface VisualCritiqueScores {
  silhouette: number;
  proportion: number;
  partSeparation: number;
  grounding: number;
  palette: number;
  referenceConsistency?: number;
  overall: number;
}

export interface VisualCritiqueResult {
  mode: "vlm" | "deterministic_fallback";
  model?: string;
  pass: boolean;
  threshold: number;
  scores: VisualCritiqueScores;
  referenceComparison?: ReferenceConsistencyReport;
  summary: string;
  issues: string[];
  elapsedMs: number;
  tokenUsage?: TokenUsageBucket;
}

function clampScore(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function parseViewMatchLevel(value: unknown, fallbackScore: number): ViewMatchLevel {
  const s = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (s === "high" || s === "medium" || s === "low") return s;
  return fallbackScore >= 80 ? "high" : fallbackScore >= 60 ? "medium" : "low";
}

function computeWeightedOverall(scores: Omit<VisualCritiqueScores, "overall">): number {
  if (typeof scores.referenceConsistency === "number") {
    return Math.round(
      scores.referenceConsistency * 0.32 +
        scores.silhouette * 0.20 +
        scores.proportion * 0.16 +
        scores.partSeparation * 0.12 +
        scores.grounding * 0.10 +
        scores.palette * 0.10,
    );
  }
  return Math.round(
    scores.silhouette * 0.28 +
      scores.proportion * 0.22 +
      scores.partSeparation * 0.18 +
      scores.grounding * 0.16 +
      scores.palette * 0.16,
  );
}

/**
 * Pure deterministic geometric/rig baseline critique derived from Sculta compilation + Rig QA.
 * Guarantees hard invariants (watertightness, grounding, multi-part separation, rig binding)
 * can NEVER be bypassed even if a VLM hallucinates a high score or is offline.
 */
export function buildDeterministicCritique(
  compileResult: ScultaCompileResult | null,
  threshold = 75,
): {
  scores: VisualCritiqueScores;
  hardIssues: string[];
  softIssues: string[];
} {
  const hardIssues: string[] = [];
  const softIssues: string[] = [];

  if (!compileResult || !compileResult.ok) {
    hardIssues.push(
      "Model has no passing watertight build (WT=ok NM=0 B=0). Fix source.sculta syntax/manifold errors first.",
    );
    return {
      scores: {
        silhouette: 0,
        proportion: 0,
        partSeparation: 0,
        grounding: 0,
        palette: 0,
        overall: 0,
      },
      hardIssues,
      softIssues,
    };
  }

  for (const sw of compileResult.quality.severeWarnings) {
    hardIssues.push(`Geometry QA severe warning: ${sw}`);
  }
  for (const w of compileResult.quality.warnings) {
    if (!compileResult.quality.severeWarnings.includes(w)) {
      softIssues.push(`Geometry QA note: ${w}`);
    }
  }
  if (compileResult.rigQa && !compileResult.rigQa.ok) {
    const failedLabels = compileResult.rigQa.checks
      .filter((c) => c.status === "fail")
      .map((c) => `${c.id}: ${c.detail}`);
    hardIssues.push(
      `Rig QA failed (${compileResult.rigQa.score}/100): ${failedLabels.slice(0, 3).join("; ")}`,
    );
  }

  const checkedParts = compileResult.watertight.checkedParts;
  const distinctMaterials = compileResult.quality.distinctMaterials;
  const minZ = compileResult.quality.bounds?.minZ ?? 0;

  let grounding = 95;
  if (Math.abs(minZ) > 0.04) {
    grounding = 42;
  } else if (Math.abs(minZ) > 0.015) {
    grounding = 72;
  }

  const partSeparation =
    checkedParts >= 10 ? 92 : checkedParts >= 6 ? 82 : checkedParts >= 3 ? 65 : 38;
  const palette =
    distinctMaterials >= 5 ? 92 : distinctMaterials >= 3 ? 82 : distinctMaterials >= 2 ? 68 : 40;
  const rigScore = compileResult.rigQa?.score ?? 85;
  const silhouette = hardIssues.length > 0 ? Math.min(62, Math.round(rigScore * 0.72)) : 82;
  const proportion = hardIssues.length > 0 ? Math.min(65, Math.round(rigScore * 0.75)) : 82;

  const scores: VisualCritiqueScores = {
    silhouette,
    proportion,
    partSeparation,
    grounding,
    palette,
    overall: computeWeightedOverall({
      silhouette,
      proportion,
      partSeparation,
      grounding,
      palette,
    }),
  };

  if (hardIssues.length > 0 && scores.overall >= threshold) {
    scores.overall = Math.max(0, threshold - 12);
  }

  return { scores, hardIssues, softIssues };
}

/**
 * Pure parser for independent VLM JSON rubric responses (exported for unit testing).
 * Merges deterministic hard gates so a VLM can never approve a non-watertight or broken-rig model.
 */
export function parseVisualCritiqueJson(
  rawText: string,
  deterministic: {
    scores: VisualCritiqueScores;
    hardIssues: string[];
    softIssues: string[];
  },
  threshold = 75,
  modelId?: string,
  elapsedMs = 0,
  options?: { hasReference?: boolean },
): VisualCritiqueResult {
  const hasReference = Boolean(options?.hasReference);
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  const jsonSlice =
    firstBrace >= 0 && lastBrace > firstBrace ? cleaned.slice(firstBrace, lastBrace + 1) : cleaned;

  let parsed: Record<string, unknown> | null = null;
  try {
    const obj = JSON.parse(jsonSlice);
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      parsed = obj as Record<string, unknown>;
    }
  } catch {
    parsed = null;
  }

  if (!parsed) {
    const combinedIssues = [...deterministic.hardIssues, ...deterministic.softIssues];
    const pass = deterministic.hardIssues.length === 0 && deterministic.scores.overall >= threshold;
    return {
      mode: "deterministic_fallback",
      model: modelId,
      pass,
      threshold,
      scores: deterministic.scores,
      summary:
        deterministic.hardIssues.length > 0
          ? `Deterministic QA blocked delivery (${deterministic.hardIssues.length} hard issue(s)).`
          : `Deterministic QA score ${deterministic.scores.overall}/100 (VLM response unparseable).`,
      issues: combinedIssues,
      elapsedMs,
    };
  }

  const rawScores =
    parsed.scores && typeof parsed.scores === "object"
      ? (parsed.scores as Record<string, unknown>)
      : parsed;

  const silhouette = clampScore(rawScores.silhouette, deterministic.scores.silhouette);
  const proportion = clampScore(rawScores.proportion, deterministic.scores.proportion);
  const partSeparation = clampScore(rawScores.partSeparation, deterministic.scores.partSeparation);
  const grounding = clampScore(rawScores.grounding, deterministic.scores.grounding);
  const palette = clampScore(rawScores.palette, deterministic.scores.palette);

  const rawRefComp =
    parsed.referenceComparison && typeof parsed.referenceComparison === "object"
      ? (parsed.referenceComparison as Record<string, unknown>)
      : parsed;
  const hasRefScoreInJson =
    rawScores.referenceConsistency !== undefined || rawRefComp.consistencyScore !== undefined;
  const referenceConsistency =
    hasReference || hasRefScoreInJson
      ? clampScore(
          rawScores.referenceConsistency ?? rawRefComp.consistencyScore,
          Math.round((silhouette + proportion + palette) / 3),
        )
      : undefined;

  let overall = computeWeightedOverall({
    silhouette,
    proportion,
    partSeparation,
    grounding,
    palette,
    referenceConsistency,
  });

  const matchedFeatures: string[] = Array.isArray(rawRefComp.matchedFeatures)
    ? rawRefComp.matchedFeatures
        .map((x) => (typeof x === "string" ? x.trim() : ""))
        .filter((s) => s.length > 0)
        .slice(0, 8)
    : [];

  const mismatchedFeatures: string[] = Array.isArray(rawRefComp.mismatchedFeatures)
    ? rawRefComp.mismatchedFeatures
        .map((x) => (typeof x === "string" ? x.trim() : ""))
        .filter((s) => s.length > 0)
        .slice(0, 8)
    : [];

  const referenceComparison: ReferenceConsistencyReport | undefined =
    referenceConsistency !== undefined
      ? {
          hasReference: true,
          consistencyScore: referenceConsistency,
          frontMatch: parseViewMatchLevel(rawRefComp.frontMatch, referenceConsistency),
          sideMatch: parseViewMatchLevel(rawRefComp.sideMatch, referenceConsistency),
          backMatch: parseViewMatchLevel(rawRefComp.backMatch, referenceConsistency),
          matchedFeatures,
          mismatchedFeatures,
        }
      : undefined;

  const vlmIssues: string[] = Array.isArray(parsed.issues)
    ? parsed.issues
        .map((x) => (typeof x === "string" ? x.trim() : ""))
        .filter((s) => s.length > 0)
        .slice(0, 8)
    : [];

  const refDiffIssues = mismatchedFeatures
    .filter((m) => !vlmIssues.some((v) => v.toLowerCase().includes(m.toLowerCase().slice(0, 18))))
    .map((m) => `[4-View Consistency] ${m}`);

  const mergedIssues = [...new Set([...deterministic.hardIssues, ...vlmIssues, ...refDiffIssues])].slice(0, 10);
  if (deterministic.hardIssues.length > 0 && overall >= threshold) {
    overall = Math.max(0, threshold - 10);
  }

  const refThreshold = Math.max(62, threshold - 5);
  const refGateOk =
    referenceConsistency === undefined ||
    (referenceConsistency >= refThreshold &&
      !(mismatchedFeatures.length >= 2 && referenceConsistency < threshold));

  const explicitPass = typeof parsed.pass === "boolean" ? parsed.pass : overall >= threshold;
  const pass =
    deterministic.hardIssues.length === 0 &&
    overall >= threshold &&
    explicitPass &&
    refGateOk &&
    // Never pass if any single critical dimension is severely broken (< 50)
    silhouette >= 50 &&
    grounding >= 50;

  const summary =
    typeof parsed.summary === "string" && parsed.summary.trim()
      ? parsed.summary.trim().slice(0, 260)
      : pass
        ? `Independent visual critic passed (${overall}/100${referenceConsistency !== undefined ? ` · 4-view consistency ${referenceConsistency}/100` : ""}).`
        : `Independent visual critic requested refinement (${overall}/100 < ${threshold}${referenceConsistency !== undefined ? ` · 4-view consistency ${referenceConsistency}/100` : ""}).`;

  return {
    mode: "vlm",
    model: modelId,
    pass,
    threshold,
    scores: {
      silhouette,
      proportion,
      partSeparation,
      grounding,
      palette,
      ...(referenceConsistency !== undefined ? { referenceConsistency } : {}),
      overall,
    },
    ...(referenceComparison ? { referenceComparison } : {}),
    summary,
    issues: mergedIssues,
    elapsedMs,
  };
}

function readImageAsBase64Block(filePath: string): ImageContent | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const buf = fs.readFileSync(filePath);
    if (buf.length < 64 || buf.length > 5 * 1024 * 1024) return null;
    const ext = path.extname(filePath).toLowerCase();
    const mimeType =
      ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";
    return {
      type: "image",
      data: buf.toString("base64"),
      mimeType,
    };
  } catch {
    return null;
  }
}

/**
 * Independent VLM Visual Critic Stage:
 * Evaluates the rendered 4-view `preview.png` (and optional reference sheet `ref_thumb.*`)
 * in a completely separate LLM call from the authoring session, returning structured rubric scores
 * and concrete actionable geometry/color issues to drive the `refine` stage.
 */
export async function runIndependentVisualCritique(options: {
  config: SaasConfig;
  prompt: string;
  archetype: ModelArchetype;
  compileResult: ScultaCompileResult | null;
  previewPngPath?: string;
  parentPreviewPngPath?: string;
  referenceThumbPath?: string;
  editInstruction?: string;
  timeoutMs?: number;
}): Promise<VisualCritiqueResult> {
  const startedAt = Date.now();
  const threshold = options.config.visualCriticThreshold ?? 75;
  const deterministic = buildDeterministicCritique(options.compileResult, threshold);

  // If deterministic build failed outright, skip burning a VLM call — author must fix syntax/watertightness first
  if (!options.compileResult || !options.compileResult.ok) {
    return {
      mode: "deterministic_fallback",
      pass: false,
      threshold,
      scores: deterministic.scores,
      summary: deterministic.hardIssues[0] || "Compilation failed before visual critique.",
      issues: deterministic.hardIssues,
      elapsedMs: Date.now() - startedAt,
    };
  }

  const runtime = resolveLlmRuntimeForRole(options.config, "critic");
  const previewBlock = options.previewPngPath ? readImageAsBase64Block(options.previewPngPath) : null;

  if (!runtime.model || !runtime.summary.supportsVision || !previewBlock) {
    const pass = deterministic.hardIssues.length === 0 && deterministic.scores.overall >= threshold;
    return {
      mode: "deterministic_fallback",
      model: runtime.model?.id,
      pass,
      threshold,
      scores: deterministic.scores,
      summary: pass
        ? `Deterministic geometry & Rig QA passed (${deterministic.scores.overall}/100).`
        : `Deterministic QA flagged ${deterministic.hardIssues.length} issue(s) (${deterministic.scores.overall}/100).`,
      issues: [...deterministic.hardIssues, ...deterministic.softIssues],
      elapsedMs: Date.now() - startedAt,
    };
  }

  const apiKey = await runtime.modelRegistry.getApiKeyForProvider(runtime.model.provider);
  if (!apiKey) {
    const pass = deterministic.hardIssues.length === 0 && deterministic.scores.overall >= threshold;
    return {
      mode: "deterministic_fallback",
      model: runtime.model.id,
      pass,
      threshold,
      scores: deterministic.scores,
      summary: `Deterministic QA (${deterministic.scores.overall}/100; no API key for VLM critic).`,
      issues: [...deterministic.hardIssues, ...deterministic.softIssues],
      elapsedMs: Date.now() - startedAt,
    };
  }

  const refBlock = options.referenceThumbPath ? readImageAsBase64Block(options.referenceThumbPath) : null;
  const parentBlock =
    !refBlock && options.parentPreviewPngPath ? readImageAsBase64Block(options.parentPreviewPngPath) : null;

  const systemPrompt = [
    "You are an INDEPENDENT 3D Toy / Designer Maquette Art Director & QA Critic (NOT the model author).",
    "Your job is to objectively critique the rendered 4-view orthographic quad preview (Front F, Right R, Top T, Isometric ISO) against the user's request and target archetype.",
    "Be honest and constructive, NOT lenient: penalize disconnected floating parts, raw unblended sphere/cylinder snowman stacks, wrong species posture (e.g. quadruped standing like a human, or prop given humanoid limbs), missing iconic features, backwards facing orientation (front must face viewer in F view), or ungrounded floating feet.",
    ...(refBlock
      ? [
          "4-VIEW REFERENCE CONSISTENCY AUDIT MODE (CRITICAL): Image 1 is the ORIGINAL 4-VIEW REFERENCE TURNAROUND SHEET (Front / Side / Back) and Image 2 is the COMPILED 3D MODEL 4-VIEW PREVIEW (F / R / T / ISO).",
          "Perform a strict panel-by-panel orthographic consistency comparison between Image 1 and Image 2:",
          "1) Front View: head/ear shape, face markings, torso silhouette, jacket/outfit/collar/buttons, headwear/goggles, leg stance.",
          "2) Side Profile: snout protrusion, back curvature, sleeve/backpack/tail depth, boot/paw profile.",
          "3) Back View: hair/jacket back, tail shape & placement, backpack/wings/cape, color block transitions.",
          "4) Color & Material fidelity: compare primary/secondary/accent colors directly against Image 1.",
          "Score `referenceConsistency` strictly (0-100): < 65 if major clothing/headwear/ears/tail/color blocks from Image 1 are missing or distorted; >= 80 ONLY when all iconic silhouette, accessory, and color details clearly match Image 1.",
        ]
      : []),
    ...(parentBlock
      ? [
          "EDIT COMPARISON MODE: Image 1 is the BEFORE version and Image 2 is the AFTER edited version. Verify that the requested edit instruction was visibly fulfilled AND that untouched parts were cleanly preserved without regressions.",
        ]
      : []),
    "Return ONLY valid JSON (no markdown fence, no extra prose) matching this exact schema:",
    refBlock
      ? '{"silhouette":0-100,"proportion":0-100,"partSeparation":0-100,"grounding":0-100,"palette":0-100,"referenceConsistency":0-100,"frontMatch":"high|medium|low","sideMatch":"high|medium|low","backMatch":"high|medium|low","matchedFeatures":["brief Chinese/English matched detail"],"mismatchedFeatures":["brief concrete mismatch vs reference 4-view"],"pass":true|false,"summary":"1 concise Chinese sentence summarizing quality & 4-view consistency","issues":["concrete actionable Sculta geometry/color fix to match reference 4-view"]}'
      : '{"silhouette":0-100,"proportion":0-100,"partSeparation":0-100,"grounding":0-100,"palette":0-100,"pass":true|false,"summary":"1 concise sentence","issues":["concrete actionable Sculta geometry/color fix 1", "..."]}',
    `Set "pass": true ONLY when the model clearly satisfies the request${refBlock ? " AND matches the original 4-view reference sheet (referenceConsistency >= " + Math.max(62, threshold - 5) + ")" : ""} with no glaring structural/posture defects and overall quality >= ${threshold}/100. If pass is true, keep issues empty or minor.`,
  ].join("\n");

  const userContent: Array<TextContent | ImageContent> = [
    {
      type: "text",
      text: [
        `Target Archetype: ${options.archetype.toUpperCase()}`,
        `User Request: ${options.prompt}`,
        ...(options.editInstruction ? [`Incremental Edit Instruction: ${options.editInstruction}`] : []),
        `Geometry Telemetry: checkedParts=${options.compileResult.watertight.checkedParts}, distinctMaterials=${options.compileResult.quality.distinctMaterials}, jointCount=${options.compileResult.jointCount}, rigQa=${options.compileResult.rigQa.score}/100, minZ=${options.compileResult.quality.bounds?.minZ ?? 0}`,
        ...(deterministic.hardIssues.length > 0
          ? [`Hard Deterministic Findings: ${deterministic.hardIssues.join(" | ")}`]
          : []),
        refBlock
          ? "Image 1 is the ORIGINAL 4-view reference turnaround sheet; Image 2 is the COMPILED 3D model 4-view preview (F/R/T/ISO). Strictly verify Front/Side/Back silhouette, outfit/accessory, and color consistency against Image 1."
          : parentBlock
            ? "Image 1 is the previous version 4-view preview; Image 2 is the newly edited 4-view preview (F/R/T/ISO). Evaluate edit faithfulness and preservation."
            : "Image 1 is the compiled 3D model 4-view preview (F/R/T/ISO). Inspect all four panels carefully.",
      ].join("\n"),
    },
  ];
  if (refBlock) userContent.push(refBlock);
  else if (parentBlock) userContent.push(parentBlock);
  userContent.push(previewBlock);

  const controller = new AbortController();
  const timeoutMs = Math.min(40_000, Math.max(10_000, options.timeoutMs ?? 30_000));
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await completeSimple(
      runtime.model,
      {
        systemPrompt,
        messages: [
          {
            role: "user",
            content: userContent,
            timestamp: Date.now(),
          },
        ],
      },
      {
        apiKey,
        maxTokens: 750,
        reasoning: "low",
        signal: controller.signal,
      },
    );

    const rawText = response.content
      .filter((c): c is TextContent => c.type === "text")
      .map((c) => c.text)
      .join("\n")
      .trim();

    if (!rawText || response.stopReason === "error") {
      throw new Error(response.errorMessage || "Empty VLM critic response");
    }

    const parsed = parseVisualCritiqueJson(
      rawText,
      deterministic,
      threshold,
      runtime.model.id,
      Date.now() - startedAt,
      { hasReference: Boolean(refBlock) },
    );
    const usage = response.usage;
    if (usage) {
      const inp = Number(usage.input || 0);
      const out = Number(usage.output || 0);
      parsed.tokenUsage = {
        input: inp,
        output: out,
        total: Number(usage.totalTokens || inp + out),
      };
    }
    return parsed;
  } catch (err) {
    const pass = deterministic.hardIssues.length === 0 && deterministic.scores.overall >= threshold;
    return {
      mode: "deterministic_fallback",
      model: runtime.model.id,
      pass,
      threshold,
      scores: deterministic.scores,
      summary: `Deterministic QA (${deterministic.scores.overall}/100; VLM critic skipped: ${err instanceof Error ? err.message : String(err)}).`,
      issues: [...deterministic.hardIssues, ...deterministic.softIssues],
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timer);
  }
}
