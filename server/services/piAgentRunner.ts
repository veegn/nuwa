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
import { compileScultaInJobDir, type ScultaCompileResult } from "./scultaCompiler.js";
import { resolveLlmRuntime, type ResolvedLlmSummary } from "./llmConfig.js";
import type { SaasConfig } from "../config.js";

export interface PiAgentRunOptions {
  jobDir: string;
  jobName: string;
  prompt: string;
  baseScultaSource?: string;
  config: SaasConfig;
  onProgress: (stage: string, message: string, data?: Record<string, unknown>) => void;
}

export interface PiAgentRunResult {
  ok: boolean;
  compileResult: ScultaCompileResult | null;
  summary: string;
  error?: string;
}

/**
 * Inspect current non-sensitive LLM runtime status (for `/api/health` and `/api/v1/meta`).
 */
export function getLlmStatus(config: SaasConfig): ResolvedLlmSummary {
  return resolveLlmRuntime(config.llm).summary;
}

/**
 * Execute `@mariozechner/pi-coding-agent` headlessly inside a strictly isolated per-job directory.
 *
 * Security boundary for third-party SaaS:
 * - Raw `bash` is explicitly disabled (`tools: ["read", "write", "edit", "sculta_build_and_qa"]`).
 * - Pi can only read/write/edit files inside `jobDir` and invoke the sandboxed `sculta_build_and_qa`
 *   compiler tool, then visually inspect `preview.png` via `read` to self-correct geometry.
 */
export async function runSandboxedPiModelingAgent(
  options: PiAgentRunOptions,
): Promise<PiAgentRunResult> {
  const { jobDir, jobName, prompt, baseScultaSource, config, onProgress } = options;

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

  let latestCompile: ScultaCompileResult | null = null;

  // Job-scoped Sculta compile & QA tool — prevents path escape outside jobDir
  const jobScultaTool = defineTool({
    name: "sculta_build_and_qa",
    label: "Compile Sculta Model & Run Watertight QA",
    description:
      "Compile source.sculta inside the isolated job workspace into model.glb, 1024px quad preview.png, blueprint.svg, and rig.json. Always inspect preview.png via read after compiling.",
    promptSnippet:
      "Compile source.sculta in the current job directory to model.glb + preview.png + blueprint.svg + rig.json and check WT=ok NM=0 B=0.",
    promptGuidelines: [
      "Always inspect preview.png with the read tool after sculta_build_and_qa succeeds to verify front/right/top/iso views.",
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
      });
      latestCompile = res;
      onProgress(
        res.ok ? "visual_qa" : "compile_retry",
        res.ok
          ? `Watertight PASS (${res.elapsedMs}ms, ${res.jointCount} joints). Running visual self-QA on preview.png...`
          : `Compile failed (exit ${res.exitCode}). Agent will repair geometry.`,
        { ok: res.ok, elapsedMs: res.elapsedMs, jointCount: res.jointCount },
      );

      const summary = JSON.stringify(
        {
          ok: res.ok,
          exitCode: res.exitCode,
          elapsedMs: res.elapsedMs,
          jointCount: res.jointCount,
          allWatertight: res.watertight.allWatertight,
          checkedParts: res.watertight.checkedParts,
          stdout: res.stdout.slice(0, 3500),
          stderr: res.stderr.slice(0, 2000),
          nextStep: res.ok
            ? "Use the read tool on preview.png to visually inspect front/right/top/iso views and verify no clipping or inverted parts."
            : "Fix the Sculta syntax or geometry error in source.sculta and call sculta_build_and_qa again.",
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

  // Load workspace Sculta modeling skill to guide Pi's modeling & Visual Self-QA loop
  const skillPath = path.resolve(process.cwd(), ".pi/skills/sculta-3d-modeling/SKILL.md");
  const skillGuide = fs.existsSync(skillPath) ? fs.readFileSync(skillPath, "utf8") : "";

  const loader = new DefaultResourceLoader({
    cwd: jobDir,
    agentDir: getAgentDir(),
  });
  await loader.reload();

  onProgress(
    "agent_init",
    `Starting sandboxed Pi 3D modeling session (${llmRuntime.summary.provider}/${llmRuntime.summary.modelId})...`,
    {
      provider: llmRuntime.summary.provider,
      modelId: llmRuntime.summary.modelId,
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
    tools: ["read", "write", "edit", "sculta_build_and_qa"],
    customTools: [jobScultaTool],
  });

  let assistantSummary = "";
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "tool_execution_start") {
      onProgress("agent_tool", `Pi executing tool: ${event.toolName}`, {
        toolName: event.toolName,
      });
    } else if (event.type === "message_end" && event.message.role === "assistant") {
      const textParts = event.message.content
        .filter((c): c is { type: "text"; text: string } => c.type === "text")
        .map((c) => c.text);
      if (textParts.length > 0) {
        assistantSummary = textParts.join("\n").trim();
      }
    }
  });

  try {
    const fullPrompt = [
      "You are the Nuwa SaaS 3D Modeling Agent running inside an isolated job workspace.",
      "Follow these modeling and Visual Self-QA rules strictly:",
      skillGuide,
      "",
      "Job instructions:",
      "1. Author or edit `source.sculta` in the current working directory to fulfill the user's 3D request.",
      "2. Include `# @joint <name> <x> <y> <z>` and `# @bind <part> <joint>` annotations if building a rigged character.",
      "3. Call `sculta_build_and_qa` to compile `model.glb`, `preview.png`, `blueprint.svg`, and `rig.json`.",
      "4. Call `read` on `preview.png` to visually inspect all 4 views (F/R/T/ISO), fix any clipping/orientation/symmetry flaws, and re-run `sculta_build_and_qa` until `WT=ok NM=0 B=0` and visually verified.",
      "5. Reply with a concise final summary of the verified 3D asset.",
      "",
      `User Request: ${prompt}`,
    ].join("\n");

    await session.prompt(fullPrompt);

    // Ensure final compile artifact exists even if agent edited source.sculta last
    if (!latestCompile && fs.existsSync(sourcePath)) {
      latestCompile = await compileScultaInJobDir({
        jobDir,
        jobName,
        scultaSource: fs.readFileSync(sourcePath, "utf8"),
        scultaBin: config.scultaBin,
      });
    }

    return {
      ok: Boolean(latestCompile?.ok),
      compileResult: latestCompile,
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
