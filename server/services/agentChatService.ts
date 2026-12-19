import fs from "node:fs";
import { Type } from "typebox";
import {
  completeSimple,
  type AssistantMessage,
  type TextContent,
  type Tool,
  type ToolCall,
} from "@mariozechner/pi-ai";
import type { SaasConfig } from "../config.js";
import type { JobRecord } from "./jobManager.js";
import { resolveLlmRuntime } from "./llmConfig.js";
import { searchReferencesWithConfig, type CcReferenceAsset } from "./referenceSearch.js";
import { generateTurnaroundReference } from "./turnaroundGenerator.js";
import { routeArchetypeFromPrompt, type ModelArchetype } from "./archetypeRouter.js";

export type AgentChatAction = "reply" | "generate" | "edit" | "search_refs" | "tool_executed";

export interface AgentChatTurnInput {
  role: "user" | "assistant";
  text: string;
}

export interface AgentSuggestedPrompt {
  label: string;
  prompt: string;
}

export interface AgentRigContext {
  score?: number;
  ok?: boolean;
  failedChecks?: string[];
  partCount?: number;
  jointCount?: number;
  archetype?: string;
}

export interface OrchestratorToolExecution {
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  summary: string;
  data?: Record<string, unknown>;
}

export interface OrchestratorJobActions {
  rebindPart?: (
    partName: string,
    joint: string,
  ) => { ok: boolean; rigUrl?: string; error?: string };
  enqueueVideo?: () => { ok: boolean; videoStatus?: string; error?: string };
}

export interface AgentChatResponse {
  action: AgentChatAction;
  reply: string;
  refinedPrompt?: string;
  suggestedName?: string;
  references?: CcReferenceAsset[];
  toolResults?: OrchestratorToolExecution[];
  suggestedPrompts: AgentSuggestedPrompt[];
}

/**
 * Tool-Calling Orchestrator Schema:
 * Unifies conversational chat and all 3D Studio capabilities under one tool-calling brain.
 */
export const ORCHESTRATOR_TOOLS: Tool[] = [
  {
    name: "create_model",
    description:
      "Start generating a brand-new 3D model from scratch when the user asks to create a new character, animal, creature, or prop (or when no editable model is currently loaded).",
    parameters: Type.Object({
      prompt: Type.String({ description: "Clear, detailed 3D modeling prompt preserving all user details." }),
      archetype: Type.Optional(
        Type.Union([
          Type.Literal("biped"),
          Type.Literal("quadruped"),
          Type.Literal("avian"),
          Type.Literal("aquatic"),
        ]),
      ),
      name: Type.Optional(Type.String({ description: "Short asset title (<= 28 chars)." })),
    }),
  },
  {
    name: "edit_model",
    description:
      "Perform an incremental secondary edit on the currently loaded 3D model (changing colors, scaling/reshaping parts, adding accessories, fixing posture/rigging) while preserving untouched parts.",
    parameters: Type.Object({
      instruction: Type.String({ description: "Specific incremental edit instruction." }),
      targetPart: Type.Optional(Type.String({ description: "Optional focused 3D part name (e.g. beret_hat)." })),
    }),
  },
  {
    name: "generate_turnaround",
    description:
      "Generate a 4-view orthographic turnaround reference sheet (Front/Side/Back/Top) using the Image LLM, or parse a pasted image URL, when the user asks to see/draw/search a turnaround or reference image.",
    parameters: Type.Object({
      subject: Type.String({ description: "Subject description or direct image URL." }),
      archetype: Type.Optional(Type.String({ description: "Optional archetype hint (biped/quadruped/avian/object)." })),
    }),
  },
  {
    name: "rebind_part",
    description:
      "Immediately rebind a named 3D part of the currently loaded model to a skeleton joint (zero compile delay; updates rig.json and source.sculta directly).",
    parameters: Type.Object({
      partName: Type.String({ description: "Exact part identifier (e.g. beret_hat, left_wing)." }),
      joint: Type.String({
        description:
          "Target skeleton joint (hips, chest, head, left_shoulder, left_elbow, left_wrist, right_shoulder, right_elbow, right_wrist, left_hip, left_knee, left_ankle, right_hip, right_knee, right_ankle, tail).",
      }),
    }),
  },
  {
    name: "render_video",
    description:
      "Queue a 1080p Remotion 3D showcase video & cover render for the currently loaded succeeded 3D model.",
    parameters: Type.Object({}),
  },
  {
    name: "inspect_job",
    description:
      "Inspect the currently loaded 3D job's pipeline stages, watertightness, Rig QA score, visual critique rubric scores, and part-to-joint bindings.",
    parameters: Type.Object({
      includePartBindings: Type.Optional(Type.Boolean({ description: "Include detailed part->joint mappings." })),
    }),
  },
];

