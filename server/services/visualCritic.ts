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

export type ViewMatchLevel = "high" | "medium" | "low" | "na";

export type ReferenceViewKind = "turnaround-4view" | "single-view";

export type VerificationStatus = "verified" | "unverified";

export function resolveReferenceViewKind(
  asset?: { provider?: string; title?: string; tags?: string[] } | null,
): ReferenceViewKind {
  if (!asset) return "single-view";
  if (asset.provider === "image-llm") return "turnaround-4view";
  const text = `${asset.title || ""} ${(asset.tags || []).join(" ")}`.toLowerCase();
  if (/(4-view|four-view|turnaround|orthographic|四视图|三视图)/.test(text)) {
    return "turnaround-4view";
  }
  return "single-view";
}

export interface ReferenceConsistencyReport {
  hasReference: boolean;
  referenceKind?: ReferenceViewKind;
  hasBackView?: boolean;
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
  verificationStatus?: VerificationStatus;
  unverifiedReason?: string;
  referenceKind?: ReferenceViewKind;
  hasBackView?: boolean;
  referenceThreshold?: number;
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

function parseFiniteScore(value: unknown): number | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return undefined;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function parseViewMatchLevel(
  value: unknown,
  fallbackScore: number,
  allowNaDefault = false,
): ViewMatchLevel {
  const s = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (s === "high" || s === "medium" || s === "low") return s;
  if (s === "na" || s === "n/a" || s === "none" || s === "unknown") return "na";
  if (allowNaDefault) return "na";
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
  options?: {
    hasReference?: boolean;
    referenceKind?: ReferenceViewKind;
    hasBackView?: boolean;
    referenceConsistencyThreshold?: number;
  },
): VisualCritiqueResult {
  const hasReference = Boolean(options?.hasReference);
  const referenceKind: ReferenceViewKind = options?.referenceKind || "turnaround-4view";
  const hasBackView = options?.hasBackView ?? true;
  const refThreshold =
    typeof options?.referenceConsistencyThreshold === "number" &&
    Number.isFinite(options.referenceConsistencyThreshold)
      ? Math.max(0, Math.min(95, Math.round(options.referenceConsistencyThreshold)))
      : 50;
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
    if (hasReference) {
      const reason = "VLM 评审输出无法解析，参考图一致性未完成校验。";
      return {
        mode: "deterministic_fallback",
        verificationStatus: "unverified",
        unverifiedReason: reason,
        referenceKind,
        hasBackView,
        model: modelId,
        pass: false,
        threshold,
        scores: deterministic.scores,
        summary: `⚠ 参考图一致性未校验（VLM 输出无法解析；几何规则分 ${deterministic.scores.overall}/100）。`,
        issues: [...new Set([...combinedIssues, reason])],
        elapsedMs,
      };
    }
    const pass = deterministic.hardIssues.length === 0 && deterministic.scores.overall >= threshold;
    return {
      mode: "deterministic_fallback",
      verificationStatus: "verified",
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

  const parsedRefScore = parseFiniteScore(
    rawScores.referenceConsistency ?? rawRefComp.consistencyScore,
  );
  // Strict rule (P1): NEVER fabricate referenceConsistency from standalone silhouette/proportion/palette averages!
  const missingRefScore = hasReference && parsedRefScore === undefined;
  const referenceConsistency = parsedRefScore;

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

  const isSingleViewRef = referenceKind === "single-view";
  const referenceComparison: ReferenceConsistencyReport | undefined =
    referenceConsistency !== undefined
      ? {
          hasReference: true,
          referenceKind,
          hasBackView,
          consistencyScore: referenceConsistency,
          frontMatch: parseViewMatchLevel(rawRefComp.frontMatch, referenceConsistency, isSingleViewRef),
          sideMatch: parseViewMatchLevel(rawRefComp.sideMatch, referenceConsistency, isSingleViewRef),
          backMatch: !hasBackView
            ? "na"
            : parseViewMatchLevel(rawRefComp.backMatch, referenceConsistency, isSingleViewRef),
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
    .map((m) => `[${isSingleViewRef ? "Reference Consistency" : "4-View Consistency"}] ${m}`);

  const missingRefIssues = missingRefScore
    ? ["VLM 评审未返回有效的 referenceConsistency 一致性分数，请重新校验。"]
    : [];

  const mergedIssues = [
    ...new Set([...deterministic.hardIssues, ...missingRefIssues, ...vlmIssues, ...refDiffIssues]),
  ].slice(0, 10);
  if (deterministic.hardIssues.length > 0 && overall >= threshold) {
    overall = Math.max(0, threshold - 10);
  }

  const refGateOk = missingRefScore
    ? false
    : referenceConsistency === undefined || refThreshold <= 0
      ? true
      : referenceConsistency >= refThreshold &&
        !(mismatchedFeatures.length >= 2 && referenceConsistency < Math.max(refThreshold + 10, threshold));

  const explicitPass = typeof parsed.pass === "boolean" ? parsed.pass : overall >= threshold;
  const pass =
    deterministic.hardIssues.length === 0 &&
    overall >= threshold &&
    explicitPass &&
    refGateOk &&
    // Never pass if any single critical dimension is severely broken (< 50)
    silhouette >= 50 &&
    grounding >= 50;

  const verificationStatus: VerificationStatus = missingRefScore ? "unverified" : "verified";
  const unverifiedReason = missingRefScore
    ? "VLM 未返回有效的参考图一致性分数（已禁止用独立造型分替代）"
    : undefined;

  const summary = missingRefScore
    ? `⚠ 参考图一致性未校验（VLM 漏返回一致性分数；独立造型分 ${overall}/100）。`
    : typeof parsed.summary === "string" && parsed.summary.trim()
      ? parsed.summary.trim().slice(0, 260)
      : pass
        ? `Independent visual critic passed (${overall}/100${referenceConsistency !== undefined ? ` · reference consistency ${referenceConsistency}/100` : ""}).`
        : `Independent visual critic requested refinement (${overall}/100 < ${threshold}${referenceConsistency !== undefined ? ` · reference consistency ${referenceConsistency}/100` : ""}).`;

  return {
    mode: "vlm",
    verificationStatus,
    ...(unverifiedReason ? { unverifiedReason } : {}),
    ...(hasReference ? { referenceKind, hasBackView, referenceThreshold: refThreshold } : {}),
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

const MAX_CRITIC_IMAGE_BYTES = 5 * 1024 * 1024;

function readImageAsBase64BlockWithReason(
  filePath: string,
): { block: ImageContent | null; reason?: string } {
  try {
    if (!fs.existsSync(filePath)) return { block: null, reason: "图片文件不存在" };
    const stat = fs.statSync(filePath);
    if (stat.size < 64) return { block: null, reason: "图片文件为空或损坏" };
    if (stat.size > MAX_CRITIC_IMAGE_BYTES) {
      return {
        block: null,
        reason: `图片体积 ${(stat.size / (1024 * 1024)).toFixed(1)}MB 超过 5MB 上限`,
      };
    }
    const buf = fs.readFileSync(filePath);
    const ext = path.extname(filePath).toLowerCase();
    const mimeType =
      ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";
    return {
      block: {
        type: "image",
        data: buf.toString("base64"),
        mimeType,
      },
    };
  } catch (err) {
    return {
      block: null,
      reason: `图片读取失败: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Independent VLM Visual Critic Stage:
 * Evaluates the rendered 4-view `preview.png`, optional orthographic back view `preview_back.png`,
 * and optional reference sheet `ref_thumb.*` in a completely separate LLM call from the authoring session.
 * When a reference image is provided, fallback/unavailability NEVER yields `pass: true` — it returns
 * `verificationStatus: "unverified"` so unverified consistency can never silently pass a quality gate.
 */
export async function runIndependentVisualCritique(options: {
  config: SaasConfig;
  prompt: string;
  archetype: ModelArchetype;
  compileResult: ScultaCompileResult | null;
  previewPngPath?: string;
  previewBackPngPath?: string;
  parentPreviewPngPath?: string;
  referenceThumbPath?: string;
  referenceKind?: ReferenceViewKind;
  referenceConsistencyThreshold?: number;
  editInstruction?: string;
  preservedFeatures?: string[];
  timeoutMs?: number;
}): Promise<VisualCritiqueResult> {
  const startedAt = Date.now();
  const threshold = options.config.visualCriticThreshold ?? 75;
  const refThreshold =
    typeof options.referenceConsistencyThreshold === "number" &&
    Number.isFinite(options.referenceConsistencyThreshold)
      ? Math.max(0, Math.min(95, Math.round(options.referenceConsistencyThreshold)))
      : options.config.referenceConsistencyThreshold ?? 50;
  const deterministic = buildDeterministicCritique(options.compileResult, threshold);
  const wantsReferenceCheck = Boolean(options.referenceThumbPath);
  const referenceKind: ReferenceViewKind = options.referenceKind || "turnaround-4view";

  const makeUnverifiedReferenceResult = (
    reason: string,
    modelId?: string,
  ): VisualCritiqueResult => ({
    mode: "deterministic_fallback",
    verificationStatus: "unverified",
    unverifiedReason: reason,
    referenceKind,
    model: modelId,
    pass: false,
    threshold,
    scores: deterministic.scores,
    summary: `⚠ 参考图一致性未校验（${reason}；独立几何规则分 ${deterministic.scores.overall}/100）。`,
    issues: [...new Set([...deterministic.hardIssues, ...deterministic.softIssues, `参考图一致性未校验：${reason}`])],
    elapsedMs: Date.now() - startedAt,
  });

  // If deterministic build failed outright, skip burning a VLM call — author must fix syntax/watertightness first
  if (!options.compileResult || !options.compileResult.ok) {
    return {
      mode: "deterministic_fallback",
      verificationStatus: wantsReferenceCheck ? "unverified" : "verified",
      ...(wantsReferenceCheck ? { unverifiedReason: "模型编译未通过，尚未进入视觉一致性校验", referenceKind } : {}),
      pass: false,
      threshold,
      scores: deterministic.scores,
      summary: deterministic.hardIssues[0] || "Compilation failed before visual critique.",
      issues: deterministic.hardIssues,
      elapsedMs: Date.now() - startedAt,
    };
  }

  const runtime = resolveLlmRuntimeForRole(options.config, "critic");
  const previewRead = options.previewPngPath
    ? readImageAsBase64BlockWithReason(options.previewPngPath)
    : { block: null, reason: "缺少 3D 预览图 preview.png" };
  const previewBlock = previewRead.block;

  if (!runtime.model || !runtime.summary.supportsVision || !previewBlock) {
    if (wantsReferenceCheck) {
      const reason = !runtime.model
        ? "未配置视觉评审模型 (CRITIC_LLM / LLM_MODEL)"
        : !runtime.summary.supportsVision
          ? `模型 ${runtime.model.id} 不支持图像视觉输入`
          : previewRead.reason || "缺少 3D 预览图";
      return makeUnverifiedReferenceResult(reason, runtime.model?.id);
    }
    const pass = deterministic.hardIssues.length === 0 && deterministic.scores.overall >= threshold;
    return {
      mode: "deterministic_fallback",
      verificationStatus: "verified",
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
    if (wantsReferenceCheck) {
      return makeUnverifiedReferenceResult("视觉评审模型缺少 API Key", runtime.model.id);
    }
    const pass = deterministic.hardIssues.length === 0 && deterministic.scores.overall >= threshold;
    return {
      mode: "deterministic_fallback",
      verificationStatus: "verified",
      model: runtime.model.id,
      pass,
      threshold,
      scores: deterministic.scores,
      summary: `Deterministic QA (${deterministic.scores.overall}/100; no API key for VLM critic).`,
      issues: [...deterministic.hardIssues, ...deterministic.softIssues],
      elapsedMs: Date.now() - startedAt,
    };
  }

  const refRead = options.referenceThumbPath
    ? readImageAsBase64BlockWithReason(options.referenceThumbPath)
    : { block: null };
  if (wantsReferenceCheck && !refRead.block) {
    return makeUnverifiedReferenceResult(
      `参考图读取失败（${refRead.reason || "无法加载"}）`,
      runtime.model.id,
    );
  }
  const refBlock = refRead.block;
  const backBlock = options.previewBackPngPath
    ? readImageAsBase64BlockWithReason(options.previewBackPngPath).block
    : null;
  // Load parent preview EVEN WHEN `refBlock` is present so edit/refine VLM audits can catch before/after regressions!
  const parentBlock =
    options.parentPreviewPngPath &&
    path.resolve(options.parentPreviewPngPath) !== path.resolve(options.previewPngPath || "")
      ? readImageAsBase64BlockWithReason(options.parentPreviewPngPath).block
      : null;

  const isFourViewRef = referenceKind === "turnaround-4view";
  const hasBackView = Boolean(backBlock);
  const preservedFeatures = (options.preservedFeatures || [])
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 10);

  // Assign deterministic 1-based image indices so system & user prompts reference exact images
  const imageSlots: Array<{ label: string; block: ImageContent }> = [];
  let refIdx = 0;
  let parentIdx = 0;
  let previewIdx = 0;
  let backIdx = 0;
  if (refBlock) {
    imageSlots.push({
      label: isFourViewRef
        ? "ORIGINAL 4-VIEW REFERENCE TURNAROUND SHEET (Front / Side / Back)"
        : "SINGLE-ANGLE REFERENCE IMAGE",
      block: refBlock,
    });
    refIdx = imageSlots.length;
  }
  if (parentBlock) {
    imageSlots.push({
      label: "PREVIOUS VERSION (BEFORE) 3D 4-VIEW PREVIEW",
      block: parentBlock,
    });
    parentIdx = imageSlots.length;
  }
  imageSlots.push({
    label: parentBlock
      ? "NEW EDITED VERSION (AFTER) COMPILED 3D 4-VIEW PREVIEW (Front F / Right R / Top T / Isometric ISO)"
      : "COMPILED 3D MODEL 4-VIEW PREVIEW (Front F / Right R / Top T / Isometric ISO)",
    block: previewBlock,
  });
  previewIdx = imageSlots.length;
  if (backBlock) {
    imageSlots.push({
      label: parentBlock
        ? "NEW EDITED VERSION (AFTER) COMPILED 3D ORTHOGRAPHIC BACK VIEW"
        : "COMPILED 3D MODEL ORTHOGRAPHIC BACK VIEW",
      block: backBlock,
    });
    backIdx = imageSlots.length;
  }
  const imageManifest = imageSlots.map((slot, i) => `Image ${i + 1} = ${slot.label}`).join("; ");

  const systemPrompt = [
    "You are an INDEPENDENT 3D Toy / Designer Maquette Art Director & QA Critic (NOT the model author).",
    "Your job is to objectively critique the rendered 3D orthographic views against the user's request and target archetype.",
    `IMAGE MANIFEST: ${imageManifest}.`,
    "SCULTA 0.5.1 ENGINE CAPABILITY BOUNDARY (CRITICAL — READ CAREFULLY): The 3D model is authored in Sculta 0.5.1, a pure procedural SDF/polyhedral/sweep/revolve/relief CAD engine with NO bitmap sculpting brushes. Therefore:",
    "- NEVER ask for hundreds of tiny micro-etched fur/feather hair strands or dense repetitive instanced scale tiles! Asking for surface feather textures forces the author to paste ugly floating 'washboard' scale grids onto the chest.",
    "- If the model currently has an ugly floating repetitive grid of tiny scales/feathers/tiles, EXPLICITLY instruct the author to DELETE it and represent body contours with clean sculpted `revolve` / `smooth_add` / `smooth_cut` clay blends, conformal `map_surface` raised reliefs, and `vcolor(..., ao=0.28)` crevice shading instead.",
    "- Focus your critique and `issues` STRICTLY on what Sculta 0.5.1 excels at: sculpted silhouette & head-to-body proportions, clay-blended facial features & anatomy (`smooth_add`/`smooth_cut`), posture alignment (folded vs spread wings), distinct large layered wing/crest/tail/outfit volumes (`sweep(..., scales=..., cap=\"round_tip\")`) positioned cleanly OUTSIDE the torso (never buried inside the torso!), conformal curved reliefs (`map_surface`) for emblems/armor/collars, grounded claws/feet with zero floating gaps, and accurate color blocking.",
    "Be honest and constructive, NOT lenient: penalize disconnected floating parts, wings buried inside the torso, raw unblended sphere/cylinder snowman stacks, wrong species posture, missing iconic features, backwards facing orientation (front must face viewer in F view), or ungrounded floating feet.",
    ...(refBlock && isFourViewRef
      ? [
          `4-VIEW REFERENCE CONSISTENCY AUDIT MODE (CRITICAL): Compare Image ${refIdx} (ORIGINAL 4-VIEW REFERENCE) directly against Image ${previewIdx} (COMPILED 3D 4-VIEW F/R/T/ISO)${hasBackView ? ` and Image ${backIdx} (COMPILED 3D BACK VIEW)` : ""}.`,
          "Perform a strict panel-by-panel orthographic consistency comparison:",
          `1) Front View (Image ${refIdx} Front vs Image ${previewIdx} F): head/ear shape, face markings, torso silhouette, jacket/outfit/collar/buttons, headwear/goggles, leg stance.`,
          `2) Side Profile (Image ${refIdx} Side vs Image ${previewIdx} R): snout protrusion, back curvature, sleeve/backpack/tail depth, boot/paw profile.`,
          hasBackView
            ? `3) Back View (Image ${refIdx} Back vs Image ${backIdx} Back): hair/jacket back, tail shape & placement, backpack/wings/cape, rear color block transitions.`
            : '3) Back View: NO rear 3D render is provided — set `"backMatch": "na"` and do NOT hallucinate unseen back-side defects or matches.',
          `4) Color & Material fidelity: compare primary/secondary/accent colors directly against Image ${refIdx}.`,
          `Score \`referenceConsistency\` strictly (0-100): < 65 if major clothing/headwear/ears/tail/color blocks from Image ${refIdx} are missing or distorted; >= 80 ONLY when all iconic silhouette, accessory, and color details clearly match Image ${refIdx}.`,
        ]
      : []),
    ...(refBlock && !isFourViewRef
      ? [
          `SINGLE-VIEW REFERENCE CONSISTENCY AUDIT MODE: Image ${refIdx} is a SINGLE-ANGLE REFERENCE IMAGE (NOT a 4-view sheet); compare overall silhouette, species/character proportions, iconic accessories, color blocking, and style fidelity against Image ${previewIdx}${hasBackView ? ` and Image ${backIdx}` : ""}.`,
          `Do NOT treat Image ${refIdx}'s camera angle as a literal Front view if it shows a 3/4 or side angle.`,
          `For views not explicitly shown in Image ${refIdx} (or if no back render is provided), set the corresponding view match ("frontMatch"/"sideMatch"/"backMatch") to "na" rather than guessing.`,
          `Score \`referenceConsistency\` strictly (0-100) based on visible features in Image ${refIdx}.`,
        ]
      : []),
    ...(parentBlock
      ? [
          `BEFORE/AFTER EDIT REGRESSION AUDIT (CRITICAL): Image ${parentIdx} is the PREVIOUS version (BEFORE) and Image ${previewIdx} is the NEW version (AFTER). Verify TWO things simultaneously: (a) the requested edit/refinement visibly improved or fulfilled the target changes, AND (b) untouched parts or previously working features from Image ${parentIdx} (silhouette, head/face, pedestal, grounding, intact limbs/colors) did NOT regress or break! Flag any before->after regression explicitly in \`issues\`${refBlock ? " and `mismatchedFeatures`" : ""}.`,
        ]
      : []),
    ...(options.editInstruction
      ? [
          `USER EDIT OVERRIDES REFERENCE (CRITICAL): The user explicitly requested an incremental edit: "${options.editInstruction}". Wherever this edit intentionally changes, adds, or removes something compared to the original reference image (e.g. removing a pedestal, changing colors, adding a hat/accessory), OBEY THE USER EDIT AS HIGHEST AUTHORITY — do NOT penalize \`referenceConsistency\`, do NOT flag the intentional change as a mismatch, and IGNORE any \`preservedFeatures\` item that conflicts with the user edit! Only penalize if the edit was NOT executed or if unrelated parts regressed.`,
        ]
      : []),
    ...(preservedFeatures.length > 0
      ? [
          `PREVIOUSLY MATCHED FEATURES TO PROTECT (except any item superseded by the User Edit Instruction): The previous version already matched these features — check Image ${previewIdx}${hasBackView ? ` & Image ${backIdx}` : ""} and penalize/report any unintended regression: ${preservedFeatures.join("; ")}.`,
        ]
      : []),
    "CONCISENESS BUDGET: Keep `matchedFeatures`, `mismatchedFeatures`, and `issues` concise (at most 5 items per array, <= 40 characters per item) so the JSON response is compact and never truncated.",
    "Return ONLY valid JSON (no markdown fence, no extra prose) matching this exact schema:",
    refBlock
      ? '{"silhouette":0-100,"proportion":0-100,"partSeparation":0-100,"grounding":0-100,"palette":0-100,"referenceConsistency":0-100,"frontMatch":"high|medium|low|na","sideMatch":"high|medium|low|na","backMatch":"high|medium|low|na","matchedFeatures":["brief Chinese/English matched detail"],"mismatchedFeatures":["brief concrete mismatch vs reference"],"pass":true|false,"summary":"1 concise Chinese sentence summarizing quality & reference consistency","issues":["concrete actionable Sculta geometry/color fix to match reference"]}'
      : '{"silhouette":0-100,"proportion":0-100,"partSeparation":0-100,"grounding":0-100,"palette":0-100,"pass":true|false,"summary":"1 concise sentence","issues":["concrete actionable Sculta geometry/color fix 1", "..."]}',
    `Set "pass": true ONLY when the model clearly satisfies the request${refBlock ? " AND matches the reference image (referenceConsistency >= " + refThreshold + ")" : ""} with no glaring structural/posture defects and overall quality >= ${threshold}/100. If pass is true, keep issues empty or minor.`,
  ].join("\n");

  const userContent: Array<TextContent | ImageContent> = [
    {
      type: "text",
      text: [
        `Target Archetype: ${options.archetype.toUpperCase()}`,
        `User Request: ${options.prompt}`,
        ...(options.editInstruction ? [`Incremental Edit Instruction: ${options.editInstruction}`] : []),
        ...(preservedFeatures.length > 0
          ? [`Previously Matched Features (MUST remain intact): ${preservedFeatures.join(" | ")}`]
          : []),
        `Geometry Telemetry: checkedParts=${options.compileResult.watertight.checkedParts}, distinctMaterials=${options.compileResult.quality.distinctMaterials}, jointCount=${options.compileResult.jointCount}, rigQa=${options.compileResult.rigQa.score}/100, minZ=${options.compileResult.quality.bounds?.minZ ?? 0}`,
        ...(options.compileResult.quality.partBoundsSummary?.length
          ? [
              `Part BBoxes (Sculta Z-up, front=-Y): ${options.compileResult.quality.partBoundsSummary.slice(0, 10).join(" | ")}`,
            ]
          : []),
        ...(deterministic.hardIssues.length > 0
          ? [`Hard Deterministic Findings: ${deterministic.hardIssues.join(" | ")}`]
          : []),
        `Attached Images: ${imageManifest}. Inspect every attached image carefully before scoring.`,
      ].join("\n"),
    },
    ...imageSlots.map((slot) => slot.block),
  ];

  const controller = new AbortController();
  const timeoutMs = Math.min(45_000, Math.max(10_000, options.timeoutMs ?? 35_000));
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
        maxTokens: 1800,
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
      {
        hasReference: Boolean(refBlock),
        referenceKind,
        hasBackView,
        referenceConsistencyThreshold: refThreshold,
      },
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
    const errMsg = err instanceof Error ? err.message : String(err);
    if (wantsReferenceCheck) {
      return makeUnverifiedReferenceResult(`VLM 调用异常或超时 (${errMsg})`, runtime.model.id);
    }
    const pass = deterministic.hardIssues.length === 0 && deterministic.scores.overall >= threshold;
    return {
      mode: "deterministic_fallback",
      verificationStatus: "verified",
      model: runtime.model.id,
      pass,
      threshold,
      scores: deterministic.scores,
      summary: `Deterministic QA (${deterministic.scores.overall}/100; VLM critic skipped: ${errMsg}).`,
      issues: [...deterministic.hardIssues, ...deterministic.softIssues],
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timer);
  }
}
