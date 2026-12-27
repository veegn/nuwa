import fs from "node:fs";
import path from "node:path";
import { Type } from "typebox";
import {
  createAgentSession,
  DefaultResourceLoader,
  defineTool,
  getAgentDir,
  SessionManager,
} from "@mariozechner/pi-coding-agent";
import {
  compileScultaInJobDir,
  getScultaSpecBundle,
  getScultaSpecTopic,
  type ParentGeometryAnchors,
  type ScultaCompileResult,
} from "./scultaCompiler.js";
import {
  readArchetypeTemplateSource,
  routeArchetypeFromPrompt,
  type ArchetypeRoute,
  type ModelArchetype,
} from "./archetypeRouter.js";
import {
  getLlmRolesSummary,
  resolveLlmRuntimeForRole,
  type ResolvedLlmSummary,
} from "./llmConfig.js";
import { applyRigAutoPatch } from "./rigQaValidator.js";
import type { LlmRole } from "../config.js";
import {
  prepareReferenceInJobDir,
  type CcReferenceAsset,
  type PreparedReferenceFiles,
  type RemixMode,
} from "./referenceSearch.js";
import { generateTurnaroundReference, resolveImageLlmEndpoint } from "./turnaroundGenerator.js";
import { inspectGlbBounds, mergeBaseAndAddonsGlb, type GlbBoundsReport } from "./glbKitbasher.js";
import {
  runStagePipeline,
  type JobStageRecord,
  type PipelineStageDefinition,
  type PipelineStageId,
} from "./modelingPipeline.js";
import {
  resolveReferenceViewKind,
  runIndependentVisualCritique,
  type TokenUsageBucket,
  type VisualCritiqueResult,
} from "./visualCritic.js";
import type { SaasConfig } from "../config.js";

export interface JobTokenUsageSummary {
  author: TokenUsageBucket;
  critic: TokenUsageBucket;
  orchestrator?: TokenUsageBucket;
  totalInput: number;
  totalOutput: number;
  totalTokens: number;
}

export interface SnapshotCandidate {
  iteration: number;
  snapshotDir: string;
  watertight: boolean;
  rigOk: boolean;
  rigScore: number;
  visualScore: number;
  compositeScore: number;
  compileResult: ScultaCompileResult;
  visualCritique?: VisualCritiqueResult;
}

/**
 * Pure Best-of-N selector (exported for unit testing):
 * Always prefers watertight builds, then highest composite score (`visual * 0.65 + rig * 0.35 + rigOkBonus`).
 */
export function selectBestSnapshot<
  T extends { watertight: boolean; rigOk: boolean; rigScore: number; visualScore: number; compositeScore: number; iteration: number },
>(candidates: T[]): T | null {
  const valid = candidates.filter((c) => c.watertight);
  if (valid.length === 0) return null;
  return [...valid].sort((a, b) => {
    if (b.compositeScore !== a.compositeScore) return b.compositeScore - a.compositeScore;
    if (a.rigOk !== b.rigOk) return a.rigOk ? -1 : 1;
    return b.iteration - a.iteration;
  })[0];
}

export function computeCompositeQualityScore(
  visualScore: number,
  rigScore: number,
  rigOk: boolean,
): number {
  return Math.round(visualScore * 0.65 + rigScore * 0.35 + (rigOk ? 8 : 0));
}

export interface PiEditContext {
  parentJobId: string;
  parentName: string;
  parentVersion: number;
  nextVersion: number;
  parentPrompt?: string;
  parentPreviewFilename?: string;
  preservedKitbashGlbPath?: string;
  parentMatchedFeatures?: string[];
  parentGeometryAnchors?: ParentGeometryAnchors;
  parentScoreSummary?: {
    overall?: number;
    referenceConsistency?: number;
    rigScore?: number;
  };
}

export interface StageHitlCheckpoint {
  kind: "plan_confirm" | "visual_qa";
  title: string;
  message: string;
  createdAt: string;
  plan?: {
    archetype: ModelArchetype;
    templateLabel: string;
    checklist: string[];
    prompt: string;
    candidates: CcReferenceAsset[];
    selectedReferenceId: string | null;
    remixMode: RemixMode;
  };
  visualQa?: {
    iteration: number;
    previewUrl: string;
    modelUrl: string;
    rigUrl?: string;
    referenceThumbUrl?: string;
    visualCritique?: VisualCritiqueResult;
    checkedParts: number;
    jointCount: number;
    warnings: string[];
  };
}

export interface PiAgentRunOptions {
  jobId?: string;
  jobDir: string;
  jobName: string;
  prompt: string;
  baseScultaSource?: string;
  editContext?: PiEditContext;
  archetypeOverride?: ModelArchetype;
  pauseForPlanConfirm?: boolean;
  pauseForHumanVisualQa?: boolean;
  referenceAsset?: CcReferenceAsset;
  autoSearchReference?: boolean;
  remixMode?: RemixMode;
  referenceConsistencyThreshold?: number;
  existingStages?: JobStageRecord[];
  config: SaasConfig;
  abortSignal?: AbortSignal;
  internalRenderToken?: string;
  tenantId?: string;
  onStagesUpdate?: (stages: JobStageRecord[]) => void;
  onProgress: (stage: string, message: string, data?: Record<string, unknown>) => void;
  onStream?: (
    kind: "code" | "thought" | "status",
    content: string,
    parts?: string[],
    fullCode?: string,
  ) => void;
}

export interface PiAgentRunResult {
  ok: boolean;
  cancelled?: boolean;
  waitingForCheckpoint?: boolean;
  pausedStageId?: PipelineStageId;
  checkpoint?: StageHitlCheckpoint;
  waitingForVisualQa?: boolean;
  stages: JobStageRecord[];
  compileResult: ScultaCompileResult | null;
  visualCritique?: VisualCritiqueResult;
  bestSnapshotRestored?: { iteration: number; compositeScore: number };
  rigAutoPatched?: string[];
  tokenUsage?: JobTokenUsageSummary;
  referenceUsed?: {
    asset: CcReferenceAsset;
    requestedMode: RemixMode;
    effectiveMode: RemixMode;
  };
  summary: string;
  error?: string;
}

const VERIFIED_SCULTA_MINI_EXAMPLE = `
# Verified Sculta-Pipe 0.5.1 Multi-Part Organic & Sculpted Rigging Idioms (compiles cleanly with --scene --strict):
# === Joint & Part Binding Contract (REQUIRED for animated characters, birds, and animals!) ===
# @joint hips 0.00 0.00 0.34
# @joint chest 0.00 0.00 0.54
# @joint head 0.00 -0.14 0.86
# @joint left_shoulder -0.12 0.00 0.60
# @joint right_shoulder 0.12 0.00 0.60
# @joint tail 0.00 0.14 0.44
# @bind perch_base hips
# @bind body chest
# @bind neck head
# @bind head_main head
# @bind beak head
# @bind left_wing left_shoulder
# @bind right_wing right_shoulder
# @bind tail_center tail
units("m")
body = revolve([(0, 0.25), (0.14, 0.35), (0.18, 0.55), (0.12, 0.72), (0, 0.78)], segs=36) | scale(0.85, 1.35, 1.0) | smooth(45) | mat("crimson_body", color=(0.82, 0.16, 0.12), roughness=0.45)
_neck_path = bezier([(0, -0.10, 0.68), (0, -0.22, 0.85), (0, -0.18, 1.02), (0, -0.24, 1.12)], segs=24)
neck = tube(_neck_path, r=0.055) | smooth(45) | mat("flame_orange", color=(0.94, 0.42, 0.14), roughness=0.45)
head_main = sphere(0.085, segs=28, rings=20) | move(0, -0.24, 1.14) | smooth(45) | mat("gold_head", color=(0.96, 0.68, 0.18), roughness=0.4)
beak = cone(0.038, 0.004, 0.11, segs=20) | rot(95, 0, 0) | move(0, -0.32, 1.13) | smooth(40) | mat("gold_beak", color=(0.98, 0.76, 0.22), metallic=0.4, roughness=0.28)
def make_wing(s=1) = sweep([(-0.09, 0), (0, 0.025), (0.09, 0), (0, -0.025)], bezier([(s*0.10, 0.0, 0.60), (s*0.38, 0.04, 0.86), (s*0.68, 0.08, 1.12), (s*0.88, 0.04, 1.24)], segs=20), scale_end=0.18) | smooth(45)
left_wing = make_wing(-1) | mat("flame_wing", color=(0.96, 0.36, 0.12), roughness=0.40)
right_wing = make_wing(1) | mat("flame_wing", color=(0.96, 0.36, 0.12), roughness=0.40)
tail_center = sweep([(-0.045, 0), (0, 0.015), (0.045, 0), (0, -0.015)], bezier([(0, 0.12, 0.45), (0, 0.42, 0.35), (0, 0.62, 0.14), (0, 0.75, 0.04)], segs=24), scale_end=0.15) | smooth(45) | mat("gold_plume", color=(0.98, 0.74, 0.18), metallic=0.35, roughness=0.30)
perch_base = cyl(0.24, 0.08, segs=36) | bevel("top_rim", 0.02, segs=3) | align_z0(0.0) | smooth(40) | mat("obsidian_base", color=(0.16, 0.17, 0.22), roughness=0.65)
`.trim();

/**
 * Inspect current non-sensitive LLM runtime status (for `/api/health` and `/api/v1/meta`).
 */
export function getLlmStatus(config: SaasConfig): ResolvedLlmSummary {
  return resolveLlmRuntimeForRole(config, "author").summary;
}

export function getLlmRolesStatus(config: SaasConfig): Record<LlmRole, ResolvedLlmSummary> {
  return getLlmRolesSummary(config);
}

function extractScultaPartNames(code: string): string[] {
  const parts: string[] = [];
  for (const line of code.split(/\r?\n/)) {
    const m = line.match(/^([a-zA-Z][a-zA-Z0-9_]*)\s*=/);
    if (m && !m[1].startsWith("_")) {
      parts.push(m[1]);
    }
  }
  return [...new Set(parts)].slice(0, 24);
}

function describeToolAction(toolName: string, args: unknown): string {
  const rec = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
  const targetPath = typeof rec.path === "string" ? rec.path : "";
  if (toolName === "read") {
    if (targetPath.includes("parent_preview.png")) return "读取原版四视图：parent_preview.png";
    if (targetPath.includes("preview.png")) return "多模态视觉自检：查看四视图 preview.png";
    if (targetPath.includes("ref_thumb")) return `观察参考图：${targetPath}`;
    return targetPath ? `读取工作区文件：${targetPath}` : "读取工作区文件";
  }
  if (toolName === "write") return `编写 3D 建模脚本：${targetPath || "source.sculta"}`;
  if (toolName === "edit") return `精修纠偏 3D 脚本：${targetPath || "source.sculta"}`;
  if (toolName === "sculta_spec") return `查阅 Sculta 语法手册 (${String(rec.topic || "main")})`;
  if (toolName === "sculta_build_and_qa") return "执行 sculta-3d 水密编译与四视图渲染";
  return `Pi 执行工具：${toolName}`;
}

interface SandboxedPiSessionHandle {
  promptWithTimeout: (text: string) => Promise<void>;
  getSummary: () => string;
  getInspectedLatestPreview: () => boolean;
  dispose: () => void;
}