// Zero-cost fast-path regexes ONLY for pure greetings / capability help (and offline deterministic fallback)
const PURE_GREETING_RE = /^(你好|您好|hi|hello|hey|在吗|哈喽|早上好|下午好|晚上好)[！!？?.\s]*$/i;
const HELP_OR_CAPABILITY_RE = /(你能做什么|你是谁|怎么用|有什么功能|支持哪些|工作流|怎么操作|help)/i;

// Offline fallback matchers (only executed when LLM is unconfigured or unreachable)
const FALLBACK_SEARCH_REF_RE =
  /((找|搜|检索|查|推荐|有没有|看看|画|生成).{0,18}(google|四视图|三视图|正交视图|turnaround|设定图|参考图|参考模型|参考|素材)|(google|四视图|三视图|设定图).{0,12}(参考|图|检索|搜|生成))/i;
const FALLBACK_EXPLICIT_NEW_GEN_RE = /^(重新生成|新建|新做|重做一个|从零生成|帮我新建|帮我新做)/i;
const FALLBACK_VIDEO_RE = /(渲染|生成|导出|制作).{0,10}(视频|动画|MP4|短片|Remotion)/i;
const FALLBACK_REBIND_RE =
  /(?:把|将)?\s*`?([a-zA-Z][a-zA-Z0-9_.-]{1,40})`?\s*(?:重新)?(?:绑定|重绑|挂到|改绑)(?:到|至)?\s*`?([a-z_]{3,24})`?(?:\s*关节)?/i;
const FALLBACK_CONCRETE_BUILD_RE =
  /(生成|创建|建模|做一[只个张条座辆]|捏一|雕塑|把.{1,20}(改|换|变|加|删|去掉|放大|缩小|拉长|缩短|调|移)|在.{1,16}(加上|添加|戴上|挂上|配一个)|针对部件|修复动作|修复绑骨|去掉|删除|换色|配色改成|换个颜色|戴一顶|wear|add a|make a|change the|recolor)/i;
const FALLBACK_CONSULTATION_RE =
  /^(为什么|怎么才能|如何|有哪些|看看|分析|检查|诊断|解释|评价|目前|现在|当前模型|帮我看看|给.{0,4}建议|推荐几个|哪个好)|[？?]$/i;

function extractSearchQuery(message: string): string {
  const cleaned = message
    .replace(
      /(帮我|请|麻烦|找一下|搜索|检索|查一下|看看|有没有|推荐|画一下|生成一下|生成|一些|几个|的|google|cc0|cc-by|四视图|三视图|设定图|参考模型|参考图|参考|公共模型|素材|模型)/gi,
      " ",
    )
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || message.trim();
}

function readJobPartSummary(rigPath: string | null): {
  partNames: string[];
  rigSummary?: string;
} {
  if (!rigPath) return { partNames: [] };
  try {
    if (!fs.existsSync(rigPath)) return { partNames: [] };
    const raw = JSON.parse(fs.readFileSync(rigPath, "utf8")) as {
      archetype?: string;
      partToJoint?: Record<string, string>;
      rigQa?: { score?: number; ok?: boolean; unboundParts?: string[]; autoFixHints?: string[] };
    };
    const entries = Object.entries(raw.partToJoint || {});
    const partNames = entries.map(([part, joint]) => `${part}→${joint}`);
    const qaPart = raw.rigQa
      ? `Rig QA ${raw.rigQa.score ?? "--"}/100 (${raw.rigQa.ok ? "PASS" : "需修复"})${
          raw.rigQa.unboundParts?.length ? `, 未绑定: ${raw.rigQa.unboundParts.join(", ")}` : ""
        }`
      : "";
    return {
      partNames,
      rigSummary: `${raw.archetype || "biped"} 骨架 · ${entries.length} 个绑定部件${qaPart ? ` · ${qaPart}` : ""}`,
    };
  } catch {
    return { partNames: [] };
  }
}

