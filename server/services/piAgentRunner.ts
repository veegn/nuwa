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
  type ScultaCompileResult,
} from "./scultaCompiler.js";
import {
  readArchetypeTemplateSource,
  routeArchetypeFromPrompt,
  type ArchetypeRoute,
  type ModelArchetype,
} from "./archetypeRouter.js";
import { resolveLlmRuntime, type ResolvedLlmSummary } from "./llmConfig.js";
import {
  prepareReferenceInJobDir,
  type CcReferenceAsset,
  type PreparedReferenceFiles,
  type RemixMode,
} from "./referenceSearch.js";
import { generateTurnaroundReference } from "./turnaroundGenerator.js";
import { inspectGlbBounds, mergeBaseAndAddonsGlb, type GlbBoundsReport } from "./glbKitbasher.js";
import {
  runStagePipeline,
  type JobStageRecord,
  type PipelineStageDefinition,
  type PipelineStageId,
} from "./modelingPipeline.js";
import {
  runIndependentVisualCritique,
  type VisualCritiqueResult,
} from "./visualCritic.js";
import type { SaasConfig } from "../config.js";

export interface PiEditContext {
  parentJobId: string;
  parentName: string;
  parentVersion: number;
  nextVersion: number;
  parentPrompt?: string;
  parentPreviewFilename?: string;
  preservedKitbashGlbPath?: string;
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
  existingStages?: JobStageRecord[];
  config: SaasConfig;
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
  waitingForCheckpoint?: boolean;
  pausedStageId?: PipelineStageId;
  checkpoint?: StageHitlCheckpoint;
  waitingForVisualQa?: boolean;
  stages: JobStageRecord[];
  compileResult: ScultaCompileResult | null;
  visualCritique?: VisualCritiqueResult;
  referenceUsed?: {
    asset: CcReferenceAsset;
    requestedMode: RemixMode;
    effectiveMode: RemixMode;
  };
  summary: string;
  error?: string;
}