interface ModelingPipelineContext {
  options: PiAgentRunOptions;
  startedAt: number;
  sourcePath: string;
  route: ArchetypeRoute;
  planCandidates: CcReferenceAsset[];
  selectedRef?: CcReferenceAsset;
  preparedRef: PreparedReferenceFiles | null;
  refBounds: GlbBoundsReport | null;
  effectiveRemixMode: RemixMode;
  kitbashBaseGlbPath?: string;
  latestCompile: ScultaCompileResult | null;
  previewIteration: number;
  visualCritique: VisualCritiqueResult | null;
  critiqueComputedAtCompile: ScultaCompileResult | null;
  snapshots: SnapshotCandidate[];
  bestSnapshotRestored?: { iteration: number; compositeScore: number };
  rigAutoPatched: string[];
  tokenUsage: JobTokenUsageSummary;
  sessionHandle: SandboxedPiSessionHandle | null;
  assistantSummary: string;
  getOrCreateSession: () => Promise<SandboxedPiSessionHandle>;
  resetSession: () => void;
  saveSnapshotIfValid: (label?: string) => void;
  finalizeKitbashIfNeeded: (emitProgress?: boolean) => boolean;
}

const SCULTA_COMPACT_CHEATSHEET = [
  "=== SCULTA-PIPE 0.5.1 COMPACT SCULPTING & SYNTAX GUARD (call `sculta_spec` if you need details) ===",
  "- Coordinate space: Z-up, front = `-Y`, left = `-X`, right = `+X`, floor = `z = 0`, units = meters (`units(\"m\")`).",
  "- Comments: ALWAYS `#`, NEVER `//` (`//` is integer division!). Supports list comprehensions `[e for i in range(n) if c]`, `a if c else b`, and multi-line `+`.",
  "- **Clay & Relief Sculpting (v0.5.1)**:",
  "  • Seamless clay blends / recessed sockets: `| smooth_add(other, r=0.02, voxel_size=0.010)` (`sadd`), `| smooth_cut(other, r=0.018, voxel_size=0.010)` (`scut`), `| smooth_intersect(other, r=0.02)` (guaranteed `WT=ok`; keep `voxel_size >= 0.008` for speed & <200k faces).",
  "  • Conformal curved-surface relief/engraving: `detail | map_surface(target, mode=\"project\"|\"wrap\"|\"radial\", dir=\"front\"|\"top\", offset=-0.004)` then `target | smooth_add(mapped, r=0.004)` (emboss) or `target | cut(mapped)` (engrave).",
  "  • Sculpted silhouettes & hulls: `fillet2d([(x,y,r),...]) | extrude2d(-w/2, w/2, plane=\"xz\"|\"yz\")`, `ellipsoid(rx, ry, rz)`, `capsule(r, h)`, `hull([...])`, `solidify(t)`, `subsurf(levels=1)`.",
  "  • Organic curves & surface texture: `sweep(profile_8pts, nurbs([...], segs=24), scales=[0.4, 1.1, 0.7, 0.12], twist=20, cap=\"round_tip\")`, `deform(\"lattice\"|\"curve\"|\"bend\"|\"taper\"|\"shear\"|\"noise\", ...)` (NOTE: apply `deform(\"noise\")` on clean subdivided meshes like `icosphere(r, subdiv=3)` or BEFORE `smooth_add` to avoid `--strict` self-intersection!).",
  "- Crevice AO & shading: `| vcolor(low=(r,g,b), high=(r,g,b), axis=\"z\", ao=0.26) | mat(\"name\", color=(1,1,1), roughness=0.55)` (ALWAYS `color=(1,1,1)` when `vcolor` is applied).",
  "- NO repetitive floating micro-texture `inst()` grids (>= 16 tiny scales/feathers) — use `smooth_add`/`map_surface`/`vcolor` instead.",
  "- Rigging headers: keep `# @archetype`, `# @joint`, and `# @bind <part_name> <joint>` for EVERY named top-level part; keep left/right movable limbs/wings separate.",
].join("\n");

/**
 * Stage helper: build the structured authoring / incremental-edit prompt.
 */