function defaultSuggestionsForContext(
  activeJob: JobRecord | null,
  selectedPart?: string,
  rigContext?: AgentRigContext,
): AgentSuggestedPrompt[] {
  if (rigContext && rigContext.ok === false && rigContext.failedChecks?.length) {
    return [
      {
        label: "✨ 一键修复动作绑骨",
        prompt: `请修复动作绑定自检发现的问题（更新 # @joint 与 # @bind，保持外观不变）：${rigContext.failedChecks.join("；")}`,
      },
      { label: "🩺 重新检查绑骨", prompt: "分析一下当前模型有哪些部件和绑骨问题？" },
    ];
  }
  if (activeJob && selectedPart) {
    return [
      { label: `🎨 修改 ${selectedPart} 配色`, prompt: `针对部件 ${selectedPart}：改成更温暖明亮的配色并增加精致边缘倒角` },
      { label: `📏 放大 ${selectedPart} 20%`, prompt: `针对部件 ${selectedPart}：整体放大 20% 并平滑衔接相邻部位` },
      { label: "✨ 增加小配饰", prompt: "给模型添加一个精致小背包或金色徽章装饰" },
    ];
  }
  if (activeJob) {
    return [
      { label: "🎩 加一顶贝雷帽", prompt: "在头顶加一顶深蓝色复古贝雷帽，带小绒球并绑定到 head 关节" },
      { label: "🎬 渲染展示视频", prompt: "帮我渲染一段 1080p 3D 展示视频" },
      { label: "🩺 检视部件与绑骨", prompt: "当前模型有哪些部件和关节？动作绑骨状态如何？" },
    ];
  }
  return [
    { label: "🦊 Q版四足小柴犬", prompt: "一只Q版小柴犬公仔，戴着暖橙色围巾，自然四足站立" },
    { label: "🐻 学院风小熊手办", prompt: "一只穿着鼠尾草绿毛衣和贝雷帽的毛绒泰迪熊公仔" },
    { label: "🦅 展翅金色凤凰", prompt: "一只展翅停栖在黑曜石底座上的火焰金色凤凰雕塑" },
    { label: "🖼 AI 生成狐狸四视图", prompt: "帮我生成一只小狐狸的四视图参考图" },
  ];
}

function buildJobInspectionReport(options: {
  activeJob: JobRecord | null;
  selectedPart?: string;
  rigContext?: AgentRigContext;
  partSummary: { partNames: string[]; rigSummary?: string };
  includePartBindings?: boolean;
}): string {
  const { activeJob, selectedPart, rigContext, partSummary, includePartBindings = true } = options;
  if (!activeJob) {
    return "目前尚未加载自定义生成任务。你可以直接描述想要创作的 3D 角色（支持人物手办、四足萌宠、飞禽、水生生物），或者让我先生成四视图参考图。";
  }
  const lines = [
    `当前画布资产：**${activeJob.name}**（\`v${activeJob.version ?? 1}\` · 模式 \`${activeJob.mode}\` · 状态 \`${activeJob.status}\`）`,
  ];
  if (partSummary.rigSummary) {
    lines.push(`- 绑骨概览：${partSummary.rigSummary}`);
  } else if (rigContext) {
    lines.push(
      `- WebGL 实时自检：**${rigContext.score ?? "--"}/100**（${rigContext.ok ? "PASS" : "需修复"}）· ${rigContext.archetype?.toUpperCase() || "RIG"} · ${rigContext.jointCount ?? 0} 关节`,
    );
  }
  if (activeJob.telemetry?.visualCritique) {
    const vc = activeJob.telemetry.visualCritique;
    lines.push(
      `- 独立视觉评审：**${vc.scores.overall}/100**（${vc.pass ? "PASS" : "待精修"} · 剪影 ${vc.scores.silhouette} / 比例 ${vc.scores.proportion} / 接地 ${vc.scores.grounding} / 配色 ${vc.scores.palette}）`,
    );
  }
  if (Array.isArray(activeJob.stages) && activeJob.stages.length > 0) {
    const stageStr = activeJob.stages.map((s) => `${s.id}:${s.status}`).join(" → ");
    lines.push(`- 流水线阶段：\`${stageStr}\``);
  }
  if (selectedPart) {
    lines.push(`- 已聚焦部件：\`@${selectedPart}\``);
  }
  if (includePartBindings && partSummary.partNames.length > 0) {
    lines.push(
      `- 部件绑定：\`${partSummary.partNames.slice(0, 14).join("`, `")}\`${partSummary.partNames.length > 14 ? " …" : ""}`,
    );
  }
  if (rigContext?.failedChecks?.length) {
    lines.push(`- 待修复告警：${rigContext.failedChecks.join("；")}`);
  }
  lines.push("\n直接告诉我修改指令、部件重绑或渲染视频，我就会立即调度对应工具执行！");
  return lines.join("\n");
}