const VERIFIED_SCULTA_MINI_EXAMPLE = `
# Verified Sculta-Pipe 0.4.7 Multi-Part Organic & Rigged Sculpting Idioms (compiles cleanly with --scene --strict):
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
  return resolveLlmRuntime(config.llm).summary;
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
  sessionHandle: SandboxedPiSessionHandle | null;
  assistantSummary: string;
  getOrCreateSession: () => Promise<SandboxedPiSessionHandle>;
  finalizeKitbashIfNeeded: (emitProgress?: boolean) => boolean;
}

/**
 * Stage helper: build the structured authoring / incremental-edit prompt.
 */
function buildAuthoringPrompt(
  ctx: ModelingPipelineContext,
  scultaSpecBundle: string,
  goldenTemplateSource?: string,
): string {
  const { editContext, prompt } = ctx.options;
  const referenceBlock: string[] = [];

  if (ctx.preparedRef) {
    referenceBlock.push(
      "",
      `=== REFERENCE ASSET (${ctx.preparedRef.asset.license} · ${ctx.preparedRef.asset.provider}) ===`,
      `Title: ${ctx.preparedRef.asset.title} | Author: ${ctx.preparedRef.asset.author} | License: ${ctx.preparedRef.asset.licenseLabel}`,
      `Attribution: ${ctx.preparedRef.asset.attribution}`,
    );
    if (ctx.preparedRef.thumbFilename) {
      referenceBlock.push(
        `4-View / Turnaround Reference Image in workspace: \`${ctx.preparedRef.thumbFilename}\` — CALL \`read("${ctx.preparedRef.thumbFilename}")\` FIRST!`,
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
        "REMIX MODE: **4-VIEW / TURNAROUND VISUAL REBUILD** — Inspect ALL orthographic views visible in `ref_thumb.*` (Front, Side, Back, Top / 3/4) to match exact head-to-body ratio, side-profile spine & snout depth, limb attachments, outfit layers, and color palette cleanly inside `source.sculta` (Sculta Z-up, `-Y` front, watertight + rigged)!",
      );
    }
  }

  const existingEditSource =
    editContext && fs.existsSync(ctx.sourcePath) ? fs.readFileSync(ctx.sourcePath, "utf8") : "";

  if (editContext) {
    return [
      "You are the Nuwa SaaS 3D Modeling Agent performing an **INCREMENTAL SECONDARY EDIT** on an already-compiled, watertight 3D model.",
      `Editing lineage: \`${editContext.parentName}\` (v${editContext.parentVersion}) -> **v${editContext.nextVersion}**.`,
      ...(editContext.parentPrompt ? [`Original model description: ${editContext.parentPrompt}`] : []),
      ...(ctx.kitbashBaseGlbPath && ctx.refBounds
        ? [
            "",
            "=== PRESERVED GLB KITBASH BASE (`ref.glb`) ===",
            `Base GLB Bounding Box (Sculta Z-up, front=-Y, floor z=0): X=[${ctx.refBounds.normalizedScultaBbox.minX}..${ctx.refBounds.normalizedScultaBbox.maxX}], Y=[${ctx.refBounds.normalizedScultaBbox.minY}..${ctx.refBounds.normalizedScultaBbox.maxY}], Z=[${ctx.refBounds.normalizedScultaBbox.minZ}..${ctx.refBounds.normalizedScultaBbox.maxZ}].`,
            "Remember: `source.sculta` contains ONLY the parametric add-ons merged onto `ref.glb` automatically after compile.",
          ]
        : []),
      "",
      `=== CURRENT v${editContext.parentVersion} \`source.sculta\` (ALREADY IN WORKSPACE — DO NOT RE-READ UNLESS NEEDED) ===`,
      "```sculta",
      existingEditSource,
      "```",
      "",
      "=== STRICT INCREMENTAL EDIT RULES (MUST FOLLOW) ===",
      "1. **SURGICAL DIFF FIRST**: Go straight to calling `edit` on `source.sculta` to modify ONLY the specific parts, colors, sizes, poses, or accessories requested by the user! Preserve ALL untouched body parts, proportions, materials, and grounding (`z = 0`).",
      "2. **PRESERVE & EXTEND RIGGING**: Keep existing `# @archetype`, `# @joint`, and `# @bind` lines intact. Whenever you add a new named part, add a matching `# @bind <part_name> <nearest_joint>` comment.",
      "3. **USE `#` COMMENTS ONLY**: Never write `//` comments in Sculta-Pipe 0.4.7 (`//` is integer division). Keep movable left/right limbs/ears/wings as separate named parts.",
      "4. Call `sculta_build_and_qa` to compile and verify `WT=ok NM=0 B=0` and zero `severeWarnings`.",
      `5. Call \`read("preview.png")\` to visually verify the NEW v${editContext.nextVersion} quad views (Front/Right/Top/ISO).`,
      "6. End your final reply with `QA_VERDICT: PASS` only after the new `preview.png` passes visual QA.",
      "",
      "=== SCULTA-PIPE 0.4.7 SYNTAX REFERENCE ===",
      scultaSpecBundle,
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
    "=== ORGANIC SCULPTING & CRAFTSMANSHIP RULES (ANTI-PRIMITIVE QUALITY BAR) ===",
    "- **NEVER stack raw spheres & cylinders!** Melt organic body clusters (cranium + cheeks + snout, chest + waist + haunch, upper leg + paw) seamlessly via `| add(...) | remesh(voxel_size=0.011) | smooth(55)` so silhouettes read like sculpted vinyl/clay toys.",
    "- **Use expressive curves & deformations**: use `deform(\"bend\", axis=\"x\", angle=16, subdivs=8)` and `deform(\"taper\", axis=\"z\", factor=...)` for curved ears, bushy teardrop tails (`revolve(...) | deform(\"bend\", ...)`), scarves, capes, horns, and hair tufts.",
    "- **Use `extrude2d` + `bevel` or `sweep` for crisp props/clothing** (goggles, badges, collars, swords, shields, pedestals, belts) instead of crude cylinders.",
    "- **Bake smooth fur/color gradients & subtle crevice AO** on major organic parts via `| vcolor(low=(r,g,b), high=(r,g,b), axis=\"z\", ao=0.16) | mat(\"name\", color=(1.0, 1.0, 1.0), roughness=0.88)` (ALWAYS use `color=(1.0, 1.0, 1.0)` on `mat(...)` when `vcolor` is applied).",
    "- **Expressive faces**: give eyes tiny bright white catchlight spheres (`eye_catch_left` / `eye_catch_right`) and sculpted brows/muzzle contours; note `capsule()` does NOT exist in Sculta 0.4.7 (use `tube(...)` or scaled `sphere(...)` instead).",
    "",
    "=== SCULTA-PIPE 0.4.7 SYNTAX REFERENCE ===",
    scultaSpecBundle,
    "",
    "=== FAST EXECUTION & VISUAL SELF-QA PROTOCOL ===",
    ...(ctx.preparedRef?.thumbFilename
      ? [`0. FIRST call \`read("${ctx.preparedRef.thumbFilename}")\` to inspect the 4-view reference sheet.`]
      : []),
    "1. Write a refined, clay-sculpted, multi-part `source.sculta` using `remesh`, `deform`, `nurbs`/`sweep`, and `vcolor` gradients (use `#` comments, never `//`; keep movable left/right limbs, wings, ears, and legs as separate named parts).",
    "2. Call `sculta_build_and_qa` and verify `WT=ok NM=0 B=0` and zero `severeWarnings`.",
    "3. Call `read` on `preview.png` to inspect Front (F), Right (R), Top (T), and ISO views.",
    "4. If ANY visual flaw exists, edit `source.sculta`, re-run `sculta_build_and_qa`, and re-read `preview.png` before finishing.",
    "5. End your final reply with `QA_VERDICT: PASS` only after the latest `preview.png` passes visual inspection.",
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
  const { jobId, jobDir, jobName, editContext, config, onProgress, onStream } = ctx.options;
  const llmRuntime = resolveLlmRuntime(config.llm);
  if (!llmRuntime.summary.configured || !llmRuntime.model) {
    throw new Error(
      "No LLM endpoint/API key configured. Set LLM_BASE_URL + LLM_API_KEY + LLM_MODEL (or an official key like ANTHROPIC_API_KEY / GEMINI_API_KEY / OPENAI_API_KEY) in .env.",
    );
  }

  let inspectedLatestPreview = false;

  const scultaSpecTool = defineTool({
    name: "sculta_spec",
    label: "Read Sculta-Pipe 0.4.7 Syntax Spec",
    description:
      "Read official Sculta-Pipe 0.4.7 syntax documentation for a topic (`main`, `curves`, `scene`, `deform`, `uv`, `remesh`) without shell access.",
    promptSnippet: "Inspect Sculta-Pipe 0.4.7 operators and parameters for main/curves/scene/deform/uv/remesh.",
    parameters: Type.Object({
      topic: Type.Optional(
        Type.Union([
          Type.Literal("main"),
          Type.Literal("curves"),
          Type.Literal("scene"),
          Type.Literal("deform"),
          Type.Literal("uv"),
          Type.Literal("remesh"),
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

  const promptWithTimeout = async (text: string): Promise<void> => {
    const remainingMs = Math.max(15_000, config.jobTimeoutMs - (Date.now() - ctx.startedAt));
    let timer: ReturnType<typeof setTimeout> | undefined;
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
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  return {
    promptWithTimeout,
    getSummary: () => ctx.assistantSummary,
    getInspectedLatestPreview: () => inspectedLatestPreview,
    dispose: () => {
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
    existingStages,
    config,
    onStagesUpdate,
    onProgress,
  } = options;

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
    sessionHandle: null,
    assistantSummary: "",
    getOrCreateSession: async () => {
      if (!ctx.sessionHandle) {
        ctx.sessionHandle = await createSandboxedPiSession(ctx);
      }
      return ctx.sessionHandle;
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
            onProgress(
              "reference_search",
              `正在通过 ${config.imageLlm.model} 生成四视图候选参考图...`,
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
          onProgress("reference_search", `Generating 4-view turnaround sheet via ${config.imageLlm.model}...`);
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

        const goldenTemplateSource = baseScultaSource || readArchetypeTemplateSource(c.route);
        const scultaSpecBundle = await getScultaSpecBundle(config.scultaBin);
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
        const artifactBase = jobId ? `/api/v1/jobs/${jobId}/artifacts` : "";
        return {
          kind: "visual_qa",
          title: "初版 v1 人工视觉验收 (HITL 2/2)",
          message: `初版水密通过 (${c.latestCompile.watertight.checkedParts} 部件 · ${c.latestCompile.jointCount} 关节)，请在 3D 视口检查并决定「直接交付」或「注入纠偏意见」`,
          createdAt: new Date().toISOString(),
          visualQa: {
            iteration: Math.max(1, c.previewIteration),
            previewUrl: `${artifactBase}/preview.png?v=hitl1`,
            modelUrl: `${artifactBase}/model.glb?v=hitl1`,
            rigUrl: fs.existsSync(path.join(jobDir, "rig.json"))
              ? `${artifactBase}/rig.json?v=hitl1`
              : undefined,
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
        onProgress("visual_critique", "独立视觉评审员正在评估四视图剪影、比例、接地与配色...");
        const critique = await runIndependentVisualCritique({
          config,
          prompt,
          archetype: c.route.archetype,
          compileResult: c.latestCompile,
          previewPngPath: c.latestCompile?.files.previewPng || path.join(jobDir, "preview.png"),
          referenceThumbPath: c.preparedRef?.thumbPath || findExistingRefThumb(),
          editInstruction: editContext ? prompt : undefined,
        });
        c.visualCritique = critique;
        onProgress(
          "visual_critique_done",
          `独立视觉评审：${critique.scores.overall}/100 (${critique.pass ? "PASS" : "需精修"} · ${critique.mode}) — ${critique.summary}`,
          {
            mode: critique.mode,
            pass: critique.pass,
            scores: critique.scores,
            issues: critique.issues,
          },
        );
        return {
          summary: `${critique.scores.overall}/100 (${critique.pass ? "PASS" : "REVISE"} · ${critique.mode})`,
          output: {
            mode: critique.mode,
            pass: critique.pass,
            scores: critique.scores,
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

          const scoreLine = c.visualCritique
            ? `Rubric Scores — Silhouette: ${c.visualCritique.scores.silhouette}, Proportion: ${c.visualCritique.scores.proportion}, Part Separation: ${c.visualCritique.scores.partSeparation}, Grounding: ${c.visualCritique.scores.grounding}, Palette: ${c.visualCritique.scores.palette} (Overall: ${c.visualCritique.scores.overall}/${c.visualCritique.threshold}).`
            : "";

          const fixPrompt = [
            `Independent Visual Critic Refinement Round ${round}/${config.maxRefinementRounds} — DO NOT STOP YET.`,
            scoreLine,
            "An independent art-director visual review of your latest `preview.png` identified these concrete issues to fix:",
            ...issues.map((item, idx) => `${idx + 1}. ${item}`),
            "",
            "Required actions right now:",
            "- Edit `source.sculta` to resolve EVERY defect above (deeply overlap connected body parts, ground cleanly to z = 0, use sculpted `revolve`/`bezier + sweep`/`remesh`/`deform`, and keep multi-material named parts).",
            "- Call `sculta_build_and_qa` and verify `WT=ok NM=0 B=0` with zero `severeWarnings` and passing Rig QA.",
            "- Call `read` on the newly generated `preview.png` to confirm the fix visually.",
            "- Finish with a concise summary ending with `QA_VERDICT: PASS`.",
          ].join("\n");

          const handle = await c.getOrCreateSession();
          await handle.promptWithTimeout(fixPrompt);
          completedRounds = round;

          if (fs.existsSync(c.sourcePath)) {
            // Re-run independent critic on the updated preview!
            c.visualCritique = await runIndependentVisualCritique({
              config,
              prompt,
              archetype: c.route.archetype,
              compileResult: c.latestCompile,
              previewPngPath: c.latestCompile?.files.previewPng || path.join(jobDir, "preview.png"),
              referenceThumbPath: c.preparedRef?.thumbPath || findExistingRefThumb(),
              editInstruction: editContext ? prompt : undefined,
            });
            onProgress(
              "visual_critique_done",
              `精修第 ${round} 轮复评：${c.visualCritique.scores.overall}/100 (${c.visualCritique.pass ? "PASS" : "继续"} · ${c.visualCritique.mode})`,
              {
                round,
                mode: c.visualCritique.mode,
                pass: c.visualCritique.pass,
                scores: c.visualCritique.scores,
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
      label: "动作绑骨校验 (Rig QA)",
      shouldSkip: (c) =>
        c.effectiveRemixMode === "kitbash" ? "Kitbash mode preserves external base mesh" : false,
      run: async (c) => {
        if (!c.latestCompile && fs.existsSync(c.sourcePath)) {
          c.latestCompile = await compileScultaInJobDir({
            jobDir,
            jobName,
            scultaSource: fs.readFileSync(c.sourcePath, "utf8"),
            scultaBin: config.scultaBin,
          });
        }
        const rigQa = c.latestCompile?.rigQa;
        return {
          summary: rigQa
            ? `Rig QA ${rigQa.score}/100 (${rigQa.ok ? "PASS" : "WARN"} · ${rigQa.boundParts}/${rigQa.totalParts} parts bound)`
            : "No rig report",
          output: rigQa
            ? {
                ok: rigQa.ok,
                score: rigQa.score,
                archetype: rigQa.archetype,
                boundParts: rigQa.boundParts,
                unboundCount: rigQa.unboundParts.length,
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
      return {
        ok: false,
        stages: pipelineRes.stages,
        compileResult: ctx.latestCompile,
        visualCritique: ctx.visualCritique || undefined,
        summary: ctx.assistantSummary,
        error: pipelineRes.error || `Stage ${pipelineRes.failedStageId} failed`,
      };
    }

    return {
      ok: Boolean(ctx.latestCompile?.ok),
      stages: pipelineRes.stages,
      compileResult: ctx.latestCompile,
      visualCritique: ctx.visualCritique || undefined,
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