function buildAuthoringPrompt(
  ctx: ModelingPipelineContext,
  scultaSpecBundle: string,
  goldenTemplateSource?: string,
): string {
  const { editContext, prompt, jobDir } = ctx.options;
  const referenceBlock: string[] = [];

  const diskRefThumbFilename = (() => {
    if (ctx.preparedRef?.thumbFilename) return ctx.preparedRef.thumbFilename;
    for (const ext of ["jpg", "png", "webp"]) {
      if (fs.existsSync(path.join(jobDir, `ref_thumb.${ext}`))) {
        return `ref_thumb.${ext}`;
      }
    }
    return undefined;
  })();

  const refMeta = ctx.preparedRef?.asset || ctx.selectedRef;
  if (ctx.preparedRef || diskRefThumbFilename) {
    if (refMeta) {
      referenceBlock.push(
        "",
        `=== REFERENCE ASSET (${refMeta.license} · ${refMeta.provider}) ===`,
        `Title: ${refMeta.title} | Author: ${refMeta.author} | License: ${refMeta.licenseLabel}`,
        `Attribution: ${refMeta.attribution}`,
      );
    } else {
      referenceBlock.push("", "=== REFERENCE IMAGE IN WORKSPACE ===");
    }
    if (diskRefThumbFilename) {
      referenceBlock.push(
        `Reference Image in workspace: \`${diskRefThumbFilename}\` — CALL \`read("${diskRefThumbFilename}")\` FIRST!`,
      );
    }

    if (ctx.effectiveRemixMode === "kitbash" && ctx.refBounds) {
      const nb = ctx.refBounds.normalizedScultaBbox;
      referenceBlock.push(
        "REMIX MODE: **GLB KITBASH MERGE** (`ref.glb` base geometry WILL BE PRESERVED and merged automatically with your compiled `source.sculta` add-ons!).",
        `Normalized Base GLB Bounding Box in Sculta Z-up space (front=-Y, floor z=0): X=[${nb.minX}..${nb.maxX}] (width=${nb.width}m), Y=[${nb.minY}..${nb.maxY}] (depth=${nb.depth}m), Z=[${nb.minZ}..${nb.maxZ}] (height=${nb.height}m).`,
        "Kitbash instructions:",
        "- Do NOT recreate the base object itself—author ONLY the requested custom remix add-ons/accessories/pedestal/hats/wings/props/decorations in `source.sculta`, positioned cleanly around the normalized base bounding box above so they fit naturally without clipping.",
        `- Example: place hats/crowns near z=${nb.maxZ}, wings/side gear near x=±${Number((nb.width * 0.45).toFixed(3))}, and pedestals aligned at \`align_z0(0.0)\`.`,
      );
    } else {
      referenceBlock.push(
        "REMIX MODE: **4-VIEW / REFERENCE VISUAL REBUILD (SINGLE SOURCE OF TRUTH)** — Inspect ALL views visible in `ref_thumb.*` (Front, Side, Back) FIRST. The reference image's silhouette, wing/limb pose, head-to-body ratio, pedestal shape, crest/tail volume, and color palette OVERRIDE the Golden Template defaults!",
        "- **ANTI-SWALLOWING CHECK**: When placing folded wings, sleeves, armor plates, or accessories beside the torso, verify their X/Y coordinates sit cleanly OUTSIDE the torso half-width so the torso NEVER swallows them (double-check in BOTH `preview.png` and `preview_back.png`).",
        "- **ANTI-STICK CHECK**: NEVER model feathers, wings, crests, tails, ears, or blades with crude 4-point diamond sticks (`[(-w,0),(0,h),(w,0),(0,-h)]`); use smooth 8+ point cambered airfoil/teardrop cross-sections or sculpted `revolve`/`remesh` volumes.",
      );
    }
  }

  const existingEditSource =
    editContext && fs.existsSync(ctx.sourcePath) ? fs.readFileSync(ctx.sourcePath, "utf8") : "";

  if (editContext) {
    const isConsistencyRebuildRequest =
      Boolean(diskRefThumbFilename) &&
      /(一致性|参考图|四视图|重做|重构|太差|偏差|差异|mismatch|consistency|rebuild|align)/i.test(prompt);
    const parentAnchors = editContext.parentGeometryAnchors;
    const parentMatched = (editContext.parentMatchedFeatures || []).filter(Boolean).slice(0, 10);
    const parentScoreBits: string[] = [];
    if (typeof editContext.parentScoreSummary?.overall === "number") {
      parentScoreBits.push(`overall=${editContext.parentScoreSummary.overall}/100`);
    }
    if (typeof editContext.parentScoreSummary?.referenceConsistency === "number") {
      parentScoreBits.push(`refConsistency=${editContext.parentScoreSummary.referenceConsistency}/100`);
    }
    if (typeof editContext.parentScoreSummary?.rigScore === "number") {
      parentScoreBits.push(`rigQA=${editContext.parentScoreSummary.rigScore}/100`);
    }
    const anchorBlock: string[] = [];
    if (
      parentAnchors &&
      (parentAnchors.overallBoundsLine ||
        parentAnchors.partBoundsSummary.length > 0 ||
        parentAnchors.jointAnchors.length > 0)
    ) {
      anchorBlock.push(
        "",
        `=== PARENT v${editContext.parentVersion} GEOMETRY & JOINT ANCHORS (Sculta Z-up, front=-Y, floor=z:0) ===`,
        "Whether you patch via `edit` or rewrite sections via `write`, anchor proportions, grounding (z=0), and rig joint positions to these verified parent coordinates unless the user explicitly asks to rescale/repose them:",
      );
      if (parentAnchors.overallBoundsLine) {
        anchorBlock.push(`- Overall Scene BBox: ${parentAnchors.overallBoundsLine}`);
      }
      if (parentAnchors.partBoundsSummary.length > 0) {
        anchorBlock.push(
          "- Key Part BBoxes:",
          ...parentAnchors.partBoundsSummary.slice(0, 14).map((b) => `  • ${b}`),
        );
      }
      if (parentAnchors.jointAnchors.length > 0) {
        anchorBlock.push(`- Parent Rig Joints: ${parentAnchors.jointAnchors.join(" | ")}`);
      }
    }
    const preserveBlock: string[] =
      parentMatched.length > 0
        ? [
            "",
            `=== ALREADY-MATCHED FEATURES FROM v${editContext.parentVersion} (PRESERVE UNLESS SUPERSEDED BY USER EDIT!) ===`,
            "(CRITICAL OVERRIDE: If any item below conflicts with the User Edit Instruction—e.g. the user asks to remove a pedestal, change color, or change pose—ALWAYS follow the User Edit Instruction and ignore the conflicting item!)",
            ...parentMatched.map((f, i) => `${i + 1}. ${f}`),
          ]
        : [];
    const removesBaseOrPedestal =
      /(去除|删除|去掉|移除|不要|取消|无底座|remove|delete|drop).{0,8}(石座|底座|台座|基座|石头|pedestal|base|stand|rock)/i.test(
        prompt,
      );
    return [
      "You are the Nuwa SaaS 3D Modeling Agent performing a **TARGETED SECONDARY EDIT** on an already-compiled, watertight 3D model.",
      `Editing lineage: \`${editContext.parentName}\` (v${editContext.parentVersion}) -> **v${editContext.nextVersion}**${parentScoreBits.length > 0 ? ` (v${editContext.parentVersion} scores: ${parentScoreBits.join(", ")})` : ""}.`,
      ...(editContext.parentPrompt ? [`Original model description: ${editContext.parentPrompt}`] : []),
      ...referenceBlock,
      ...preserveBlock,
      ...anchorBlock,
      ...(ctx.kitbashBaseGlbPath && ctx.refBounds
        ? [
            "",
            "=== PRESERVED GLB KITBASH BASE (`ref.glb`) ===",
            `Base GLB Bounding Box (Sculta Z-up, front=-Y, floor z=0): X=[${ctx.refBounds.normalizedScultaBbox.minX}..${ctx.refBounds.normalizedScultaBbox.maxX}], Y=[${ctx.refBounds.normalizedScultaBbox.minY}..${ctx.refBounds.normalizedScultaBbox.maxY}], Z=[${ctx.refBounds.normalizedScultaBbox.minZ}..${ctx.refBounds.normalizedScultaBbox.maxZ}].`,
            "Remember: `source.sculta` contains ONLY the parametric add-ons merged onto `ref.glb` automatically after compile.",
          ]
        : []),
      "",
      `=== CURRENT v${editContext.parentVersion} \`source.sculta\` (COMPLETE FILE INLINE — DO NOT CALL \`read("source.sculta")\`!) ===`,
      "```sculta",
      existingEditSource,
      "```",
      "",
      isConsistencyRebuildRequest
        ? "=== REFERENCE CONSISTENCY REBUILD RULES (MUST FOLLOW) ==="
        : "=== STRICT INCREMENTAL EDIT RULES (MUST FOLLOW) ===",
      ...(diskRefThumbFilename
        ? [
            `0. FIRST call \`read("${diskRefThumbFilename}")\`${editContext.parentPreviewFilename ? ` (and optionally \`read("${editContext.parentPreviewFilename}")\` to inspect v${editContext.parentVersion} BEFORE state)` : ""} to inspect the reference image side-by-side with the current geometry (DO NOT waste a turn calling \`read("source.sculta")\` — it is already above).`,
          ]
        : [
            `0. ${editContext.parentPreviewFilename ? `Optional: call \`read("${editContext.parentPreviewFilename}")\` to inspect v${editContext.parentVersion} BEFORE state. ` : ""}DO NOT call \`read("source.sculta")\` — the complete file is already provided above.`,
          ]),
      isConsistencyRebuildRequest
        ? "1. **STRUCTURAL REBUILD AUTHORIZED (PROTECT MATCHED FEATURES)**: The user explicitly flagged poor reference consistency. Do NOT timidly nudge a few numbers on crude sphere/stick primitives! Reshape defective core silhouettes (use `revolve` + `smooth_add`/`smooth_cut` for sculpted bodies, smooth 8-point sculpted profiles with `sweep(..., scales=[...], cap=\"round_tip\")` for wings/crests/tails, ensure wings/accessories sit OUTSIDE the torso X/Y bounding box and are clearly visible from Front, Side, and Back, NEVER paste repetitive tiny `inst()` scales/feathers to fake surface texture, and seat feet/claws firmly onto the perch/floor) while preserving any already-matched features and grounded coordinates above."
        : "1. **HONOR USER EDIT & PRESERVE UNTOUCHED QUALITY**: Execute the User Edit Instruction completely (it ALWAYS overrides any conflicting reference/parent detail), while preserving ALL non-conflicting matched features, untouched body proportions, grounding (`z = 0`), and material quality.",
      ...(removesBaseOrPedestal
        ? [
            "1b. **PEDESTAL REMOVAL GROUNDING RULE (CRITICAL)**: Delete the pedestal/base part completely AND shift ALL remaining body/head/wing/tail/leg parts and `# @joint` Z coordinates down by the exact pedestal height (e.g. `dz = -pedestal_top_z`) so the feet/claws rest cleanly on `z = 0` (`minZ == 0.000`, zero floating gap, zero underground clipping)! NEVER leave the pedestal in the script just to keep `minZ = 0`.",
          ]
        : []),
      "2. **PRESERVE & EXTEND RIGGING**: Keep existing `# @archetype`, `# @joint`, and `# @bind` lines intact. Whenever you add a new named part, add a matching `# @bind <part_name> <nearest_joint>` comment.",
      "3. **VALID SCULTA 0.5.1 SYNTAX**: Use `#` comments (never `//`), leverage `smooth_add`/`smooth_cut`, `map_surface`, `fillet2d`+`extrude2d(..., plane=\"xz\"|\"yz\")`, `ellipsoid`, `capsule`, `hull`, and `sweep(..., scales=[...], cap=\"round_tip\")` where helpful, and keep movable left/right limbs/ears/wings as separate named parts.",
      "4. Call `sculta_build_and_qa` to compile and verify `WT=ok NM=0 B=0` and zero `severeWarnings`.",
      `5. Call \`read("preview.png")\` (and \`read("preview_back.png")\` if present) to visually verify the NEW v${editContext.nextVersion} views (Front/Right/Top/ISO/Back) and confirm ZERO regression vs v${editContext.parentVersion}.`,
      "6. End your final reply with `QA_VERDICT: PASS` ONLY if `preview.png` genuinely matches the request and reference with zero glaring defects; otherwise state remaining gaps honestly and end with `QA_VERDICT: NEEDS_REFINEMENT`.",
      "",
      SCULTA_COMPACT_CHEATSHEET,
      "",
      `User Edit Instruction (v${editContext.parentVersion} -> v${editContext.nextVersion}): ${prompt}`,
    ].join("\n");
  }

  return [
    "You are the Nuwa SaaS 3D Modeling Agent inside an isolated job workspace.",
    `Detected Target Archetype: **${ctx.route.archetype.toUpperCase()}** (${ctx.route.templateLabel}).`,
    ...referenceBlock,
    "",
    "=== ARCHETYPE-SPECIFIC RULES (MUST FOLLOW) ===",
    ...ctx.route.adaptationChecklist.map((line, i) => `${i + 1}. ${line}`),
    "",
    ...(ctx.effectiveRemixMode === "kitbash" && ctx.refBounds
      ? []
      : [
          "=== GOLDEN TEMPLATE (100% COMPILE-VERIFIED & VISUALLY QA'D — ADAPT THIS STRUCTURE!) ===",
          "Start from the proven proportions, helper functions, curves, grounding (z=0), and # @archetype / # @joint / # @bind structure below, and thoughtfully customize silhouette, species anatomy, details, and 4-6 color materials to fulfill the user's request authentically:",
          "```sculta",
          goldenTemplateSource || VERIFIED_SCULTA_MINI_EXAMPLE,
          "```",
          "",
        ]),
    "=== SCULTA 0.5.1 ORGANIC SCULPTING, RELIEF & CRAFTSMANSHIP RULES (ANTI-PRIMITIVE QUALITY BAR) ===",
    "- **NEVER stack raw spheres & cylinders!** Sculpt organic anatomy (cranium + cheeks + brow ridges + recessed eye sockets, chest + waist + haunch, muzzle + nose) with C¹ SDF smooth booleans **`| smooth_add(part, r=0.02, voxel_size=0.010)`** (`sadd`) and **`| smooth_cut(socket, r=0.018, voxel_size=0.010)`** (`scut`), or `revolve([...])` / `hull([...])` / orthogonal `extrude2d(..., plane=\"xz\") | intersect(extrude2d(..., plane=\"yz\"))`.",
    "- **Conformal surface reliefs & engravings (`map_surface`)**: For curved emblems, armor trim, collars, vents, belts, runes, or `text3d(...)`, build flat 2D/3D detail and project/wrap it conformally onto the curved body with `detail | map_surface(target, mode=\"project\"|\"wrap\"|\"radial\", dir=\"front\", offset=-0.004)`, then `smooth_add` (raised relief) or `cut` (engraving).",
    "- **Expressive variable-scale curves & FFD**: Use `sweep(profile_8pts, nurbs([...], segs=24), scales=[0.4, 1.15, 0.85, 0.12], twist=20, cap=\"round_tip\")` for dynamic wings, crests, hair locks, horns, scarves, and tails; use `deform(\"bend\"|\"taper\"|\"twist\"|\"shear\"|\"curve\"|\"lattice\", ...)` and `ellipsoid(rx, ry, rz)` / `capsule(r, h)` for organic forms.",
    "- **Procedural clay/stone/wood relief (`deform(\"noise\")`)**: For rock pedestals, bark, or hand-sculpted clay feel, apply `deform(\"noise\", amount=0.004..0.012, scale=8..16, octaves=3, seed=...)` on clean subdivided meshes (e.g. `icosphere(r, subdiv=3)` or BEFORE `smooth_add` — avoid chaining `noise` AFTER grazing `smooth_add`/`map_surface` overlaps under `--strict`).",
    "- **NO floating micro-texture `inst()` washboard grids**: NEVER place >= 16 repeated tiny `inst()` scales/feathers on a chest to fake surface texture — use smooth sculpted shells, `smooth_add` layered forms, `map_surface` reliefs, and `vcolor` crevice AO instead.",
    "- **Bake smooth color gradients & sculptural crevice AO** via `| vcolor(low=(r,g,b), high=(r,g,b), axis=\"z\", ao=0.26) | mat(\"name\", color=(1.0, 1.0, 1.0), roughness=0.78)` (ALWAYS use `color=(1.0, 1.0, 1.0)` on `mat(...)` when `vcolor` is applied).",
    "- **Expressive faces**: Carve subtle eye sockets via `smooth_cut`, add sculpted brows/cheeks via `smooth_add`, and give glossy eyes bright white catchlight spheres (`eye_catch_left` / `eye_catch_right`).",
    "",
    "=== SCULTA-PIPE 0.5.1 SYNTAX REFERENCE ===",
    scultaSpecBundle,
    "",
    "=== FAST EXECUTION & VISUAL SELF-QA PROTOCOL ===",
    ...(diskRefThumbFilename
      ? [`0. FIRST call \`read("${diskRefThumbFilename}")\` to inspect the reference sheet and extract exact proportions, wing/limb pose, and colors.`]
      : []),
    "1. Write a refined, clay-sculpted, multi-part `source.sculta` using `revolve`, `remesh`, `deform`, `nurbs`/`sweep`, and `vcolor` gradients (use `#` comments, never `//`; keep movable left/right limbs, wings, ears, and legs as separate named parts).",
    "2. Call `sculta_build_and_qa` and verify `WT=ok NM=0 B=0` and zero `severeWarnings`.",
    "3. Call `read` on `preview.png` (and `preview_back.png` if available) to inspect Front (F), Right (R), Top (T), ISO, and Back views.",
    "4. If ANY visual flaw or reference mismatch exists, edit `source.sculta`, re-run `sculta_build_and_qa`, and re-read `preview.png` before finishing.",
    "5. End your final reply with `QA_VERDICT: PASS` ONLY if the latest `preview.png` genuinely matches the request & reference; otherwise state remaining issues honestly and end with `QA_VERDICT: NEEDS_REFINEMENT`.",
    "",
    `User Request: ${prompt}`,
  ].join("\n");
}

/**
 * Create a lazily-initialized sandboxed Pi modeling session scoped strictly to `jobDir`.
 * Raw `bash` is explicitly disabled (`tools: ["read", "write", "edit", "sculta_spec", "sculta_build_and_qa"]`).
 */