/**
 * Execute a single Orchestrator tool call deterministically against Nuwa's domain services.
 * Exported for direct unit testing in `scripts/saas-api-qa.mjs`.
 */
export async function executeOrchestratorToolCall(
  toolName: string,
  args: Record<string, unknown>,
  ctx: {
    config: SaasConfig;
    activeJob: JobRecord | null;
    rigPath: string | null;
    selectedPart?: string;
    rigContext?: AgentRigContext;
    hasReferenceAttached?: boolean;
    jobActions?: OrchestratorJobActions;
  },
): Promise<AgentChatResponse> {
  const { config, activeJob, rigPath, selectedPart, rigContext, hasReferenceAttached, jobActions } = ctx;
  const partSummary = readJobPartSummary(rigPath);
  const suggestions = defaultSuggestionsForContext(activeJob, selectedPart, rigContext);

  if (toolName === "create_model") {
    const promptStr = String(args.prompt || "").trim() || "Cute stylized 3D character";
    const archArg =
      args.archetype === "biped" ||
      args.archetype === "quadruped" ||
      args.archetype === "avian" ||
      args.archetype === "aquatic"
        ? (args.archetype as ModelArchetype)
        : undefined;
    const routed = routeArchetypeFromPrompt(promptStr, process.cwd(), archArg);
    const suggestedName =
      typeof args.name === "string" && args.name.trim() ? args.name.trim().slice(0, 28) : promptStr.slice(0, 28);
    const refinedPrompt =
      selectedPart && !promptStr.includes(selectedPart) ? `针对部件 ${selectedPart}：${promptStr}` : promptStr;

    return {
      action: "generate",
      refinedPrompt,
      suggestedName,
      reply: hasReferenceAttached
        ? `收到！已挂载参考资产并匹配 **${routed.archetype.toUpperCase()}** 骨架，开始为你流式建模与绑骨…`
        : `收到！已规划 **${routed.archetype.toUpperCase()}** 骨架方案，正在调度 3D Sculpting Pipeline 开始流式雕刻…`,
      toolResults: [
        {
          tool: "create_model",
          args: { prompt: refinedPrompt, archetype: routed.archetype, name: suggestedName },
          ok: true,
          summary: `调度新建 ${routed.archetype.toUpperCase()} 建模任务`,
          data: { archetype: routed.archetype, name: suggestedName },
        },
      ],
      suggestedPrompts: [],
    };
  }

  if (toolName === "edit_model") {
    const instruction = String(args.instruction || "").trim();
    const targetPart =
      typeof args.targetPart === "string" && args.targetPart.trim()
        ? args.targetPart.trim()
        : selectedPart;
    const refinedPrompt =
      targetPart && !instruction.includes(targetPart) ? `针对部件 ${targetPart}：${instruction}` : instruction;

    if (!activeJob || activeJob.status !== "succeeded" || !activeJob.artifacts["source.sculta"]) {
      // Gracefully fall back to creating a new model if no editable active job exists
      return executeOrchestratorToolCall("create_model", { prompt: refinedPrompt }, ctx);
    }
    const nextVer = (activeJob.version ?? 1) + 1;
    return {
      action: "edit",
      refinedPrompt,
      reply: `收到！正基于 **${activeJob.name} (v${activeJob.version ?? 1})** 执行增量精修，即将产出 **v${nextVer}**…`,
      toolResults: [
        {
          tool: "edit_model",
          args: { instruction: refinedPrompt, targetPart },
          ok: true,
          summary: `调度增量修改 v${activeJob.version ?? 1} → v${nextVer}`,
          data: { parentJobId: activeJob.id, nextVersion: nextVer, targetPart },
        },
      ],
      suggestedPrompts: [],
    };
  }

  if (toolName === "generate_turnaround") {
    const subject = String(args.subject || "").trim();
    const archetype = typeof args.archetype === "string" ? args.archetype.trim() : undefined;
    if (/^https?:\/\/\S+/i.test(subject)) {
      const searchRes = await searchReferencesWithConfig(subject, config, { limit: 4 });
      return {
        action: "search_refs",
        references: searchRes.results,
        reply:
          searchRes.results.length > 0
            ? `已识别直链四视图参考图「${searchRes.queryEn}」。点击下方卡片即可挂载用于 3D 雕塑重建：`
            : `未能解析该参考图链接「${subject}」。`,
        toolResults: [
          {
            tool: "generate_turnaround",
            args: { subject },
            ok: searchRes.results.length > 0,
            summary: `解析直链参考图 (${searchRes.results.length} 张)`,
          },
        ],
        suggestedPrompts: suggestions,
      };
    }
    const genRes = await generateTurnaroundReference(subject, config, { archetype });
    const count = genRes.assets.length;
    const reply =
      count > 0
        ? `已使用图像模型 **${genRes.model}** 为你生成「${genRes.queryEn || subject}」**四视图 / Turnaround 参考图**（正/侧/背/顶视角，耗时 ${(genRes.elapsedMs / 1000).toFixed(1)}s）。点击下方卡片即可挂载用于 3D 雕塑重建：`
        : genRes.setupHint ||
          `图像模型 **${genRes.model}** 暂未能生成「${subject}」四视图参考图，可在参考面板直接粘贴图片直链 URL。`;
    return {
      action: "search_refs",
      references: genRes.assets,
      reply,
      toolResults: [
        {
          tool: "generate_turnaround",
          args: { subject, archetype },
          ok: count > 0,
          summary: count > 0 ? `已生成 ${genRes.model} 四视图` : genRes.error || "未生成图像",
          data: { model: genRes.model, count, elapsedMs: genRes.elapsedMs },
        },
      ],
      suggestedPrompts: suggestions,
    };
  }

  if (toolName === "rebind_part") {
    const partName = String(args.partName || selectedPart || "").trim();
    const joint = String(args.joint || "").trim();
    if (!activeJob || !jobActions?.rebindPart) {
      return {
        action: "reply",
        reply: "当前画布没有可重绑的已生成模型任务，请先加载或生成一个 3D 模型。",
        toolResults: [
          { tool: "rebind_part", args: { partName, joint }, ok: false, summary: "未加载可重绑任务" },
        ],
        suggestedPrompts: suggestions,
      };
    }
    const res = jobActions.rebindPart(partName, joint);
    if (!res.ok) {
      return {
        action: "reply",
        reply: `未能更新部件绑骨：${res.error || "参数无效"}`,
        toolResults: [
          { tool: "rebind_part", args: { partName, joint }, ok: false, summary: res.error || "重绑失败" },
        ],
        suggestedPrompts: suggestions,
      };
    }
    return {
      action: "tool_executed",
      reply: `已立即将部件 \`${partName}\` 重新绑定至 \`${joint}\` 关节（同步写入 \`rig.json\` 与 \`source.sculta\`，零重编开销），视口骨架已更新。`,
      toolResults: [
        {
          tool: "rebind_part",
          args: { partName, joint },
          ok: true,
          summary: `${partName} → ${joint}`,
          data: { jobId: activeJob.id, partName, joint, rigUrl: res.rigUrl },
        },
      ],
      suggestedPrompts: suggestions,
    };
  }

  if (toolName === "render_video") {
    if (!activeJob || activeJob.status !== "succeeded" || !jobActions?.enqueueVideo) {
      return {
        action: "reply",
        reply: "请先完成并加载一个水密通过的 3D 模型，再触发 1080p Remotion 视频渲染。",
        toolResults: [{ tool: "render_video", args: {}, ok: false, summary: "无可用已成功任务" }],
        suggestedPrompts: suggestions,
      };
    }
    const res = jobActions.enqueueVideo();
    if (!res.ok) {
      return {
        action: "reply",
        reply: `未能加入视频渲染队列：${res.error || "任务状态不允许"}`,
        toolResults: [{ tool: "render_video", args: {}, ok: false, summary: res.error || "入队失败" }],
        suggestedPrompts: suggestions,
      };
    }
    return {
      action: "tool_executed",
      reply: `已将 **${activeJob.name}** 加入 1080p Remotion 知识动画与双比例封面渲染队列（状态：\`${res.videoStatus || "queued"}\`），完成后将自动展示下载链接。`,
      toolResults: [
        {
          tool: "render_video",
          args: {},
          ok: true,
          summary: `视频渲染已入队 (${res.videoStatus || "queued"})`,
          data: { jobId: activeJob.id, videoStatus: res.videoStatus || "queued" },
        },
      ],
      suggestedPrompts: suggestions,
    };
  }

  // Default / `inspect_job`
  const includeBindings = args.includePartBindings !== false;
  const report = buildJobInspectionReport({
    activeJob,
    selectedPart,
    rigContext,
    partSummary,
    includePartBindings: includeBindings,
  });
  return {
    action: "reply",
    reply: report,
    toolResults: [
      {
        tool: "inspect_job",
        args: { includePartBindings: includeBindings },
        ok: true,
        summary: activeJob ? `已检视 ${activeJob.name} (v${activeJob.version ?? 1})` : "当前无绑定任务",
        data: activeJob
          ? {
              jobId: activeJob.id,
              status: activeJob.status,
              rigScore: activeJob.telemetry?.rigQa?.score,
              visualScore: activeJob.telemetry?.visualCritique?.scores.overall,
              stages: activeJob.stages?.map((s) => ({ id: s.id, status: s.status })),
            }
          : undefined,
      },
    ],
    suggestedPrompts: suggestions,
  };
}

