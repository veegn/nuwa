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
  type ModelArchetype,
} from "./archetypeRouter.js";
import { resolveLlmRuntime, type ResolvedLlmSummary } from "./llmConfig.js";
import {
  prepareReferenceInJobDir,
  searchCcReferences,
  type CcReferenceAsset,
  type PreparedReferenceFiles,
  type RemixMode,
} from "./referenceSearch.js";
import { inspectGlbBounds, mergeBaseAndAddonsGlb, type GlbBoundsReport } from "./glbKitbasher.js";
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

export interface PiAgentRunOptions {
  jobId?: string;
  jobDir: string;
  jobName: string;
  prompt: string;
  baseScultaSource?: string;
  editContext?: PiEditContext;
  archetypeOverride?: ModelArchetype;
  pauseForHumanVisualQa?: boolean;
  referenceAsset?: CcReferenceAsset;
  autoSearchReference?: boolean;
  remixMode?: RemixMode;
  config: SaasConfig;
  onProgress: (stage: string, message: string, data?: Record<string, unknown>) => void;
  onStream?: (kind: "code" | "thought" | "status", content: string, parts?: string[], fullCode?: string) => void;
}

export interface PiAgentRunResult {
  ok: boolean;
  waitingForVisualQa?: boolean;
  compileResult: ScultaCompileResult | null;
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
# 1. Smooth sculpted torso via revolve() (r=0 at top & bottom to cap cleanly)
body = revolve([(0, 0.25), (0.14, 0.35), (0.18, 0.55), (0.12, 0.72), (0, 0.78)], segs=36) | scale(0.85, 1.35, 1.0) | smooth(45) | mat("crimson_body", color=(0.82, 0.16, 0.12), roughness=0.45)
# 2. Curved neck + head + beak (all bound to head so facial features never detach!)
_neck_path = bezier([(0, -0.10, 0.68), (0, -0.22, 0.85), (0, -0.18, 1.02), (0, -0.24, 1.12)], segs=24)
neck = tube(_neck_path, r=0.055) | smooth(45) | mat("flame_orange", color=(0.94, 0.42, 0.14), roughness=0.45)
head_main = sphere(0.085, segs=28, rings=20) | move(0, -0.24, 1.14) | smooth(45) | mat("gold_head", color=(0.96, 0.68, 0.18), roughness=0.4)
beak = cone(0.038, 0.004, 0.11, segs=20) | rot(95, 0, 0) | move(0, -0.32, 1.13) | smooth(40) | mat("gold_beak", color=(0.98, 0.76, 0.22), metallic=0.4, roughness=0.28)
# 3. Separable left & right movable wings via helper def(s=1) (NEVER merge movable wings/arms/ears/legs with mirror("x")!)
def make_wing(s=1) = sweep([(-0.09, 0), (0, 0.025), (0.09, 0), (0, -0.025)], bezier([(s*0.10, 0.0, 0.60), (s*0.38, 0.04, 0.86), (s*0.68, 0.08, 1.12), (s*0.88, 0.04, 1.24)], segs=20), scale_end=0.18) | smooth(45)
left_wing = make_wing(-1) | mat("flame_wing", color=(0.96, 0.36, 0.12), roughness=0.40)
right_wing = make_wing(1) | mat("flame_wing", color=(0.96, 0.36, 0.12), roughness=0.40)
# 4. Flowing tail plume bound to tail joint
tail_center = sweep([(-0.045, 0), (0, 0.015), (0.045, 0), (0, -0.015)], bezier([(0, 0.12, 0.45), (0, 0.42, 0.35), (0, 0.62, 0.14), (0, 0.75, 0.04)], segs=24), scale_end=0.15) | smooth(45) | mat("gold_plume", color=(0.98, 0.74, 0.18), metallic=0.35, roughness=0.30)
# 5. Grounded base strictly at z = 0
perch_base = cyl(0.24, 0.08, segs=36) | bevel("top_rim", 0.02, segs=3) | align_z0(0.0) | smooth(40) | mat("obsidian_base", color=(0.16, 0.17, 0.22), roughness=0.65)
`.trim();

/**
 * Inspect current non-sensitive LLM runtime status (for `/api/health` and `/api/v1/meta`).
 */
export function getLlmStatus(config: SaasConfig): ResolvedLlmSummary {
  return resolveLlmRuntime(config.llm).summary;
}

function needsVisualRefinement(
  latestCompile: ScultaCompileResult | null,
  inspectedLatestPreview: boolean,
  assistantSummary: string,
): string[] {
  const reasons: string[] = [];

  if (!latestCompile || !latestCompile.ok) {
    reasons.push("No passing watertight build exists yet. Fix source.sculta and call sculta_build_and_qa.");
    return reasons;
  }

  if (!inspectedLatestPreview) {
    reasons.push("You have not called `read` on `preview.png` after the latest compile.");
  }

  if (latestCompile.quality.severeWarnings.length > 0) {
    for (const w of latestCompile.quality.severeWarnings) {
      reasons.push(`Geometry QA warning: ${w}`);
    }
  }

  const verdictPass = /QA_VERDICT:\s*PASS\b/i.test(assistantSummary);
  const verdictFail = /QA_VERDICT:\s*FAIL\b/i.test(assistantSummary);
  const admittedUnfixedDefect =
    /(尚未达到|未达到.*标准|明显间隙|存在间隙|悬空|脱节|不连贯|not yet met|still has gaps|floating|disconnected)/i.test(
      assistantSummary,
    );

  if (verdictFail || admittedUnfixedDefect || !verdictPass) {
    reasons.push(
      "Your summary either admitted unresolved visual defects (gaps/floating/mismatch) or omitted `QA_VERDICT: PASS`. Never stop with known visual defects—fix `source.sculta`, re-run `sculta_build_and_qa`, re-read `preview.png`, and confirm `QA_VERDICT: PASS`.",
    );
  }

  return reasons;
}

/**
 * Execute `@mariozechner/pi-coding-agent` headlessly inside a strictly isolated per-job directory.
 *
 * Security boundary for third-party SaaS:
 * - Raw `bash` is explicitly disabled (`tools: ["read", "write", "edit", "sculta_spec", "sculta_build_and_qa"]`).
 * - Pi receives the exact Sculta-Pipe 0.4.7 spec & verified idioms up front, can query `sculta_spec`
 *   read-only, compiles via `sculta_build_and_qa`, visually inspects `preview.png` via `read`, and is
 *   enforced through a Visual Self-QA refinement loop until geometry quality & visual inspection pass.
 */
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
    if (targetPath.includes("ref_thumb")) return `观察 CC 参考图：${targetPath}`;
    return targetPath ? `读取工作区文件：${targetPath}` : "读取工作区文件";
  }
  if (toolName === "write") return `编写 3D 建模脚本：${targetPath || "source.sculta"}`;
  if (toolName === "edit") return `精修纠偏 3D 脚本：${targetPath || "source.sculta"}`;
  if (toolName === "sculta_spec") return `查阅 Sculta 语法手册 (${String(rec.topic || "main")})`;
  if (toolName === "sculta_build_and_qa") return "执行 sculta-3d 水密编译与四视图渲染";
  return `Pi 执行工具：${toolName}`;
}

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
    pauseForHumanVisualQa = false,
    referenceAsset,
    autoSearchReference,
    remixMode = "rebuild",
    config,
    onProgress,
    onStream,
  } = options;

  if (!config.enablePiAgent) {
    return {
      ok: false,
      compileResult: null,
      summary: "",
      error: "Headless Pi Agent mode is disabled on this server (ENABLE_PI_AGENT=false).",
    };
  }

  const llmRuntime = resolveLlmRuntime(config.llm);
  if (!llmRuntime.summary.configured || !llmRuntime.model) {
    return {
      ok: false,
      compileResult: null,
      summary: "",
      error:
        "No LLM endpoint/API key configured. Set LLM_BASE_URL + LLM_API_KEY + LLM_MODEL (or an official key like ANTHROPIC_API_KEY / GEMINI_API_KEY / OPENAI_API_KEY) in .env. Direct .sculta compilation and template jobs work without an LLM key.",
    };
  }

  fs.mkdirSync(jobDir, { recursive: true });
  const sourcePath = path.join(jobDir, "source.sculta");
  if (baseScultaSource) {
    fs.writeFileSync(sourcePath, baseScultaSource, "utf8");
  }

  // Optional Online CC0/CC-BY Reference Retrieval & Preparation
  let selectedRef: CcReferenceAsset | undefined = referenceAsset;
  if (!selectedRef && autoSearchReference) {
    onProgress("reference_search", "Searching public CC0/CC-BY 3D catalogs for visual reference...");
    const found = await searchCcReferences(prompt, {
      limit: 5,
      polyPizzaApiKey: config.polyPizzaApiKey,
      sketchfabApiToken: config.sketchfabApiToken,
    });
    if (found.results.length > 0) {
      selectedRef =
        remixMode === "kitbash"
          ? found.results.find((r) => r.supportsKitbash) || found.results[0]
          : found.results[0];
    }
  }

  let preparedRef: PreparedReferenceFiles | null = null;
  let refBounds: GlbBoundsReport | null = null;
  let effectiveRemixMode: RemixMode = remixMode;
  let kitbashBaseGlbPath: string | undefined;

  if (editContext) {
    // Incremental Edit Mode: parent source.sculta (and optional parent_preview.png / ref.glb) are already in jobDir
    if (editContext.preservedKitbashGlbPath && fs.existsSync(editContext.preservedKitbashGlbPath)) {
      try {
        refBounds = inspectGlbBounds(editContext.preservedKitbashGlbPath);
        effectiveRemixMode = "kitbash";
        kitbashBaseGlbPath = editContext.preservedKitbashGlbPath;
      } catch {
        // Non-fatal fallback
      }
    }
    const existingCode = fs.existsSync(sourcePath) ? fs.readFileSync(sourcePath, "utf8") : "";
    const existingParts = extractScultaPartNames(existingCode);
    const artifactBase = jobId ? `/api/v1/jobs/${jobId}/artifacts` : "";
    onProgress(
      "edit_base_ready",
      `已载入原版 ${editContext.parentName} (v${editContext.parentVersion} · ${existingParts.length} 部件)，准备增量修改至 v${editContext.nextVersion}`,
      {
        parentJobId: editContext.parentJobId,
        parentVersion: editContext.parentVersion,
        nextVersion: editContext.nextVersion,
        parts: existingParts,
        parentPreviewUrl:
          editContext.parentPreviewFilename && artifactBase
            ? `${artifactBase}/${editContext.parentPreviewFilename}`
            : undefined,
        refGlbUrl: kitbashBaseGlbPath && artifactBase ? `${artifactBase}/ref.glb` : undefined,
      },
    );
    if (onStream && existingCode) {
      onStream("code", existingCode.split(/\r?\n/).slice(-22).join("\n"), existingParts, existingCode.slice(0, 24000));
    }
  } else if (selectedRef) {
    onProgress(
      "reference_prepare",
      `Preparing CC reference "${selectedRef.title}" (${selectedRef.license}, ${selectedRef.provider})...`,
      { title: selectedRef.title, license: selectedRef.license, provider: selectedRef.provider },
    );
    try {
      preparedRef = await prepareReferenceInJobDir({
        asset: selectedRef,
        jobDir,
        wantGlb: remixMode === "kitbash",
        maxGlbBytes: config.maxReferenceGlbBytes,
        sketchfabApiToken: config.sketchfabApiToken,
        polyPizzaApiKey: config.polyPizzaApiKey,
      });
      if (remixMode === "kitbash" && preparedRef.glbPath) {
        refBounds = inspectGlbBounds(preparedRef.glbPath);
        effectiveRemixMode = "kitbash";
        kitbashBaseGlbPath = preparedRef.glbPath;
      } else {
        effectiveRemixMode = "rebuild";
      }
      const artifactBase = jobId ? `/api/v1/jobs/${jobId}/artifacts` : "";
      onProgress(
        "reference_ready",
        `CC 参考就绪：“${preparedRef.asset.title}” (${preparedRef.asset.license})`,
        {
          title: preparedRef.asset.title,
          license: preparedRef.asset.license,
          provider: preparedRef.asset.provider,
          effectiveMode: effectiveRemixMode,
          thumbUrl:
            preparedRef.thumbFilename && artifactBase
              ? `${artifactBase}/${preparedRef.thumbFilename}`
              : undefined,
          refGlbUrl:
            preparedRef.glbPath && artifactBase ? `${artifactBase}/ref.glb` : undefined,
        },
      );
    } catch (err) {
      onProgress(
        "reference_warning",
        `Reference download skipped (${err instanceof Error ? err.message : String(err)}); continuing with Golden Template.`,
      );
      preparedRef = null;
    }
  }

  let latestCompile: ScultaCompileResult | null = null;
  let inspectedLatestPreview = false;
  let previewIteration = 0;

  // Read-only Sculta spec lookup tool (safe replacement for `bash` running `sculta-3d spec`)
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
      return {
        content: [{ type: "text", text }],
        details: { topic },
      };
    },
  });

  // Job-scoped Sculta compile & QA tool — prevents path escape outside jobDir
  const jobScultaTool = defineTool({
    name: "sculta_build_and_qa",
    label: "Compile Sculta Model & Run Watertight + Geometry QA",
    description:
      "Compile source.sculta inside the isolated job workspace into model.glb, 1024px quad preview.png, blueprint.svg, and rig.json. Returns watertightness, bounding box, and geometry quality warnings. Always inspect preview.png via read after compiling.",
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
      if (!fs.existsSync(sourcePath)) {
        return {
          content: [{ type: "text", text: "Error: source.sculta does not exist yet. Write source.sculta first." }],
          details: { ok: false, elapsedMs: 0 },
        };
      }
      const code = fs.readFileSync(sourcePath, "utf8");
      onProgress("compiling", "Compiling source.sculta with sculta-3d CLI...");
      const res = await compileScultaInJobDir({
        jobDir,
        jobName,
        scultaSource: code,
        scultaBin: config.scultaBin,
        previewSize: params.size ?? 1024,
        skipRigQa: effectiveRemixMode === "kitbash",
      });
      latestCompile = res;
      inspectedLatestPreview = false;

      if (res.ok) {
        previewIteration++;
        // Save per-iteration quad snapshot (preview_v1.png .. preview_v6.png) for live visual gallery
        const iterFile = previewIteration <= 6 ? `preview_v${previewIteration}.png` : "preview.png";
        if (previewIteration <= 6 && fs.existsSync(res.files.previewPng)) {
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
          `第 ${previewIteration} 轮水密通过 (${res.elapsedMs}ms · ${res.watertight.checkedParts} 部件 · ${res.jointCount} 关节 · Rig QA ${res.rigQa.score}/100)，实时推送 3D 预览并开始视觉自检`,
          {
            iteration: previewIteration,
            ok: true,
            elapsedMs: res.elapsedMs,
            checkedParts: res.watertight.checkedParts,
            distinctMaterials: res.quality.distinctMaterials,
            jointCount: res.jointCount,
            rigQaScore: res.rigQa.score,
            rigQaOk: res.rigQa.ok,
            qualityWarnings: res.quality.warnings,
            parts: partNames,
            modelUrl: artifactBase ? `${artifactBase}/model.glb?v=${previewIteration}` : undefined,
            rigUrl: artifactBase ? `${artifactBase}/rig.json?v=${previewIteration}` : undefined,
            previewUrl: artifactBase ? `${artifactBase}/${iterFile}?v=${previewIteration}` : undefined,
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
            ? "Call `read` on `preview.png` right now to visually inspect front/right/top/iso views. Fix ALL severeWarnings and any visual gaps, floating parts, or poor proportions before finishing."
            : "Fix the Sculta syntax or geometry error in source.sculta (use `sculta_spec` if unsure about syntax) and call sculta_build_and_qa again.",
        },
        null,
        2,
      );
      return {
        content: [{ type: "text", text: summary }],
        details: { ok: res.ok, elapsedMs: res.elapsedMs },
      };
    },
  });

  // Route prompt to its authentic anatomical archetype (`quadruped` / `avian` / `aquatic` / `biped`)
  // and load ONLY the matching visually-verified Golden Template so low-thinking LLMs produce refined results fast.
  const route = routeArchetypeFromPrompt(prompt, process.cwd(), archetypeOverride);
  const goldenTemplateSource = baseScultaSource || readArchetypeTemplateSource(route);
  const scultaSpecBundle = await getScultaSpecBundle(config.scultaBin);

  const loader = new DefaultResourceLoader({
    cwd: jobDir,
    agentDir: getAgentDir(),
  });
  await loader.reload();

  onProgress(
    "agent_init",
    editContext
      ? `启动增量编辑会话 (${llmRuntime.summary.provider}/${llmRuntime.summary.modelId} · v${editContext.parentVersion} → v${editContext.nextVersion})...`
      : `Starting sandboxed Pi 3D session (${llmRuntime.summary.provider}/${llmRuntime.summary.modelId}, archetype=${route.archetype})...`,
    {
      provider: llmRuntime.summary.provider,
      modelId: llmRuntime.summary.modelId,
      archetype: route.archetype,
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

  let assistantSummary = "";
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
            // When Pi is streaming `write`, rawCode IS the growing full source.sculta for live 3D rendering!
            const liveFullCode = block.name === "write" ? rawCode.slice(0, 24000) : undefined;
            onStream("code", tail, extractScultaPartNames(rawCode), liveFullCode);
          }
        }
      }
    } else if (event.type === "tool_execution_start") {
      liveThoughtBuffer = "";
      onProgress("agent_tool", describeToolAction(event.toolName, event.args), {
        toolName: event.toolName,
      });
      if (event.toolName === "write" && onStream) {
        const content = (event.args as Record<string, unknown> | undefined)?.content;
        if (typeof content === "string") {
          const tail = content.split(/\r?\n/).slice(-22).join("\n");
          onStream("code", tail, extractScultaPartNames(content), content.slice(0, 24000));
        }
      }
      if (event.toolName === "read") {
        const argsJson = JSON.stringify(event.args || {});
        if (argsJson.includes("preview.png") && !argsJson.includes("parent_preview.png")) {
          inspectedLatestPreview = true;
        }
      }
    } else if (event.type === "tool_execution_end") {
      if ((event.toolName === "edit" || event.toolName === "write") && onStream && fs.existsSync(sourcePath)) {
        try {
          const updatedCode = fs.readFileSync(sourcePath, "utf8");
          const tail = updatedCode.split(/\r?\n/).slice(-22).join("\n");
          onStream("code", tail, extractScultaPartNames(updatedCode), updatedCode.slice(0, 24000));
        } catch {
          // Non-fatal
        }
      }
    } else if (event.type === "message_end" && event.message.role === "assistant") {
      const textParts = event.message.content
        .filter((c): c is { type: "text"; text: string } => c.type === "text")
        .map((c) => c.text);
      if (textParts.length > 0) {
        assistantSummary = textParts.join("\n").trim();
        if (onStream) onStream("thought", assistantSummary.slice(0, 600));
      }
    }
  });

  const startedAt = Date.now();
  const maxRefinementRounds = 2;

  try {
    const referenceBlock: string[] = [];
    if (preparedRef) {
      referenceBlock.push(
        "",
        `=== PUBLIC CC REFERENCE ASSET (${preparedRef.asset.license} · ${preparedRef.asset.provider}) ===`,
        `Title: ${preparedRef.asset.title} | Author: ${preparedRef.asset.author} | License: ${preparedRef.asset.licenseLabel}`,
        `Attribution: ${preparedRef.asset.attribution}`,
      );
      if (preparedRef.thumbFilename) {
        referenceBlock.push(
          `Reference Image File in workspace: \`${preparedRef.thumbFilename}\` — CALL \`read("${preparedRef.thumbFilename}")\` FIRST to study its exact silhouette, proportions, posture, and color scheme!`,
        );
      }

      if (effectiveRemixMode === "kitbash" && refBounds) {
        const nb = refBounds.normalizedScultaBbox;
        referenceBlock.push(
          "REMIX MODE: **GLB KITBASH MERGE** (`ref.glb` base geometry WILL BE PRESERVED and merged automatically with your compiled `source.sculta` add-ons!).",
          `Normalized Base GLB Bounding Box in Sculta Z-up space (front=-Y, floor z=0): X=[${nb.minX}..${nb.maxX}] (width=${nb.width}m), Y=[${nb.minY}..${nb.maxY}] (depth=${nb.depth}m), Z=[${nb.minZ}..${nb.maxZ}] (height=${nb.height}m).`,
          "Kitbash instructions:",
          "- Do NOT recreate the base object itself—author ONLY the requested custom remix add-ons/accessories/pedestal/hats/wings/props/decorations in `source.sculta`, positioned cleanly around the normalized base bounding box above so they fit naturally without clipping.",
          "- Example: place hats/crowns near z=" +
            nb.maxZ +
            ", wings/side gear near x=±" +
            Number((nb.width * 0.45).toFixed(3)) +
            ", and pedestals aligned at `align_z0(0.0)`.",
        );
      } else {
        referenceBlock.push(
          "REMIX MODE: **VISUAL-GUIDED PARAMETRIC REBUILD** — Use the reference thumbnail & proportions as visual inspiration, then build a clean, watertight, multi-part, fully rigged remix in `source.sculta` incorporating the user's modifications!",
        );
      }
    }

    const existingEditSource =
      editContext && fs.existsSync(sourcePath) ? fs.readFileSync(sourcePath, "utf8") : "";

    const fullPrompt = editContext
      ? [
          "You are the Nuwa SaaS 3D Modeling Agent performing an **INCREMENTAL SECONDARY EDIT** on an already-compiled, watertight 3D model.",
          `Editing lineage: \`${editContext.parentName}\` (v${editContext.parentVersion}) -> **v${editContext.nextVersion}**.`,
          ...(editContext.parentPrompt ? [`Original model description: ${editContext.parentPrompt}`] : []),
          ...(kitbashBaseGlbPath && refBounds
            ? [
                "",
                "=== PRESERVED GLB KITBASH BASE (`ref.glb`) ===",
                `Base GLB Bounding Box (Sculta Z-up, front=-Y, floor z=0): X=[${refBounds.normalizedScultaBbox.minX}..${refBounds.normalizedScultaBbox.maxX}], Y=[${refBounds.normalizedScultaBbox.minY}..${refBounds.normalizedScultaBbox.maxY}], Z=[${refBounds.normalizedScultaBbox.minZ}..${refBounds.normalizedScultaBbox.maxZ}].`,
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
          "1. **SURGICAL DIFF FIRST**: `source.sculta` is already shown in full above and exists in your workspace. Go straight to calling `edit` on `source.sculta` to modify ONLY the specific parts, colors, sizes, poses, or accessories requested by the user! Preserve ALL untouched body parts, proportions, materials, and grounding (`z = 0`) so the model remains unmistakably the same character/object.",
          "2. **PRESERVE & EXTEND RIGGING**: Keep existing `# @archetype`, `# @joint`, and `# @bind` lines intact. Whenever you add a new named part (e.g., hat, beret, glasses, scarf, wings, cape, backpack), add a matching `# @bind <part_name> <nearest_joint>` comment so it animates smoothly with the rig!",
          "3. **USE `#` COMMENTS ONLY**: Never write `//` comments in Sculta-Pipe 0.4.7 (`//` is integer division). Keep movable left/right limbs/ears/wings as separate named parts.",
          "4. Call `sculta_build_and_qa` to compile and verify `WT=ok NM=0 B=0` and zero `severeWarnings`.",
          "5. Call `read(\"preview.png\")` to visually verify the NEW v" +
            editContext.nextVersion +
            " quad views (Front/Right/Top/ISO). Confirm: (a) the user's requested edit is clearly visible and accurate, (b) untouched parts stayed faithful to v" +
            editContext.parentVersion +
            ", (c) zero floating gaps or clipping, (d) grounded cleanly at z=0.",
          "6. End your final reply with `QA_VERDICT: PASS` only after the new `preview.png` passes visual QA.",
          "",
          "=== SCULTA-PIPE 0.4.7 SYNTAX REFERENCE ===",
          scultaSpecBundle,
          "",
          `User Edit Instruction (v${editContext.parentVersion} -> v${editContext.nextVersion}): ${prompt}`,
        ].join("\n")
      : [
          "You are the Nuwa SaaS 3D Modeling Agent inside an isolated job workspace.",
          `Detected Target Archetype: **${route.archetype.toUpperCase()}** (${route.templateLabel}).`,
          ...referenceBlock,
          "",
          "=== ARCHETYPE-SPECIFIC RULES (MUST FOLLOW) ===",
          ...route.adaptationChecklist.map((line, i) => `${i + 1}. ${line}`),
          "",
          ...(effectiveRemixMode === "kitbash" && refBounds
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
          "- **Bake smooth fur/color gradients & subtle crevice AO** on major organic parts via `| vcolor(low=(r,g,b), high=(r,g,b), axis=\"z\", ao=0.16) | mat(\"name\", color=(1.0, 1.0, 1.0), roughness=0.88)` (ALWAYS use `color=(1.0, 1.0, 1.0)` on `mat(...)` when `vcolor` is applied so the gradient is not double-darkened!).",
          "- **Expressive faces**: give eyes tiny bright white catchlight spheres (`eye_catch_left` / `eye_catch_right`) and sculpted brows/muzzle contours; note `capsule()` does NOT exist in Sculta 0.4.7 (use `tube(...)` or scaled `sphere(...)` instead).",
          "",
          "=== SCULTA-PIPE 0.4.7 SYNTAX REFERENCE ===",
          scultaSpecBundle,
          "",
          "=== FAST EXECUTION & VISUAL SELF-QA PROTOCOL ===",
          ...(preparedRef?.thumbFilename
            ? [`0. FIRST call \`read("${preparedRef.thumbFilename}")\` to inspect the CC reference model.`]
            : []),
          "1. Write a refined, clay-sculpted, multi-part `source.sculta` using `remesh`, `deform`, `nurbs`/`sweep`, and `vcolor` gradients (use `#` comments, never `//`; keep movable left/right limbs, wings, ears, and legs as separate named parts).",
          "2. Call `sculta_build_and_qa` and verify `WT=ok NM=0 B=0` and zero `severeWarnings`.",
          "3. Call `read` on `preview.png` to inspect Front (F), Right (R), Top (T), and ISO views. Verify: (a) matches the requested species & natural archetype posture (NEVER a standing humanoid unless biped!), (b) sculpted seamless organic silhouette (NOT disconnected raw spheres/cylinders), (c) zero floating gaps or detached facial parts, (d) grounded cleanly at z=0 with rich gradient palette & accessories.",
          "4. If ANY visual flaw or crude primitive feel exists, edit `source.sculta`, re-run `sculta_build_and_qa`, and re-read `preview.png` before finishing.",
          "5. End your final reply with `QA_VERDICT: PASS` only after the latest `preview.png` passes visual inspection.",
          "",
          `User Request: ${prompt}`,
        ].join("\n");

    const promptWithTimeout = async (text: string): Promise<void> => {
      const remainingMs = Math.max(15_000, config.jobTimeoutMs - (Date.now() - startedAt));
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          session.prompt(text),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              void session.abort();
              reject(new Error(`Pi modeling session timed out after ${Math.round(config.jobTimeoutMs / 1000)}s`));
            }, remainingMs);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    await promptWithTimeout(fullPrompt);

    // Ensure final compile artifact exists even if agent edited source.sculta last
    if (!latestCompile && fs.existsSync(sourcePath)) {
      latestCompile = await compileScultaInJobDir({
        jobDir,
        jobName,
        scultaSource: fs.readFileSync(sourcePath, "utf8"),
        scultaBin: config.scultaBin,
      });
    }

    // If HITL Human Visual QA Gate is active, pause right after the first passing v1 build so the user
    // can inspect the live 3D model and either approve immediately or inject targeted visual feedback!
    if (pauseForHumanVisualQa && latestCompile?.ok) {
      if (
        effectiveRemixMode === "kitbash" &&
        kitbashBaseGlbPath &&
        refBounds &&
        fs.existsSync(latestCompile.files.modelGlb)
      ) {
        const addonsPath = path.join(jobDir, "addons.glb");
        fs.copyFileSync(latestCompile.files.modelGlb, addonsPath);
        mergeBaseAndAddonsGlb({
          baseGlbPath: kitbashBaseGlbPath,
          addonsGlbPath: addonsPath,
          outGlbPath: latestCompile.files.modelGlb,
          bounds: refBounds,
          baseNodeName: "body",
        });
      }
      return {
        ok: true,
        waitingForVisualQa: true,
        compileResult: latestCompile,
        referenceUsed: preparedRef
          ? {
              asset: preparedRef.asset,
              requestedMode: remixMode,
              effectiveMode: effectiveRemixMode,
            }
          : undefined,
        summary: assistantSummary || "v1 水密初版已完成，等待人工视觉验收。",
      };
    }

    // Visual Self-QA Refinement Gate: never let the agent quit early with known visual/geometry defects
    for (let round = 1; round <= maxRefinementRounds; round++) {
      if (Date.now() - startedAt > config.jobTimeoutMs * 0.85) break;
      const issues = needsVisualRefinement(latestCompile, inspectedLatestPreview, assistantSummary);
      if (issues.length === 0) break;

      onProgress(
        "visual_refinement",
        `Visual QA gate triggered refinement round ${round}/${maxRefinementRounds}: ${issues[0]}`,
        { round, issues },
      );

      const fixPrompt = [
        `Visual Self-QA Gate (Refinement Round ${round}/${maxRefinementRounds}) — DO NOT STOP YET.`,
        "The following issues must be fixed before this 3D model can be delivered:",
        ...issues.map((item, idx) => `${idx + 1}. ${item}`),
        "",
        "Required actions right now:",
        "- Edit `source.sculta` to resolve EVERY defect above (connect all floating gaps deeply, ground cleanly to z = 0, use sculpted `revolve`/`bezier + sweep`/`tube`/`cone` curves, and split into distinct multi-material named parts).",
        "- Call `sculta_build_and_qa` and verify `WT=ok NM=0 B=0` with zero `severeWarnings`.",
        "- Call `read` on the newly generated `preview.png` and verify all 4 views (F/R/T/ISO) look cohesive and match the user's request.",
        "- Finish with a concise summary ending with `QA_VERDICT: PASS`.",
      ].join("\n");

      await promptWithTimeout(fixPrompt);
    }

    // Ensure final compile artifact exists even if agent edited source.sculta last
    if (!latestCompile && fs.existsSync(sourcePath)) {
      latestCompile = await compileScultaInJobDir({
        jobDir,
        jobName,
        scultaSource: fs.readFileSync(sourcePath, "utf8"),
        scultaBin: config.scultaBin,
      });
    }

    // In GLB Kitbash mode (both fresh remix and incremental edit), merge normalized `ref.glb` + compiled Sculta add-ons into `model.glb`
    if (
      effectiveRemixMode === "kitbash" &&
      kitbashBaseGlbPath &&
      refBounds &&
      latestCompile?.ok &&
      fs.existsSync(latestCompile.files.modelGlb)
    ) {
      onProgress("kitbash_merge", "Merging normalized CC base GLB with Sculta parametric add-ons...");
      const addonsPath = path.join(jobDir, "addons.glb");
      fs.copyFileSync(latestCompile.files.modelGlb, addonsPath);
      mergeBaseAndAddonsGlb({
        baseGlbPath: kitbashBaseGlbPath,
        addonsGlbPath: addonsPath,
        outGlbPath: latestCompile.files.modelGlb,
        bounds: refBounds,
        baseNodeName: "body",
      });
    }

    return {
      ok: Boolean(latestCompile?.ok),
      compileResult: latestCompile,
      referenceUsed: preparedRef
        ? {
            asset: preparedRef.asset,
            requestedMode: remixMode,
            effectiveMode: effectiveRemixMode,
          }
        : undefined,
      summary: assistantSummary || "Pi 3D modeling session completed.",
      error: latestCompile?.ok ? undefined : "Pi session finished without a valid watertight Sculta build.",
    };
  } catch (err) {
    return {
      ok: false,
      compileResult: latestCompile,
      summary: assistantSummary,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    unsubscribe();
    session.dispose();
  }
}