async function createSandboxedPiSession(
  ctx: ModelingPipelineContext,
): Promise<SandboxedPiSessionHandle> {
  const { jobId, jobDir, jobName, editContext, config, abortSignal, onProgress, onStream } = ctx.options;
  const llmRuntime = resolveLlmRuntimeForRole(config, "author");
  if (!llmRuntime.summary.configured || !llmRuntime.model) {
    throw new Error(
      "No LLM endpoint/API key configured. Set LLM_BASE_URL + LLM_API_KEY + LLM_MODEL (or an official key like ANTHROPIC_API_KEY / GEMINI_API_KEY / OPENAI_API_KEY) in .env.",
    );
  }

  let inspectedLatestPreview = false;

  const scultaSpecTool = defineTool({
    name: "sculta_spec",
    label: "Read Sculta-Pipe 0.5.1 Syntax Spec",
    description:
      "Read official Sculta-Pipe 0.5.1 syntax documentation for a topic (`main`, `curves`, `scene`, `deform`, `uv`, `remesh`, `patterns`, `stdlib`, `limits`) without shell access.",
    promptSnippet:
      "Inspect Sculta-Pipe 0.5.1 operators and parameters for main/curves/scene/deform/uv/remesh/patterns/stdlib/limits.",
    parameters: Type.Object({
      topic: Type.Optional(
        Type.Union([
          Type.Literal("main"),
          Type.Literal("curves"),
          Type.Literal("scene"),
          Type.Literal("deform"),
          Type.Literal("uv"),
          Type.Literal("remesh"),
          Type.Literal("patterns"),
          Type.Literal("stdlib"),
          Type.Literal("limits"),
        ]),
      ),
    }),
    execute: async (_toolCallId, params) => {
      const topic = params.topic ?? "main";
      const text = await getScultaSpecTopic(config.scultaBin, topic);
      return { content: [{ type: "text", text }], details: { topic } };
    },
  });

  const jobScultaTool = defineTool({
    name: "sculta_build_and_qa",
    label: "Compile Sculta Model & Run Watertight + Geometry QA",
    description:
      "Compile source.sculta inside the isolated job workspace into model.glb, 1024px quad preview.png, blueprint.svg, and rig.json. Returns watertightness, bounding box, and geometry quality warnings.",
    promptSnippet:
      "Compile source.sculta in the current job directory to model.glb + preview.png + blueprint.svg + rig.json and check WT=ok NM=0 B=0 + quality warnings.",
    promptGuidelines: [
      "Always inspect preview.png with the read tool after sculta_build_and_qa succeeds to verify front/right/top/iso views.",
      "Fix all severeWarnings and any visual gaps/floating parts before finishing.",
    ],
    parameters: Type.Object({
      size: Type.Optional(Type.Number({ description: "Quad preview resolution (default 1024)" })),
    }),
    execute: async (_toolCallId, params) => {
      if (!fs.existsSync(ctx.sourcePath)) {
        return {
          content: [{ type: "text", text: "Error: source.sculta does not exist yet. Write source.sculta first." }],
          details: { ok: false, elapsedMs: 0 },
        };
      }
      const code = fs.readFileSync(ctx.sourcePath, "utf8");
      onProgress("compiling", "Compiling source.sculta with sculta-3d CLI...");
      const res = await compileScultaInJobDir({
        jobDir,
        jobName,
        scultaSource: code,
        scultaBin: config.scultaBin,
        previewSize: params.size ?? 1024,
        skipRigQa: ctx.effectiveRemixMode === "kitbash",
      });
      ctx.latestCompile = res;
      inspectedLatestPreview = false;

      if (res.ok) {
        ctx.previewIteration++;
        const iterFile = ctx.previewIteration <= 6 ? `preview_v${ctx.previewIteration}.png` : "preview.png";
        if (ctx.previewIteration <= 6 && fs.existsSync(res.files.previewPng)) {
          try {
            fs.copyFileSync(res.files.previewPng, path.join(jobDir, iterFile));
          } catch {
            // Non-fatal
          }
        }
        const artifactBase = jobId ? `/api/v1/jobs/${jobId}/artifacts` : "";
        const partNames = extractScultaPartNames(code);
        onProgress(
          "preview_ready",
          `第 ${ctx.previewIteration} 轮水密通过 (${res.elapsedMs}ms · ${res.watertight.checkedParts} 部件 · ${res.jointCount} 关节 · Rig QA ${res.rigQa.score}/100)，实时推送 3D 预览`,
          {
            iteration: ctx.previewIteration,
            ok: true,
            elapsedMs: res.elapsedMs,
            checkedParts: res.watertight.checkedParts,
            distinctMaterials: res.quality.distinctMaterials,
            jointCount: res.jointCount,
            rigQaScore: res.rigQa.score,
            rigQaOk: res.rigQa.ok,
            qualityWarnings: res.quality.warnings,
            parts: partNames,
            modelUrl: artifactBase ? `${artifactBase}/model.glb?v=${ctx.previewIteration}` : undefined,
            rigUrl: artifactBase ? `${artifactBase}/rig.json?v=${ctx.previewIteration}` : undefined,
            previewUrl: artifactBase ? `${artifactBase}/${iterFile}?v=${ctx.previewIteration}` : undefined,
          },
        );
      } else {
        const shortErr = (res.stderr || res.stdout || "syntax error")
          .split(/\r?\n/)
          .find((l) => l.trim().length > 0)
          ?.slice(0, 140);
        onProgress(
          "compile_retry",
          `编译未通过 (exit ${res.exitCode})：${shortErr || "几何校验失败"} — Agent 自动修复中...`,
          {
            ok: false,
            elapsedMs: res.elapsedMs,
            checkedParts: res.watertight.checkedParts,
            distinctMaterials: res.quality.distinctMaterials,
            jointCount: res.jointCount,
            qualityWarnings: res.quality.warnings,
          },
        );
      }

      const summary = JSON.stringify(
        {
          ok: res.ok,
          exitCode: res.exitCode,
          elapsedMs: res.elapsedMs,
          checkedParts: res.watertight.checkedParts,
          distinctMaterials: res.quality.distinctMaterials,
          jointCount: res.jointCount,
          allWatertight: res.watertight.allWatertight,
          bounds: res.quality.bounds,
          qualityWarnings: res.quality.warnings,
          severeWarnings: res.quality.severeWarnings,
          rigQa: {
            ok: res.rigQa.ok,
            score: res.rigQa.score,
            archetype: res.rigQa.archetype,
            boundParts: res.rigQa.boundParts,
            totalParts: res.rigQa.totalParts,
            unboundParts: res.rigQa.unboundParts,
            autoFixHints: res.rigQa.autoFixHints,
            checks: res.rigQa.checks,
          },
          stdout: res.stdout.slice(0, 3500),
          stderr: res.stderr.slice(0, 2000),
          nextStep: res.ok
            ? "Call `read` on `preview.png` right now to visually inspect front/right/top/iso views."
            : "Fix the Sculta syntax or geometry error in source.sculta (use `sculta_spec` if unsure) and call sculta_build_and_qa again.",
        },
        null,
        2,
      );
      return { content: [{ type: "text", text: summary }], details: { ok: res.ok, elapsedMs: res.elapsedMs } };
    },
  });

  const loader = new DefaultResourceLoader({
    cwd: jobDir,
    agentDir: getAgentDir(),
  });
  await loader.reload();

  onProgress(
    "agent_init",
    editContext
      ? `启动增量编辑会话 (${llmRuntime.summary.provider}/${llmRuntime.summary.modelId} · v${editContext.parentVersion} → v${editContext.nextVersion})...`
      : `Starting sandboxed Pi 3D session (${llmRuntime.summary.provider}/${llmRuntime.summary.modelId}, archetype=${ctx.route.archetype})...`,
    {
      provider: llmRuntime.summary.provider,
      modelId: llmRuntime.summary.modelId,
      archetype: ctx.route.archetype,
      editMode: Boolean(editContext),
    },
  );

  const { session } = await createAgentSession({
    cwd: jobDir,
    agentDir: getAgentDir(),
    authStorage: llmRuntime.authStorage,
    modelRegistry: llmRuntime.modelRegistry,
    model: llmRuntime.model,
    thinkingLevel: llmRuntime.thinkingLevel,
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(),
    tools: ["read", "write", "edit", "sculta_spec", "sculta_build_and_qa"],
    customTools: [scultaSpecTool, jobScultaTool],
  });

  let lastStreamEmitAt = 0;
  let lastCodeStreamEmitAt = 0;
  let liveThoughtBuffer = "";

  const unsubscribe = session.subscribe((event) => {
    if (event.type === "message_update" && onStream) {
      const ev = event.assistantMessageEvent;
      const now = Date.now();
      if (ev.type === "text_delta" || ev.type === "thinking_delta") {
        liveThoughtBuffer += ev.delta;
        if (liveThoughtBuffer.length > 600) {
          liveThoughtBuffer = liveThoughtBuffer.slice(-600);
        }
        if (now - lastStreamEmitAt >= 260) {
          lastStreamEmitAt = now;
          onStream("thought", liveThoughtBuffer.trim());
        }
      } else if (ev.type === "toolcall_delta" && now - lastCodeStreamEmitAt >= 280) {
        const block = ev.partial?.content?.[ev.contentIndex] as
          | { type?: string; name?: string; arguments?: Record<string, unknown> }
          | undefined;
        if (block?.type === "toolCall" && (block.name === "write" || block.name === "edit")) {
          const argsObj = block.arguments || {};
          const rawCode =
            typeof argsObj.content === "string"
              ? argsObj.content
              : typeof argsObj.newText === "string"
                ? argsObj.newText
                : "";
          if (rawCode.length > 0) {
            lastCodeStreamEmitAt = now;
            const lines = rawCode.split(/\r?\n/);
            const tail = lines.slice(-22).join("\n");
            const fullCodeForStage = block.name === "write" ? rawCode : undefined;
            onStream("code", tail, extractScultaPartNames(rawCode), fullCodeForStage);
          }
        }
      }
    } else if (event.type === "tool_execution_start") {
      liveThoughtBuffer = "";
      const friendly = describeToolAction(event.toolName, event.args);
      onProgress("agent_tool", friendly, { tool: event.toolName });
      if (onStream) onStream("status", friendly);
    } else if (event.type === "tool_execution_end") {
      if (event.toolName === "read") {
        const resText = JSON.stringify(event.result ?? "");
        if (resText.includes("preview.png") || resText.includes("image/png")) {
          inspectedLatestPreview = true;
        }
      } else if ((event.toolName === "write" || event.toolName === "edit") && onStream && fs.existsSync(ctx.sourcePath)) {
        try {
          const saved = fs.readFileSync(ctx.sourcePath, "utf8");
          const tail = saved.split(/\r?\n/).slice(-22).join("\n");
          onStream("code", tail, extractScultaPartNames(saved), saved);
        } catch {
          // Non-fatal
        }
      }
    } else if (event.type === "message_end" && event.message.role === "assistant") {
      const msgUsage = (event.message as { usage?: { input?: number; output?: number; totalTokens?: number } }).usage;
      if (msgUsage) {
        const inp = Number(msgUsage.input || 0);
        const out = Number(msgUsage.output || 0);
        const tot = Number(msgUsage.totalTokens || inp + out);
        ctx.tokenUsage.author.input += inp;
        ctx.tokenUsage.author.output += out;
        ctx.tokenUsage.author.total += tot;
        ctx.tokenUsage.totalInput += inp;
        ctx.tokenUsage.totalOutput += out;
        ctx.tokenUsage.totalTokens += tot;
      }
      const text = event.message.content
        .filter((c): c is { type: "text"; text: string } => c.type === "text")
        .map((c) => c.text)
        .join("\n")
        .trim();
      if (text) {
        ctx.assistantSummary = text;
        if (onStream) onStream("thought", ctx.assistantSummary.slice(0, 600));
      }
    }
  });

  const onExternalAbort = () => {
    void session.abort();
  };
  if (abortSignal) {
    if (abortSignal.aborted) {
      void session.abort();
    } else {
      abortSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const promptWithTimeout = async (text: string): Promise<void> => {
    if (abortSignal?.aborted) {
      throw new Error("Job cancelled by user.");
    }
    const remainingMs = Math.max(15_000, config.jobTimeoutMs - (Date.now() - ctx.startedAt));
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbortReject: (() => void) | undefined;
    try {
      await Promise.race([
        session.prompt(text),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            void session.abort();
            reject(
              new Error(
                `Pi modeling session timed out after ${Math.round(config.jobTimeoutMs / 1000)}s`,
              ),
            );
          }, remainingMs);
          if (abortSignal) {
            onAbortReject = () => {
              void session.abort();
              reject(new Error("Job cancelled by user."));
            };
            abortSignal.addEventListener("abort", onAbortReject, { once: true });
          }
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (abortSignal && onAbortReject) {
        abortSignal.removeEventListener("abort", onAbortReject);
      }
    }
  };

  return {
    promptWithTimeout,
    getSummary: () => ctx.assistantSummary,
    getInspectedLatestPreview: () => inspectedLatestPreview,
    dispose: () => {
      if (abortSignal) abortSignal.removeEventListener("abort", onExternalAbort);
      unsubscribe();
      session.dispose();
    },
  };
}

/**
 * Execute the full 8-stage resumable modeling pipeline:
 *   `plan` -> `reference` -> `author` -> `build` -> `critique` -> `refine` -> `rig` -> `publish`
 *
 * - Persists stage state on every transition so restarts or HITL pauses resume cleanly from the next unfinished stage.
 * - Uses an independent VLM Visual Critic (`runIndependentVisualCritique`) instead of author self-attestation.
 */
export async function runSandboxedPiModelingAgent(
  options: PiAgentRunOptions,
): Promise<PiAgentRunResult> {
  const {
    jobId,
    jobDir,
    jobName,
    prompt,
    baseScultaSource,
    editContext,
    archetypeOverride,
    pauseForPlanConfirm = false,
    pauseForHumanVisualQa = false,
    referenceAsset,
    autoSearchReference,
    remixMode = "rebuild",
    referenceConsistencyThreshold,
    existingStages,
    config,
    onStagesUpdate,
    onProgress,
  } = options;
  const effectiveRefThreshold =
    typeof referenceConsistencyThreshold === "number" && Number.isFinite(referenceConsistencyThreshold)
      ? Math.max(0, Math.min(95, Math.round(referenceConsistencyThreshold)))
      : config.referenceConsistencyThreshold ?? 50;

  if (!config.enablePiAgent) {
    return {
      ok: false,
      stages: existingStages || [],
      compileResult: null,
      summary: "",
      error: "Headless Pi Agent mode is disabled on this server (ENABLE_PI_AGENT=false).",
    };
  }

  fs.mkdirSync(jobDir, { recursive: true });
  const sourcePath = path.join(jobDir, "source.sculta");
  if (baseScultaSource && !fs.existsSync(sourcePath)) {
    fs.writeFileSync(sourcePath, baseScultaSource, "utf8");
  }

  const route = routeArchetypeFromPrompt(prompt, process.cwd(), archetypeOverride);

  const ctx: ModelingPipelineContext = {
    options,
    startedAt: Date.now(),
    sourcePath,
    route,
    planCandidates: referenceAsset ? [referenceAsset] : [],
    selectedRef: referenceAsset,
    preparedRef: null,
    refBounds: null,
    effectiveRemixMode: remixMode,
    kitbashBaseGlbPath: undefined,
    latestCompile: null,
    previewIteration: 0,
    visualCritique: null,
    critiqueComputedAtCompile: null,
    snapshots: [],
    rigAutoPatched: [],
    tokenUsage: {
      author: { input: 0, output: 0, total: 0 },
      critic: { input: 0, output: 0, total: 0 },
      totalInput: 0,
      totalOutput: 0,
      totalTokens: 0,
    },
    sessionHandle: null,
    assistantSummary: "",
    getOrCreateSession: async () => {
      if (!ctx.sessionHandle) {
        ctx.sessionHandle = await createSandboxedPiSession(ctx);
      }
      return ctx.sessionHandle;
    },
    resetSession: () => {
      if (ctx.sessionHandle) {
        try {
          ctx.sessionHandle.dispose();
        } catch {
          // Ignore disposal errors
        }
        ctx.sessionHandle = null;
      }
    },
    saveSnapshotIfValid: () => {
      if (!ctx.latestCompile || !ctx.latestCompile.ok) return;
      const iter = ctx.snapshots.length + 1;
      const snapDir = path.join(jobDir, ".snapshots", `iter_${iter}`);
      fs.mkdirSync(snapDir, { recursive: true });
      for (const fname of ["source.sculta", "model.glb", "preview.png", "preview_back.png", "blueprint.svg", "rig.json"]) {
        const src = path.join(jobDir, fname);
        if (fs.existsSync(src)) {
          fs.copyFileSync(src, path.join(snapDir, fname));
        }
      }
      const visualScore = ctx.visualCritique?.scores.overall ?? ctx.latestCompile.rigQa.score;
      const rigScore = ctx.latestCompile.rigQa.score;
      const rigOk = ctx.latestCompile.rigQa.ok;
      ctx.snapshots.push({
        iteration: iter,
        snapshotDir: snapDir,
        watertight: true,
        rigOk,
        rigScore,
        visualScore,
        compositeScore: computeCompositeQualityScore(visualScore, rigScore, rigOk),
        compileResult: ctx.latestCompile,
        visualCritique: ctx.visualCritique || undefined,
      });
    },
    finalizeKitbashIfNeeded: (emit = true) => {
      if (
        ctx.effectiveRemixMode === "kitbash" &&
        ctx.kitbashBaseGlbPath &&
        ctx.refBounds &&
        ctx.latestCompile?.ok &&
        fs.existsSync(ctx.latestCompile.files.modelGlb)
      ) {
        if (emit) {
          onProgress("kitbash_merge", "Merging normalized CC base GLB with Sculta parametric add-ons...");
        }
        const addonsPath = path.join(jobDir, "addons.glb");
        fs.copyFileSync(ctx.latestCompile.files.modelGlb, addonsPath);
        mergeBaseAndAddonsGlb({
          baseGlbPath: ctx.kitbashBaseGlbPath,
          addonsGlbPath: addonsPath,
          outGlbPath: ctx.latestCompile.files.modelGlb,
          bounds: ctx.refBounds,
          baseNodeName: "body",
        });
        return true;
      }
      return false;
    },
  };

  // Restore preserved Kitbash base GLB if resuming an edit / crash recovery job
  if (editContext?.preservedKitbashGlbPath && fs.existsSync(editContext.preservedKitbashGlbPath)) {
    try {
      ctx.refBounds = inspectGlbBounds(editContext.preservedKitbashGlbPath);
      ctx.effectiveRemixMode = "kitbash";
      ctx.kitbashBaseGlbPath = editContext.preservedKitbashGlbPath;
    } catch {
      ctx.effectiveRemixMode = "rebuild";
    }
  } else if (fs.existsSync(path.join(jobDir, "ref.glb")) && remixMode === "kitbash") {
    try {
      const refGlbPath = path.join(jobDir, "ref.glb");
      ctx.refBounds = inspectGlbBounds(refGlbPath);
      ctx.effectiveRemixMode = "kitbash";
      ctx.kitbashBaseGlbPath = refGlbPath;
    } catch {
      ctx.effectiveRemixMode = "rebuild";
    }
  }

  const findExistingRefThumb = (): string | undefined => {
    for (const ext of ["png", "jpg", "webp"]) {
      const p = path.join(jobDir, `ref_thumb.${ext}`);
      if (fs.existsSync(p)) return p;
    }
    return undefined;
  };

  const stages: Array<PipelineStageDefinition<ModelingPipelineContext, StageHitlCheckpoint>> = [
    {
      id: "plan",
      label: "体态与方案规划",
      run: async (c) => {
        if (pauseForPlanConfirm && !c.selectedRef && autoSearchReference) {
          try {
            const imgEp = resolveImageLlmEndpoint(config);
            onProgress(
              "reference_search",
              `正在通过 ${imgEp.model} 生成四视图候选参考图...`,
            );
            const genRes = await generateTurnaroundReference(prompt, config, {
              archetype: c.route.archetype,
            });
            c.planCandidates = genRes.assets;
          } catch {
            c.planCandidates = [];
          }
        }
        return {
          summary: `Archetype=${c.route.archetype} (${c.route.templateLabel})`,
          output: {
            archetype: c.route.archetype,
            templateLabel: c.route.templateLabel,
            candidateCount: c.planCandidates.length,
          },
        };
      },
      hitlCheckpoint: (c) => {
        if (!pauseForPlanConfirm) return null;
        return {
          kind: "plan_confirm",
          title: "方案与参考确认 (HITL 1/2)",
          message: `系统推断体态为 ${c.route.archetype.toUpperCase()}，请确认体态原型与参考模型后开始 3D 雕塑`,
          createdAt: new Date().toISOString(),
          plan: {
            archetype: c.route.archetype,
            templateLabel: c.route.templateLabel,
            checklist: c.route.adaptationChecklist.slice(0, 3),
            prompt,
            candidates: c.planCandidates,
            selectedReferenceId: c.selectedRef?.id ?? null,
            remixMode,
          },
        };
      },
    },
    {
      id: "reference",
      label: "参考四视图与素材准备",
      shouldSkip: (c) => {
        if (editContext) return "Incremental edit preserves parent reference lineage";
        if (!c.selectedRef && !autoSearchReference) return "No external reference requested";
        return false;
      },
      run: async (c) => {
        if (!c.selectedRef && autoSearchReference) {
          const imgEp = resolveImageLlmEndpoint(config);
          onProgress("reference_search", `Generating 4-view turnaround sheet via ${imgEp.model}...`);
          const generated = await generateTurnaroundReference(prompt, config, {
            archetype: c.route.archetype,
          });
          if (generated.assets.length > 0) {
            c.selectedRef = generated.assets[0];
          }
        }
        if (!c.selectedRef) {
          return { summary: "No reference asset generated; continuing from Golden Template." };
        }
        onProgress(
          "reference_prepare",
          `Preparing reference "${c.selectedRef.title}" (${c.selectedRef.license}, ${c.selectedRef.provider})...`,
          { title: c.selectedRef.title, license: c.selectedRef.license, provider: c.selectedRef.provider },
        );
        try {
          c.preparedRef = await prepareReferenceInJobDir({
            asset: c.selectedRef,
            jobDir,
            wantGlb: remixMode === "kitbash",
            maxGlbBytes: config.maxReferenceGlbBytes,
            sketchfabApiToken: config.sketchfabApiToken,
            polyPizzaApiKey: config.polyPizzaApiKey,
            dataDir: config.dataDir,
          });
          if (remixMode === "kitbash" && c.preparedRef.glbPath) {
            c.refBounds = inspectGlbBounds(c.preparedRef.glbPath);
            c.effectiveRemixMode = "kitbash";
            c.kitbashBaseGlbPath = c.preparedRef.glbPath;
          } else {
            c.effectiveRemixMode = "rebuild";
          }
          const artifactBase = jobId ? `/api/v1/jobs/${jobId}/artifacts` : "";
          onProgress(
            "reference_ready",
            `参考素材就绪：“${c.preparedRef.asset.title}” (${c.preparedRef.asset.license})`,
            {
              title: c.preparedRef.asset.title,
              license: c.preparedRef.asset.license,
              provider: c.preparedRef.asset.provider,
              effectiveMode: c.effectiveRemixMode,
              thumbUrl:
                c.preparedRef.thumbFilename && artifactBase
                  ? `${artifactBase}/${c.preparedRef.thumbFilename}`
                  : undefined,
              refGlbUrl:
                c.preparedRef.glbPath && artifactBase ? `${artifactBase}/ref.glb` : undefined,
            },
          );
          return {
            summary: `Prepared ${c.preparedRef.asset.provider} reference (${c.effectiveRemixMode})`,
            output: {
              refId: c.preparedRef.asset.id,
              thumbFilename: c.preparedRef.thumbFilename,
              effectiveRemixMode: c.effectiveRemixMode,
            },
          };
        } catch (err) {
          onProgress(
            "reference_warning",
            `Reference download skipped (${err instanceof Error ? err.message : String(err)}); continuing with Golden Template.`,
          );
          c.preparedRef = null;
          return { summary: "Reference download skipped; fallback to Golden Template." };
        }
      },
    },
    {
      id: "author",
      label: "Pi 3D 脚本创作",
      run: async (c) => {
        if (editContext?.parentPreviewFilename) {
          const artifactBase = jobId ? `/api/v1/jobs/${jobId}/artifacts` : "";
          onProgress(
            "edit_base_ready",
            `已加载原版 v${editContext.parentVersion} 资产，准备按指令定向微调`,
            {
              parentJobId: editContext.parentJobId,
              parentVersion: editContext.parentVersion,
              nextVersion: editContext.nextVersion,
              parentPreviewUrl: artifactBase
                ? `${artifactBase}/${editContext.parentPreviewFilename}`
                : undefined,
              refGlbUrl:
                c.kitbashBaseGlbPath && artifactBase ? `${artifactBase}/ref.glb` : undefined,
            },
          );
        }

        const goldenTemplateSource = editContext
          ? undefined
          : baseScultaSource || readArchetypeTemplateSource(c.route);
        const scultaSpecBundle = editContext ? "" : await getScultaSpecBundle(config.scultaBin);
        const fullPrompt = buildAuthoringPrompt(c, scultaSpecBundle, goldenTemplateSource);

        const handle = await c.getOrCreateSession();
        await handle.promptWithTimeout(fullPrompt);
        return {
          summary: c.latestCompile?.ok
            ? `Authored watertight v${Math.max(1, c.previewIteration)} (${c.latestCompile.watertight.checkedParts} parts)`
            : "Authoring turn finished",
          output: {
            iterations: c.previewIteration,
            compiledOk: Boolean(c.latestCompile?.ok),
          },
        };
      },
    },
    {
      id: "build",
      label: "水密编译与四视图出图",
      run: async (c) => {
        if (!c.latestCompile && fs.existsSync(c.sourcePath)) {
          c.latestCompile = await compileScultaInJobDir({
            jobDir,
            jobName,
            scultaSource: fs.readFileSync(c.sourcePath, "utf8"),
            scultaBin: config.scultaBin,
            skipRigQa: c.effectiveRemixMode === "kitbash",
          });
        }
        if (!c.latestCompile) {
          throw new Error("Author stage did not produce source.sculta for compilation.");
        }
        if (pauseForHumanVisualQa && c.latestCompile.ok) {
          c.finalizeKitbashIfNeeded(false);
          // If a reference sheet exists, run an immediate VLM consistency check before pausing at HITL Gate 2
          const refThumb = c.preparedRef?.thumbPath || findExistingRefThumb();
          if (refThumb && !c.visualCritique) {
            const refKind = resolveReferenceViewKind(c.selectedRef);
            const backPngPath =
              c.latestCompile.files.previewBackPng ||
              (fs.existsSync(path.join(jobDir, "preview_back.png"))
                ? path.join(jobDir, "preview_back.png")
                : undefined);
            onProgress(
              "visual_critique",
              refKind === "turnaround-4view"
                ? "正在针对原四视图执行 3D 初版一致性校验（含背面视图）..."
                : "正在针对参考图执行 3D 初版一致性校验...",
            );
            c.visualCritique = await runIndependentVisualCritique({
              config,
              prompt: editContext?.parentPrompt || prompt,
              archetype: c.route.archetype,
              compileResult: c.latestCompile,
              previewPngPath: c.latestCompile.files.previewPng || path.join(jobDir, "preview.png"),
              previewBackPngPath: backPngPath,
              parentPreviewPngPath: editContext?.parentPreviewFilename
                ? path.join(jobDir, editContext.parentPreviewFilename)
                : undefined,
              referenceThumbPath: refThumb,
              referenceKind: refKind,
              referenceConsistencyThreshold: effectiveRefThreshold,
              editInstruction: editContext ? prompt : undefined,
              preservedFeatures: editContext?.parentMatchedFeatures,
            });
            c.critiqueComputedAtCompile = c.latestCompile;
            if (c.visualCritique.tokenUsage) {
              c.tokenUsage.critic.input += c.visualCritique.tokenUsage.input;
              c.tokenUsage.critic.output += c.visualCritique.tokenUsage.output;
              c.tokenUsage.critic.total += c.visualCritique.tokenUsage.total;
              c.tokenUsage.totalInput += c.visualCritique.tokenUsage.input;
              c.tokenUsage.totalOutput += c.visualCritique.tokenUsage.output;
              c.tokenUsage.totalTokens += c.visualCritique.tokenUsage.total;
            }
            const rc = c.visualCritique.scores.referenceConsistency;
            const verdictLbl =
              c.visualCritique.verificationStatus === "unverified"
                ? "未校验"
                : c.visualCritique.pass
                  ? "PASS"
                  : "建议精修";
            onProgress(
              "visual_critique_done",
              `一致性初评：总分 ${c.visualCritique.scores.overall}/100${rc !== undefined ? ` · 原图一致 ${rc}/100` : ""} (${verdictLbl})`,
              {
                mode: c.visualCritique.mode,
                verificationStatus: c.visualCritique.verificationStatus,
                referenceKind: refKind,
                pass: c.visualCritique.pass,
                overall: c.visualCritique.scores.overall,
                referenceConsistency: rc,
                scores: c.visualCritique.scores,
                referenceComparison: c.visualCritique.referenceComparison,
                issues: c.visualCritique.issues,
              },
            );
            if (
              effectiveRefThreshold > 0 &&
              c.visualCritique.verificationStatus === "verified" &&
              typeof rc === "number" &&
              rc < effectiveRefThreshold
            ) {
              onProgress(
                "visual_refinement",
                `四视图一致性 ${rc}/100 低于门槛 ${effectiveRefThreshold}/100，自动跳过人工暂停并直接进入精修阶段...`,
                { referenceConsistency: rc, threshold: effectiveRefThreshold },
              );
            }
          }
        }
        return {
          summary: c.latestCompile.ok
            ? `Watertight build ok (${c.latestCompile.watertight.checkedParts} parts, ${c.latestCompile.jointCount} joints)`
            : `Build failed (exit ${c.latestCompile.exitCode})`,
          output: {
            ok: c.latestCompile.ok,
            checkedParts: c.latestCompile.watertight.checkedParts,
            jointCount: c.latestCompile.jointCount,
            elapsedMs: c.latestCompile.elapsedMs,
          },
        };
      },
      hitlCheckpoint: (c) => {
        if (!pauseForHumanVisualQa || !c.latestCompile?.ok) return null;
        // P0: Never stall a low-consistency (< threshold) draft in HITL Gate 2 — let `refine` auto-fix first!
        const rc = c.visualCritique?.scores.referenceConsistency;
        if (
          effectiveRefThreshold > 0 &&
          c.visualCritique?.verificationStatus === "verified" &&
          typeof rc === "number" &&
          rc < effectiveRefThreshold
        ) {
          return null;
        }
        const artifactBase = jobId ? `/api/v1/jobs/${jobId}/artifacts` : "";
        const refThumb = c.preparedRef?.thumbPath || findExistingRefThumb();
        const refThumbFilename = refThumb ? path.basename(refThumb) : undefined;
        return {
          kind: "visual_qa",
          title: "初版 v1 人工视觉验收 (HITL 2/2)",
          message: `初版水密通过 (${c.latestCompile.watertight.checkedParts} 部件 · ${c.latestCompile.jointCount} 关节${c.visualCritique?.scores.referenceConsistency !== undefined ? ` · 四视图一致率 ${c.visualCritique.scores.referenceConsistency}/100` : ""})，请在 3D 视口检查并决定「直接交付」或「注入纠偏意见」`,
          createdAt: new Date().toISOString(),
          visualQa: {
            iteration: Math.max(1, c.previewIteration),
            previewUrl: `${artifactBase}/preview.png?v=hitl1`,
            modelUrl: `${artifactBase}/model.glb?v=hitl1`,
            rigUrl: fs.existsSync(path.join(jobDir, "rig.json"))
              ? `${artifactBase}/rig.json?v=hitl1`
              : undefined,
            referenceThumbUrl:
              refThumbFilename && artifactBase ? `${artifactBase}/${refThumbFilename}` : undefined,
            visualCritique: c.visualCritique || undefined,
            checkedParts: c.latestCompile.watertight.checkedParts,
            jointCount: c.latestCompile.jointCount,
            warnings: c.latestCompile.quality.warnings,
          },
        };
      },
    },
    {
      id: "critique",
      label: "独立视觉评审 (VLM Critic)",
      run: async (c) => {
        if (!c.latestCompile && fs.existsSync(c.sourcePath)) {
          c.latestCompile = await compileScultaInJobDir({
            jobDir,
            jobName,
            scultaSource: fs.readFileSync(c.sourcePath, "utf8"),
            scultaBin: config.scultaBin,
            skipRigQa: c.effectiveRemixMode === "kitbash",
          });
        }
        // Reuse fresh Gate 2 pre-critique if build stage already evaluated the exact same compile (saves 12s & VLM tokens!)
        if (c.visualCritique && c.critiqueComputedAtCompile && c.critiqueComputedAtCompile === c.latestCompile) {
          c.saveSnapshotIfValid("critique");
          const rcCached = c.visualCritique.scores.referenceConsistency;
          return {
            summary: `${c.visualCritique.scores.overall}/100${rcCached !== undefined ? ` · RefMatch ${rcCached}/100` : ""} (${c.visualCritique.pass ? "PASS" : "REVISE"} · reused)`,
            output: {
              mode: c.visualCritique.mode,
              pass: c.visualCritique.pass,
              scores: c.visualCritique.scores,
              referenceComparison: c.visualCritique.referenceComparison,
              issues: c.visualCritique.issues,
            },
          };
        }
        const parentPreviewPath = editContext?.parentPreviewFilename
          ? path.join(jobDir, editContext.parentPreviewFilename)
          : undefined;
        const refThumbForLog = c.preparedRef?.thumbPath || findExistingRefThumb();
        const refKindForCritique = resolveReferenceViewKind(c.selectedRef);
        const backPngForCritique =
          c.latestCompile?.files.previewBackPng ||
          (fs.existsSync(path.join(jobDir, "preview_back.png"))
            ? path.join(jobDir, "preview_back.png")
            : undefined);
        onProgress(
          "visual_critique",
          refThumbForLog
            ? refKindForCritique === "turnaround-4view"
              ? "独立视觉评审员正在对照原 4 视图参考图校验 3D 模型一致性（正/侧/背/配色）..."
              : "独立视觉评审员正在对照参考图校验 3D 模型整体一致性..."
            : "独立视觉评审员正在评估四视图剪影、比例、接地与配色...",
        );
        const critique = await runIndependentVisualCritique({
          config,
          prompt: editContext?.parentPrompt || prompt,
          archetype: c.route.archetype,
          compileResult: c.latestCompile,
          previewPngPath: c.latestCompile?.files.previewPng || path.join(jobDir, "preview.png"),
          previewBackPngPath: backPngForCritique,
          parentPreviewPngPath: parentPreviewPath,
          referenceThumbPath: refThumbForLog,
          referenceKind: refKindForCritique,
          referenceConsistencyThreshold: effectiveRefThreshold,
          editInstruction: editContext ? prompt : undefined,
          preservedFeatures: editContext?.parentMatchedFeatures,
        });
        c.visualCritique = critique;
        if (critique.tokenUsage) {
          c.tokenUsage.critic.input += critique.tokenUsage.input;
          c.tokenUsage.critic.output += critique.tokenUsage.output;
          c.tokenUsage.critic.total += critique.tokenUsage.total;
          c.tokenUsage.totalInput += critique.tokenUsage.input;
          c.tokenUsage.totalOutput += critique.tokenUsage.output;
          c.tokenUsage.totalTokens += critique.tokenUsage.total;
        }
        c.saveSnapshotIfValid("critique");
        const rcScore = critique.scores.referenceConsistency;
        const critiqueVerdict =
          critique.verificationStatus === "unverified"
            ? "未校验"
            : critique.pass
              ? "PASS"
              : "需精修";
        onProgress(
          "visual_critique_done",
          `独立视觉评审：${critique.scores.overall}/100${rcScore !== undefined ? ` · 原图一致 ${rcScore}/100` : ""} (${critiqueVerdict} · ${critique.mode}) — ${critique.summary}`,
          {
            mode: critique.mode,
            verificationStatus: critique.verificationStatus,
            referenceKind: refKindForCritique,
            pass: critique.pass,
            overall: critique.scores.overall,
            referenceConsistency: rcScore,
            scores: critique.scores,
            referenceComparison: critique.referenceComparison,
            issues: critique.issues,
          },
        );
        return {
          summary: `${critique.scores.overall}/100${rcScore !== undefined ? ` · RefMatch ${rcScore}/100` : ""} (${critique.pass ? "PASS" : "REVISE"} · ${critique.mode})`,
          output: {
            mode: critique.mode,
            pass: critique.pass,
            scores: critique.scores,
            referenceComparison: critique.referenceComparison,
            issues: critique.issues,
          },
        };
      },
    },
    {
      id: "refine",
      label: "评审驱动定向精修",
      shouldSkip: (c) => {
        if (config.maxRefinementRounds <= 0) return "Refinement disabled (MAX_REFINEMENT_ROUNDS=0)";
        if (c.visualCritique?.pass && c.latestCompile?.ok) {
          return `Visual critic passed (${c.visualCritique.scores.overall}/100 >= ${c.visualCritique.threshold})`;
        }
        if (
          c.visualCritique?.mode === "deterministic_fallback" &&
          c.visualCritique.verificationStatus === "unverified" &&
          c.latestCompile?.ok &&
          c.visualCritique.scores.overall >= c.visualCritique.threshold
        ) {
          return `VLM critic unavailable for reference consistency check (${c.visualCritique.unverifiedReason || "fallback"}); skipping unguided refine rounds`;
        }
        if (Date.now() - c.startedAt > config.jobTimeoutMs * 0.85) {
          return "Timeout budget reserved for finalization";
        }
        return false;
      },
      run: async (c) => {
        let completedRounds = 0;
        for (let round = 1; round <= config.maxRefinementRounds; round++) {
          if (Date.now() - c.startedAt > config.jobTimeoutMs * 0.85) break;
          if (c.visualCritique?.pass && c.latestCompile?.ok) break;

          const issues =
            c.visualCritique && c.visualCritique.issues.length > 0
              ? c.visualCritique.issues
              : ["Improve overall silhouette fidelity, part cohesion, and grounding at z=0."];

          onProgress(
            "visual_refinement",
            `独立评审触发第 ${round}/${config.maxRefinementRounds} 轮精修 (当前 ${c.visualCritique?.scores.overall ?? 0}/100)：${issues[0]}`,
            { round, issues, scores: c.visualCritique?.scores },
          );

          const refThumbFile = c.preparedRef?.thumbFilename || (findExistingRefThumb() ? path.basename(findExistingRefThumb()!) : undefined);
          const hasBackPreview = fs.existsSync(path.join(jobDir, "preview_back.png"));
          const rcObj = c.visualCritique?.referenceComparison;
          const refScore = c.visualCritique?.scores.referenceConsistency;
          const rebuildFloor = Math.max(50, effectiveRefThreshold);
          const needsStructuralRebuild =
            (typeof refScore === "number" && refScore < rebuildFloor) ||
            (c.visualCritique?.scores.overall ?? 100) < 55;
          const scoreLine = c.visualCritique
            ? `Rubric Scores — Silhouette: ${c.visualCritique.scores.silhouette}, Proportion: ${c.visualCritique.scores.proportion}, Part Separation: ${c.visualCritique.scores.partSeparation}, Grounding: ${c.visualCritique.scores.grounding}, Palette: ${c.visualCritique.scores.palette}${refScore !== undefined ? `, Reference Consistency: ${refScore}/100 (Front=${rcObj?.frontMatch}, Side=${rcObj?.sideMatch}, Back=${rcObj?.backMatch})` : ""} (Overall: ${c.visualCritique.scores.overall}/${c.visualCritique.threshold}).`
            : "";

          const latestSourceInline = fs.existsSync(c.sourcePath)
            ? fs.readFileSync(c.sourcePath, "utf8")
            : "";
          const bboxLines = c.latestCompile?.quality.partBoundsSummary || [];
          const preservedToKeep = Array.from(
            new Set([
              ...(editContext?.parentMatchedFeatures || []),
              ...(rcObj?.matchedFeatures || []),
            ]),
          )
            .filter(Boolean)
            .slice(0, 10);
          const fixPrompt = [
            `Independent Visual Critic Refinement Round ${round}/${config.maxRefinementRounds} — DO NOT STOP YET.`,
            `Original Request: ${editContext?.parentPrompt || prompt}`,
            scoreLine,
            ...(bboxLines.length > 0
              ? ["Current Part BBoxes (Sculta Z-up, front=-Y):", ...bboxLines.map((b) => `  - ${b}`)]
              : []),
            ...(preservedToKeep.length > 0
              ? [
                  "ALREADY-MATCHED FEATURES TO PRESERVE (DO NOT break, shrink, or lose these while fixing the defects below!):",
                  ...preservedToKeep.map((m, idx) => `  ✓ Keep ${idx + 1}: ${m}`),
                ]
              : []),
            ...(needsStructuralRebuild
              ? [
                  "CRITICAL — **STRUCTURAL REBUILD REQUIRED (Score < Threshold)**: Small coordinate tweaks on crude sphere/stick primitives will NOT fix this! Rewrite the weak anatomy in `source.sculta` cleanly:",
                  "  • Sculpt streamlined bodies with `revolve([...])` or `remesh` (NOT bloated spheres with cylinder necks).",
                  "  • Ensure wings, sleeves, armor, crests, and tails sit cleanly OUTSIDE the torso X/Y bounding box (NEVER swallowed inside the torso!).",
                  "  • Use smooth 8-point sculpted airfoil/teardrop sweep cross-sections (NEVER thin 4-point diamond sticks).",
                  "  • DELETE any repetitive micro-texture `inst()` grids (>= 16 tiny scales/feathers) — use smooth sculpted forms + `vcolor` gradients instead.",
                  "  • Seat feet/claws firmly onto the perch or floor with zero floating gap.",
                ]
              : []),
            ...(refThumbFile
              ? [
                  `CRITICAL REFERENCE CONSISTENCY ALIGNMENT: Re-read \`${refThumbFile}\`, \`preview.png\`${hasBackPreview ? ", AND `preview_back.png`" : ""} side-by-side right now! Every silhouette proportion, wing/limb pose, outfit layer, accessory, ear/crest/tail shape, and color block in your 3D model MUST match \`${refThumbFile}\`.`,
                ]
              : []),
            ...(rcObj?.mismatchedFeatures?.length
              ? [
                  "Specific mismatches vs the reference image:",
                  ...rcObj.mismatchedFeatures.map((m, idx) => `  - Mismatch ${idx + 1}: ${m}`),
                ]
              : []),
            "An independent art-director visual review of your latest renders identified these concrete issues to fix:",
            ...issues.map((item, idx) => `${idx + 1}. ${item}`),
            "",
            "=== LATEST `source.sculta` (INLINE — DO NOT CALL `read(\"source.sculta\")`) ===",
            "```sculta",
            latestSourceInline,
            "```",
            "",
            SCULTA_COMPACT_CHEATSHEET,
            "",
            "Required actions right now:",
            ...(refThumbFile ? [`- Call \`read("${refThumbFile}")\` to double-check the exact Front/Side/Back reference details.`] : []),
            ...(hasBackPreview ? ['- Call `read("preview_back.png")` to check for missing/swallowed wings, tail, or back details.'] : []),
            "- Edit or rewrite weak sections of `source.sculta` to resolve EVERY defect above (keep valid `# @archetype`, `# @joint`, `# @bind` headers and multi-material named parts).",
            "- Call `sculta_build_and_qa` and verify `WT=ok NM=0 B=0` with zero `severeWarnings` and passing Rig QA.",
            `- Call \`read("preview.png")\`${hasBackPreview ? ' and `read("preview_back.png")`' : ""} to confirm the fix visually.`,
            "- End your reply with `QA_VERDICT: PASS` ONLY if the new renders genuinely resolve the mismatches; otherwise state remaining gaps honestly and end with `QA_VERDICT: NEEDS_REFINEMENT`.",
          ].join("\n");

          // Start a fresh, lean Pi session per refine round so token usage never snowballs across multi-round histories!
          c.resetSession();
          const handle = await c.getOrCreateSession();
          await handle.promptWithTimeout(fixPrompt);
          completedRounds = round;

          if (fs.existsSync(c.sourcePath)) {
            const parentPreviewPath = editContext?.parentPreviewFilename
              ? path.join(jobDir, editContext.parentPreviewFilename)
              : undefined;
            // Re-run independent critic on the updated preview (+ back view)!
            const backPngRound =
              c.latestCompile?.files.previewBackPng ||
              (fs.existsSync(path.join(jobDir, "preview_back.png"))
                ? path.join(jobDir, "preview_back.png")
                : undefined);
            const refKindRound = resolveReferenceViewKind(c.selectedRef);
            c.visualCritique = await runIndependentVisualCritique({
              config,
              prompt: editContext?.parentPrompt || prompt,
              archetype: c.route.archetype,
              compileResult: c.latestCompile,
              previewPngPath: c.latestCompile?.files.previewPng || path.join(jobDir, "preview.png"),
              previewBackPngPath: backPngRound,
              parentPreviewPngPath: parentPreviewPath,
              referenceThumbPath: c.preparedRef?.thumbPath || findExistingRefThumb(),
              referenceKind: refKindRound,
              referenceConsistencyThreshold: effectiveRefThreshold,
              editInstruction: editContext ? prompt : undefined,
              preservedFeatures: preservedToKeep.length > 0 ? preservedToKeep : undefined,
            });
            if (c.visualCritique.tokenUsage) {
              c.tokenUsage.critic.input += c.visualCritique.tokenUsage.input;
              c.tokenUsage.critic.output += c.visualCritique.tokenUsage.output;
              c.tokenUsage.critic.total += c.visualCritique.tokenUsage.total;
              c.tokenUsage.totalInput += c.visualCritique.tokenUsage.input;
              c.tokenUsage.totalOutput += c.visualCritique.tokenUsage.output;
              c.tokenUsage.totalTokens += c.visualCritique.tokenUsage.total;
            }
            c.saveSnapshotIfValid(`refine_${round}`);
            const rcRound = c.visualCritique.scores.referenceConsistency;
            const roundVerdict =
              c.visualCritique.verificationStatus === "unverified"
                ? "未校验"
                : c.visualCritique.pass
                  ? "PASS"
                  : "继续";
            onProgress(
              "visual_critique_done",
              `精修第 ${round} 轮复评：${c.visualCritique.scores.overall}/100${rcRound !== undefined ? ` · 原图一致 ${rcRound}/100` : ""} (${roundVerdict} · ${c.visualCritique.mode})`,
              {
                round,
                mode: c.visualCritique.mode,
                verificationStatus: c.visualCritique.verificationStatus,
                referenceKind: refKindRound,
                pass: c.visualCritique.pass,
                overall: c.visualCritique.scores.overall,
                referenceConsistency: rcRound,
                scores: c.visualCritique.scores,
                referenceComparison: c.visualCritique.referenceComparison,
                issues: c.visualCritique.issues,
              },
            );
            if (c.visualCritique.pass && c.latestCompile?.ok) break;
          }
        }
        return {
          summary: `Completed ${completedRounds} refinement round(s); final score ${c.visualCritique?.scores.overall ?? "--"}/100`,
          output: {
            rounds: completedRounds,
            finalScore: c.visualCritique?.scores.overall,
            finalPass: c.visualCritique?.pass,
          },
        };
      },
    },
    {
      id: "rig",
      label: "动作绑骨校验与自动修补 (Rig QA)",
      shouldSkip: (c) =>
        c.effectiveRemixMode === "kitbash" ? "Kitbash mode preserves external base mesh" : false,
      run: async (c) => {
        // Restore best watertight snapshot before rig finalization if latest refine broke compilation or regressed
        const bestBeforeRig = selectBestSnapshot(c.snapshots);
        if (bestBeforeRig) {
          const curScore =
            c.latestCompile?.ok
              ? computeCompositeQualityScore(
                  c.visualCritique?.scores.overall ?? c.latestCompile.rigQa.score,
                  c.latestCompile.rigQa.score,
                  c.latestCompile.rigQa.ok,
                )
              : -1;
          if (!c.latestCompile?.ok || bestBeforeRig.compositeScore > curScore) {
            for (const fname of ["source.sculta", "model.glb", "preview.png", "blueprint.svg", "rig.json"]) {
              const snapFile = path.join(bestBeforeRig.snapshotDir, fname);
              if (fs.existsSync(snapFile)) {
                fs.copyFileSync(snapFile, path.join(jobDir, fname));
              }
            }
            c.latestCompile = bestBeforeRig.compileResult;
            if (bestBeforeRig.visualCritique) c.visualCritique = bestBeforeRig.visualCritique;
            c.bestSnapshotRestored = {
              iteration: bestBeforeRig.iteration,
              compositeScore: bestBeforeRig.compositeScore,
            };
            onProgress(
              "best_snapshot_restored",
              `Best-of-N 择优回滚：恢复第 ${bestBeforeRig.iteration} 轮最高分水密快照 (综合分 ${bestBeforeRig.compositeScore})`,
              { iteration: bestBeforeRig.iteration, compositeScore: bestBeforeRig.compositeScore },
            );
          }
        }

        if (!c.latestCompile && fs.existsSync(c.sourcePath)) {
          c.latestCompile = await compileScultaInJobDir({
            jobDir,
            jobName,
            scultaSource: fs.readFileSync(c.sourcePath, "utf8"),
            scultaBin: config.scultaBin,
          });
        }

        // Deterministic Rig Auto-Patcher: automatically apply `# @bind` / `# @joint` hints when fixable issues remain
        if (
          c.latestCompile?.ok &&
          c.latestCompile.rigQa &&
          (!c.latestCompile.rigQa.ok || c.latestCompile.rigQa.unboundParts.length > 0) &&
          c.latestCompile.rigQa.autoFixHints.length > 0 &&
          fs.existsSync(c.sourcePath)
        ) {
          const originalSrc = fs.readFileSync(c.sourcePath, "utf8");
          const patchRes = applyRigAutoPatch(originalSrc, c.latestCompile.rigQa);
          if (patchRes.patched) {
            onProgress(
              "rig_auto_patch",
              `确定性 Rig Auto-Patcher 自动修补 ${patchRes.appliedHints.length} 项绑骨契约，正在零成本复编...`,
              { appliedHints: patchRes.appliedHints },
            );
            const recompiled = await compileScultaInJobDir({
              jobDir,
              jobName,
              scultaSource: patchRes.source,
              scultaBin: config.scultaBin,
            });
            if (recompiled.ok && recompiled.rigQa.score >= c.latestCompile.rigQa.score) {
              c.latestCompile = recompiled;
              c.rigAutoPatched = patchRes.appliedHints;
            } else {
              // Keep pre-patch source if recompile regressed
              fs.writeFileSync(c.sourcePath, originalSrc, "utf8");
            }
          }
        }

        // Optional Headless WebGL Kinematic Self-Check (opt-in via ENABLE_HEADLESS_WEBGL_QA=true)
        let webglQaSummary: string | undefined;
        if (config.enableHeadlessWebglQa && c.latestCompile?.ok && jobId) {
          try {
            const { chromium } = await import("playwright");
            const browser = await chromium.launch({
              headless: true,
              executablePath: config.browserExecutable || undefined,
              args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
            });
            try {
              const page = await browser.newPage({ viewport: { width: 960, height: 640 } });
              const base = `http://127.0.0.1:${config.port}`;
              const tokenQuery = options.internalRenderToken
                ? `?internalToken=${encodeURIComponent(options.internalRenderToken)}&tenantId=${encodeURIComponent(options.tenantId || "public")}`
                : "";
              const modelUrl = `${base}/api/v1/jobs/${jobId}/artifacts/model.glb${tokenQuery}`;
              const rigUrl = `${base}/api/v1/jobs/${jobId}/artifacts/rig.json${tokenQuery}`;
              await page.goto(base, { waitUntil: "domcontentloaded", timeout: 15_000 });
              await page.waitForFunction(
                () => Boolean((globalThis as unknown as { __NUWA_QA__?: { ready?: boolean } }).__NUWA_QA__?.ready),
                { timeout: 12_000 },
              );
              const report = await page.evaluate(
                async ({ mUrl, rUrl }) => {
                  const qa = (globalThis as unknown as {
                    __NUWA_QA__?: {
                      loadAsset: (m: string, r?: string) => Promise<void>;
                      runRigSelfCheck: () => { ok: boolean; score: number; detachedParts: string[] } | null;
                    };
                  }).__NUWA_QA__;
                  if (!qa) return null;
                  await qa.loadAsset(mUrl, rUrl);
                  return qa.runRigSelfCheck();
                },
                { mUrl: modelUrl, rUrl: rigUrl },
              );
              if (report) {
                webglQaSummary = `WebGL 5-Pose Self-Check ${report.score}/100 (${report.ok ? "PASS" : "WARN"}${
                  report.detachedParts.length ? `, detached: ${report.detachedParts.join(",")}` : ""
                })`;
                onProgress("webgl_rig_qa", webglQaSummary, { webglReport: report });
              }
            } finally {
              await browser.close();
            }
          } catch (err) {
            webglQaSummary = `Headless WebGL QA skipped (${err instanceof Error ? err.message.slice(0, 80) : "unavailable"})`;
          }
        }

        const rigQa = c.latestCompile?.rigQa;
        return {
          summary: rigQa
            ? `Rig QA ${rigQa.score}/100 (${rigQa.ok ? "PASS" : "WARN"} · ${rigQa.boundParts}/${rigQa.totalParts} parts bound${
                c.rigAutoPatched.length ? ` · auto-patched ${c.rigAutoPatched.length}` : ""
              }${webglQaSummary ? ` · ${webglQaSummary}` : ""})`
            : "No rig report",
          output: rigQa
            ? {
                ok: rigQa.ok,
                score: rigQa.score,
                archetype: rigQa.archetype,
                boundParts: rigQa.boundParts,
                unboundCount: rigQa.unboundParts.length,
                isolatedParts: rigQa.isolatedParts,
                autoPatchedCount: c.rigAutoPatched.length,
                webglQaSummary,
              }
            : undefined,
        };
      },
    },
    {
      id: "publish",
      label: "资产合并与发布",
      run: async (c) => {
        if (!c.latestCompile && fs.existsSync(c.sourcePath)) {
          c.latestCompile = await compileScultaInJobDir({
            jobDir,
            jobName,
            scultaSource: fs.readFileSync(c.sourcePath, "utf8"),
            scultaBin: config.scultaBin,
            skipRigQa: c.effectiveRemixMode === "kitbash",
          });
        }
        const merged = c.finalizeKitbashIfNeeded(true);
        return {
          summary: merged
            ? "Merged Kitbash GLB & published final artifacts"
            : "Published final watertight GLB, preview, blueprint & rig artifacts",
          output: {
            watertight: Boolean(c.latestCompile?.ok),
            kitbashMerged: merged,
          },
        };
      },
    },
  ];

  try {
    const pipelineRes = await runStagePipeline({
      stages,
      existingStages,
      ctx,
      onPersist: (updatedStages) => {
        onStagesUpdate?.(updatedStages);
      },
      onStageEvent: (ev, st) => {
        if (ev === "stage_started") {
          onProgress("pipeline_stage", `阶段开始：${st.label} (${st.id})`, {
            stageId: st.id,
            status: st.status,
            attempt: st.attempt,
          });
        }
      },
    });

    if (pipelineRes.status === "paused" && pipelineRes.checkpoint) {
      return {
        ok: true,
        waitingForCheckpoint: true,
        pausedStageId: pipelineRes.pausedStageId,
        checkpoint: pipelineRes.checkpoint,
        waitingForVisualQa: pipelineRes.checkpoint.kind === "visual_qa",
        stages: pipelineRes.stages,
        compileResult: ctx.latestCompile,
        visualCritique: ctx.visualCritique || undefined,
        tokenUsage: ctx.tokenUsage,
        referenceUsed: ctx.preparedRef
          ? {
              asset: ctx.preparedRef.asset,
              requestedMode: remixMode,
              effectiveMode: ctx.effectiveRemixMode,
            }
          : undefined,
        summary: ctx.assistantSummary || pipelineRes.checkpoint.message,
      };
    }

    if (pipelineRes.status === "failed") {
      const wasCancelled = Boolean(options.abortSignal?.aborted || pipelineRes.error?.includes("cancelled"));
      return {
        ok: false,
        cancelled: wasCancelled,
        stages: pipelineRes.stages,
        compileResult: ctx.latestCompile,
        visualCritique: ctx.visualCritique || undefined,
        tokenUsage: ctx.tokenUsage,
        summary: ctx.assistantSummary,
        error: pipelineRes.error || `Stage ${pipelineRes.failedStageId} failed`,
      };
    }

    return {
      ok: Boolean(ctx.latestCompile?.ok),
      stages: pipelineRes.stages,
      compileResult: ctx.latestCompile,
      visualCritique: ctx.visualCritique || undefined,
      bestSnapshotRestored: ctx.bestSnapshotRestored,
      rigAutoPatched: ctx.rigAutoPatched.length > 0 ? ctx.rigAutoPatched : undefined,
      tokenUsage: ctx.tokenUsage,
      referenceUsed: ctx.preparedRef
        ? {
            asset: ctx.preparedRef.asset,
            requestedMode: remixMode,
            effectiveMode: ctx.effectiveRemixMode,
          }
        : undefined,
      summary: ctx.assistantSummary || "Pi 3D modeling pipeline completed.",
      error: ctx.latestCompile?.ok
        ? undefined
        : "Pi pipeline finished without a valid watertight Sculta build.",
    };
  } finally {
    ctx.sessionHandle?.dispose();
  }
}