/**
 * Deterministic fallback routing when no LLM API key is configured or the LLM call fails/times out.
 */
async function dispatchDeterministicFallback(options: {
  rawMessage: string;
  config: SaasConfig;
  activeJob: JobRecord | null;
  rigPath: string | null;
  selectedPart?: string;
  rigContext?: AgentRigContext;
  hasReferenceAttached?: boolean;
  jobActions?: OrchestratorJobActions;
}): Promise<AgentChatResponse> {
  const { rawMessage, activeJob, hasReferenceAttached } = options;
  const toolCtx = {
    config: options.config,
    activeJob,
    rigPath: options.rigPath,
    selectedPart: options.selectedPart,
    rigContext: options.rigContext,
    hasReferenceAttached,
    jobActions: options.jobActions,
  };

  // Immediate part rebinding command (e.g. "把 beret_hat 绑定到 head")
  const rebindMatch = rawMessage.match(FALLBACK_REBIND_RE);
  if (rebindMatch && activeJob) {
    return executeOrchestratorToolCall(
      "rebind_part",
      { partName: rebindMatch[1], joint: rebindMatch[2] },
      toolCtx,
    );
  }

  // Video render request
  if (FALLBACK_VIDEO_RE.test(rawMessage) && activeJob) {
    return executeOrchestratorToolCall("render_video", {}, toolCtx);
  }

  // 4-view turnaround image generation / URL reference
  if (FALLBACK_SEARCH_REF_RE.test(rawMessage) && !hasReferenceAttached) {
    return executeOrchestratorToolCall(
      "generate_turnaround",
      { subject: extractSearchQuery(rawMessage) },
      toolCtx,
    );
  }

  // Explicit new creation or reference attached
  if (hasReferenceAttached || FALLBACK_EXPLICIT_NEW_GEN_RE.test(rawMessage)) {
    const cleanPrompt =
      rawMessage.replace(/^(重新生成|新建一个|新建|新做一个|从零生成|帮我新建|帮我新做)[:：\s]*/i, "").trim() ||
      rawMessage;
    return executeOrchestratorToolCall("create_model", { prompt: cleanPrompt }, toolCtx);
  }

  // Inspection / consultation Q&A
  if (FALLBACK_CONSULTATION_RE.test(rawMessage) && !FALLBACK_CONCRETE_BUILD_RE.test(rawMessage)) {
    return executeOrchestratorToolCall("inspect_job", { includePartBindings: true }, toolCtx);
  }

  // Default: incremental edit if editable active job exists, else create new model
  if (activeJob && activeJob.status === "succeeded" && activeJob.artifacts["source.sculta"]) {
    return executeOrchestratorToolCall(
      "edit_model",
      { instruction: rawMessage, targetPart: options.selectedPart },
      toolCtx,
    );
  }

  return executeOrchestratorToolCall("create_model", { prompt: rawMessage }, toolCtx);
}

/**
 * Conversational Tool-Calling Orchestrator entry point (`POST /api/v1/agent/chat`).
 */
export async function runAgentChatTurn(options: {
  config: SaasConfig;
  message: string;
  history?: AgentChatTurnInput[];
  activeJob: JobRecord | null;
  rigPath?: string | null;
  selectedPart?: string;
  rigContext?: AgentRigContext;
  hasReferenceAttached?: boolean;
  forceAction?: "auto" | "chat" | "generate" | "edit";
  jobActions?: OrchestratorJobActions;
}): Promise<AgentChatResponse> {
  const rawMessage = options.message.trim();
  const {
    config,
    activeJob,
    rigPath = null,
    selectedPart,
    rigContext,
    hasReferenceAttached,
    forceAction = "auto",
    jobActions,
  } = options;
  const partSummary = readJobPartSummary(rigPath);
  const suggestions = defaultSuggestionsForContext(activeJob, selectedPart, rigContext);
  const toolCtx = {
    config,
    activeJob,
    rigPath,
    selectedPart,
    rigContext,
    hasReferenceAttached,
    jobActions,
  };

  // 1. Explicit UI forced overrides
  if (forceAction === "generate") {
    return executeOrchestratorToolCall("create_model", { prompt: rawMessage }, toolCtx);
  }
  if (forceAction === "edit" && activeJob) {
    return executeOrchestratorToolCall(
      "edit_model",
      { instruction: rawMessage, targetPart: selectedPart },
      toolCtx,
    );
  }

  // 2. Zero-cost fast-path ONLY for pure greetings & capability help
  if (PURE_GREETING_RE.test(rawMessage)) {
    const contextHint = activeJob
      ? `当前画布已加载 **${activeJob.name}**（v${activeJob.version ?? 1}），你可以直接让我微调部件、改配色、重绑关节、渲染视频，或者开启「+ 新对话」创作新角色。`
      : "告诉我你想生成的 3D 角色、手办或动物形态，我会调度 3D 流水线流式绘制并在展台实时成型。";
    return {
      action: "reply",
      reply: `你好！我是 **Nuwa 3D Orchestrator**，你的对话式 3D 雕塑与绑骨助手。\n\n${contextHint}`,
      suggestedPrompts: suggestions,
    };
  }

  if (HELP_OR_CAPABILITY_RE.test(rawMessage)) {
    return {
      action: "reply",
      reply:
        "我通过统一工具调度协助你完成全流程 3D 创作：\n" +
        "- **从零建模 (`create_model`)**：支持双足手办、四足动物、飞禽与水生生物原型，流式编写并在 3D 视口逐件生长。\n" +
        "- **多轮精准二改 (`edit_model`)**：选中部件点 `@` 上下文，直接说「把围巾换深蓝色」「耳朵放大 25%」即可产出 `v2 / v3` 版本。\n" +
        "- **AI 四视图参考 (`generate_turnaround`)**：自动生成四视图设定图或解析图片直链作为视觉建模参考。\n" +
        "- **零等待重绑与视频渲染 (`rebind_part` / `render_video` / `inspect_job`)**：直接对话调整部件关节归属、检视评审报告或一键渲染 1080p 展示视频。",
      suggestedPrompts: suggestions,
    };
  }

  // If user already attached a reference image and didn't force chat, prioritize creating from that reference
  if (forceAction === "auto" && hasReferenceAttached) {
    return executeOrchestratorToolCall("create_model", { prompt: rawMessage }, toolCtx);
  }

  // 3. Tool-Calling LLM Orchestrator (primary brain when LLM is configured)
  const runtime = resolveLlmRuntime(config.llm);
  if (runtime.model) {
    try {
      const apiKey = await runtime.modelRegistry.getApiKeyForProvider(runtime.model.provider);
      if (apiKey) {
        const systemLines: string[] = [
          "你是 Nuwa 3D Studio 的统一对话编排者（Orchestrator），通过调用结构化工具来执行 3D 建模、局部修改、四视图参考生成、部件关节重绑、1080p 视频渲染和任务检视。",
          "决策原则：",
          "- 用户要创建全新 3D 角色/动物/道具 → 调用 `create_model`。",
          "- 当前画布已有可编辑模型且用户要求改色、改尺寸、增删配饰、修复绑骨 → 调用 `edit_model`。",
          "- 用户想先看/画/生成/搜索四视图、三视图、设定图或粘贴了参考图 URL → 调用 `generate_turnaround`。",
          "- 用户明确要求把某个部件绑定到指定关节（如 `把 beret_hat 绑定到 head`）→ 调用 `rebind_part`（秒级生效，无需重编）。",
          "- 用户要求渲染/生成展示视频或短片 → 调用 `render_video`。",
          "- 用户询问当前模型部件、绑骨分数、评审报告或进度 → 调用 `inspect_job` 或直接结合上下文用简洁中文回复。",
          "- 仅当用户纯闲聊、咨询设计建议或 forceAction=chat 时，不调用工具，直接用简洁友好的中文（80~220字）回复。",
        ];

        if (activeJob) {
          systemLines.push(
            `\n当前画布模型：id=${activeJob.id}, 名称=${activeJob.name}, 版本=v${activeJob.version ?? 1}, 状态=${activeJob.status}, 可增量编辑=${Boolean(activeJob.status === "succeeded" && activeJob.artifacts["source.sculta"])}`,
          );
          if (partSummary.rigSummary) systemLines.push(`绑骨概览：${partSummary.rigSummary}`);
          if (partSummary.partNames.length > 0) {
            systemLines.push(`部件绑定：${partSummary.partNames.slice(0, 18).join(", ")}`);
          }
          if (activeJob.telemetry?.visualCritique) {
            const vc = activeJob.telemetry.visualCritique;
            systemLines.push(`独立视觉评审：${vc.scores.overall}/100 (pass=${vc.pass})`);
          }
        } else {
          systemLines.push("\n当前画布未加载可编辑的生成任务（处于新创作上下文）。");
        }
        if (selectedPart) systemLines.push(`用户当前选中的 3D 部件：@${selectedPart}`);
        if (rigContext) {
          systemLines.push(
            `WebGL 实时自检：score=${rigContext.score ?? "--"}/100, ok=${rigContext.ok}${
              rigContext.failedChecks?.length ? `, 异常=${rigContext.failedChecks.join("; ")}` : ""
            }`,
          );
        }

        const priorMessages = (options.history || []).slice(-6).map((t) =>
          t.role === "user"
            ? { role: "user" as const, content: t.text, timestamp: Date.now() }
            : ({
                role: "assistant" as const,
                content: [{ type: "text" as const, text: t.text }],
                api: runtime.model!.api,
                provider: runtime.model!.provider,
                model: runtime.model!.id,
                usage: {
                  input: 0,
                  output: 0,
                  cacheRead: 0,
                  cacheWrite: 0,
                  totalTokens: 0,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                },
                stopReason: "stop" as const,
                timestamp: Date.now(),
              } satisfies AssistantMessage),
        );

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 12_000);
        try {
          const assistantMsg = await completeSimple(
            runtime.model,
            {
              systemPrompt: systemLines.join("\n"),
              messages: [
                ...priorMessages,
                { role: "user" as const, content: rawMessage, timestamp: Date.now() },
              ],
              tools: forceAction === "chat" ? undefined : ORCHESTRATOR_TOOLS,
            },
            {
              apiKey,
              maxTokens: 600,
              reasoning: "minimal",
              signal: controller.signal,
            },
          );

          if (assistantMsg.stopReason !== "error") {
            const toolCalls = assistantMsg.content.filter(
              (c): c is ToolCall => c.type === "toolCall",
            );
            if (toolCalls.length > 0 && forceAction !== "chat") {
              const primary = toolCalls[0];
              return await executeOrchestratorToolCall(
                primary.name,
                (primary.arguments && typeof primary.arguments === "object"
                  ? primary.arguments
                  : {}) as Record<string, unknown>,
                toolCtx,
              );
            }

            const text = assistantMsg.content
              .filter((c): c is TextContent => c.type === "text")
              .map((c) => c.text)
              .join("\n")
              .trim();
            if (text) {
              return {
                action: "reply",
                reply: text,
                suggestedPrompts: suggestions,
              };
            }
          }
        } finally {
          clearTimeout(timer);
        }
      }
    } catch {
      // Fall through cleanly to deterministic offline orchestrator
    }
  }

  // 4. Deterministic fallback (offline / unconfigured LLM / forced chat)
  if (forceAction === "chat") {
    return executeOrchestratorToolCall("inspect_job", { includePartBindings: true }, toolCtx);
  }

  return dispatchDeterministicFallback({
    rawMessage,
    config,
    activeJob,
    rigPath,
    selectedPart,
    rigContext,
    hasReferenceAttached,
    jobActions,
  });
}
