import fs from "node:fs";
import path from "node:path";
import { completeSimple } from "@mariozechner/pi-ai";
import type { SaasConfig } from "../config.js";
import type { JobRecord } from "./jobManager.js";
import { resolveLlmRuntime } from "./llmConfig.js";
import { searchReferencesWithConfig, type CcReferenceAsset } from "./referenceSearch.js";
import { generateTurnaroundReference } from "./turnaroundGenerator.js";
import { routeArchetypeFromPrompt } from "./archetypeRouter.js";

export type AgentChatAction = "reply" | "generate" | "edit" | "search_refs";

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

export interface AgentChatResponse {
  action: AgentChatAction;
  reply: string;
  refinedPrompt?: string;
  suggestedName?: string;
  references?: CcReferenceAsset[];
  suggestedPrompts: AgentSuggestedPrompt[];
}

const PURE_GREETING_RE = /^(你好|您好|hi|hello|hey|在吗|哈喽|早上好|下午好|晚上好)[！!？?.\s]*$/i;
const HELP_OR_CAPABILITY_RE = /(你能做什么|你是谁|怎么用|有什么功能|支持哪些|工作流|怎么操作|help)/i;
const SEARCH_REF_RE =
  /((找|搜|检索|查|推荐|有没有|看看).{0,18}(google|四视图|三视图|正交视图|turnaround|参考图|参考模型|参考|素材)|(google|四视图|三视图).{0,12}(参考|图|检索|搜))/i;
const EXPLICIT_NEW_GEN_RE = /^(重新生成|新建|新做|重做一个|从零生成|帮我新建|帮我新做)/i;
const CONCRETE_BUILD_RE =
  /(生成|创建|建模|做一[只个张条座辆]|捏一|雕塑|把.{1,20}(改|换|变|加|删|去掉|放大|缩小|拉长|缩短|调|移)|在.{1,16}(加上|添加|戴上|挂上|配一个)|针对部件|重绑|修复动作|修复绑骨|去掉|删除|换色|配色改成|换个颜色|戴一顶|wear|add a|make a|change the|recolor)/i;
const CONSULTATION_RE =
  /^(为什么|怎么才能|如何|有哪些|看看|分析|检查|诊断|解释|评价|目前|现在|当前模型|帮我看看|给.{0,4}建议|推荐几个|哪个好)|[？?]$/i;

function extractSearchQuery(message: string): string {
  const cleaned = message
    .replace(/(帮我|请|麻烦|找一下|搜索|检索|查一下|看看|有没有|推荐|一些|几个|的|cc0|cc-by|参考模型|参考|公共模型|素材|模型)/gi, " ")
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
      { label: "🎨 调整主配色", prompt: "把主色调调整为温暖奶油白配鼠尾草绿，保留全部动作绑定" },
      { label: "🩺 检视部件与绑骨", prompt: "当前模型有哪些部件和关节？动作绑骨状态如何？" },
    ];
  }
  return [
    { label: "🦊 Q版四足小柴犬", prompt: "一只Q版小柴犬公仔，戴着暖橙色围巾，自然四足站立" },
    { label: "🐻 学院风小熊手办", prompt: "一只穿着鼠尾草绿毛衣和贝雷帽的毛绒泰迪熊公仔" },
    { label: "🦅 展翅金色凤凰", prompt: "一只展翅停栖在黑曜石底座上的火焰金色凤凰雕塑" },
    { label: "🔍 搜索狐狸 Google 四视图", prompt: "帮我搜一下狐狸的 Google 四视图参考图" },
  ];
}

function buildFallbackConversationalReply(options: {
  message: string;
  activeJob: JobRecord | null;
  selectedPart?: string;
  rigContext?: AgentRigContext;
  partSummary: { partNames: string[]; rigSummary?: string };
}): { reply: string; suggestedPrompts: AgentSuggestedPrompt[] } {
  const { message, activeJob, selectedPart, rigContext, partSummary } = options;

  if (PURE_GREETING_RE.test(message)) {
    const contextHint = activeJob
      ? `当前画布已加载 **${activeJob.name}**（v${activeJob.version ?? 1}），你可以直接让我微调部件、改配色，或者随时开启「+ 新对话」创作新角色。`
      : "告诉我你想生成的 3D 角色、手办或动物形态，我会一边流式编写 Sculta 脚本一边在 3D 展台实时成型。";
    return {
      reply: `你好！我是 **Nuwa 3D Agent**，你的对话式 3D 雕塑与绑骨助手。\n\n${contextHint}`,
      suggestedPrompts: defaultSuggestionsForContext(activeJob, selectedPart, rigContext),
    };
  }

  if (HELP_OR_CAPABILITY_RE.test(message)) {
    return {
      reply:
        "我可以全程通过对话协助你完成 3D 创作：\n" +
        "- **从零建模**：支持双足手办、四足动物、飞禽与水生生物原型，自动流式绘制并在 3D 视口逐件生长。\n" +
        "- **多轮精准二改**：选中画布任意部件点 `@` 绑定上下文，直接说「把围巾换深蓝色」「耳朵放大 25%」即可产出 `v2 / v3` 版本。\n" +
        "- **CC0/CC-BY 参考二创**：输入「搜一下狐狸参考模型」即可在对话里挑选公开 3D 素材并做视觉重建或 Kitbash 配件融合。\n" +
        "- **动作绑骨自检**：自动校验水密性与 15 关节运动响应，异常可直接一键生成修复方案。",
      suggestedPrompts: defaultSuggestionsForContext(activeJob, selectedPart, rigContext),
    };
  }

  if (activeJob) {
    const lines = [
      `当前画布资产：**${activeJob.name}**（\`v${activeJob.version ?? 1}\` · 模式 \`${activeJob.mode}\`）`,
    ];
    if (partSummary.rigSummary) {
      lines.push(`- 绑骨概览：${partSummary.rigSummary}`);
    } else if (rigContext) {
      lines.push(
        `- WebGL 实时自检：**${rigContext.score ?? "--"}/100**（${rigContext.ok ? "PASS" : "需修复"}）· ${rigContext.archetype?.toUpperCase() || "RIG"} · ${rigContext.jointCount ?? 0} 关节`,
      );
    }
    if (selectedPart) {
      lines.push(`- 已聚焦部件：\`@${selectedPart}\``);
    }
    if (partSummary.partNames.length > 0) {
      lines.push(`- 部件绑定：\`${partSummary.partNames.slice(0, 12).join("`, `")}\`${partSummary.partNames.length > 12 ? " …" : ""}`);
    }
    if (rigContext?.failedChecks?.length) {
      lines.push(`- 待修复告警：${rigContext.failedChecks.join("；")}`);
    }
    lines.push("\n直接告诉我修改指令（例如配色、尺寸、新增配件或重绑建议），我就会立即帮你编译出下一版模型！");
    return {
      reply: lines.join("\n"),
      suggestedPrompts: defaultSuggestionsForContext(activeJob, selectedPart, rigContext),
    };
  }

  return {
    reply:
      "目前尚未加载自定义生成任务。你可以直接描述想要创作的 3D 角色（支持人物手办、四足萌宠、飞禽、水生生物），或者让我先帮你检索 CC0 公开参考模型。",
    suggestedPrompts: defaultSuggestionsForContext(null, selectedPart, rigContext),
  };
}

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
}): Promise<AgentChatResponse> {
  const rawMessage = options.message.trim();
  const { config, activeJob, rigPath = null, selectedPart, rigContext, hasReferenceAttached, forceAction = "auto" } = options;
  const partSummary = readJobPartSummary(rigPath);

  const buildActionPrompt = (): string => {
    if (selectedPart && !rawMessage.includes(selectedPart)) {
      return `针对部件 ${selectedPart}：${rawMessage}`;
    }
    return rawMessage;
  };

  // 1. Explicit forced actions
  if (forceAction === "generate") {
    const routed = routeArchetypeFromPrompt(rawMessage);
    return {
      action: "generate",
      refinedPrompt: buildActionPrompt(),
      suggestedName: rawMessage.slice(0, 28),
      reply: `收到！已识别为 **${routed.archetype.toUpperCase()}** 体态创作任务，正在调度 Pi 3D Agent 开始流式雕塑…`,
      suggestedPrompts: [],
    };
  }

  if (forceAction === "edit" && activeJob) {
    return {
      action: "edit",
      refinedPrompt: buildActionPrompt(),
      reply: `好的！将基于 **${activeJob.name} (v${activeJob.version ?? 1})** 执行增量修改，保持现有优良结构与动作绑定不变…`,
      suggestedPrompts: [],
    };
  }

  // 2. AI Image-LLM (gpt-image-2.6) 4-view turnaround reference sheet generation inside conversation
  if (forceAction === "auto" && SEARCH_REF_RE.test(rawMessage) && !hasReferenceAttached) {
    const q = extractSearchQuery(rawMessage);
    if (/^https?:\/\/\S+/i.test(q)) {
      const searchRes = await searchReferencesWithConfig(q, config, { limit: 4 });
      return {
        action: "search_refs",
        references: searchRes.results,
        reply:
          searchRes.results.length > 0
            ? `已识别直链四视图参考图「${searchRes.queryEn}」。点击下方卡片即可挂载用于 3D 雕塑重建：`
            : `未能解析该参考图链接「${q}」。`,
        suggestedPrompts: defaultSuggestionsForContext(activeJob, selectedPart, rigContext),
      };
    }
    const genRes = await generateTurnaroundReference(q, config);
    const count = genRes.assets.length;
    const reply =
      count > 0
        ? `已使用图像模型 **${genRes.model}** 为你生成「${genRes.queryEn || q}」**四视图 / Turnaround 参考图**（正/侧/背/顶视角，耗时 ${(genRes.elapsedMs / 1000).toFixed(1)}s）。点击下方卡片即可挂载用于 3D 雕塑重建：`
        : genRes.setupHint ||
          `图像模型 **${genRes.model}** 暂未能生成「${q}」四视图参考图，可在参考面板直接粘贴图片直链 URL。`;
    return {
      action: "search_refs",
      references: genRes.assets,
      reply,
      suggestedPrompts: defaultSuggestionsForContext(activeJob, selectedPart, rigContext),
    };
  }

  // 3. Explicit new-creation request or reference-attached creation
  if (forceAction === "auto" && (hasReferenceAttached || EXPLICIT_NEW_GEN_RE.test(rawMessage))) {
    const cleanPrompt = rawMessage.replace(/^(重新生成|新建一个|新建|新做一个|从零生成)[:：\s]*/i, "").trim() || rawMessage;
    const routed = routeArchetypeFromPrompt(cleanPrompt);
    return {
      action: "generate",
      refinedPrompt: selectedPart && !cleanPrompt.includes(selectedPart) ? `针对部件 ${selectedPart}：${cleanPrompt}` : cleanPrompt,
      suggestedName: cleanPrompt.slice(0, 28),
      reply: hasReferenceAttached
        ? `收到！已挂载参考资产并匹配 **${routed.archetype.toUpperCase()}** 骨架，开始为你流式建模与绑骨…`
        : `收到！已为你开启全新 **${routed.archetype.toUpperCase()}** 3D 创作任务，马上开始流式雕刻…`,
      suggestedPrompts: [],
    };
  }

  // 4. Pure conversational / Q&A / analysis turn (never kicks off slow compile jobs for greetings/questions)
  const isPureChat =
    forceAction === "chat" ||
    PURE_GREETING_RE.test(rawMessage) ||
    HELP_OR_CAPABILITY_RE.test(rawMessage) ||
    (CONSULTATION_RE.test(rawMessage) && !CONCRETE_BUILD_RE.test(rawMessage));

  if (isPureChat) {
    const fallback = buildFallbackConversationalReply({
      message: rawMessage,
      activeJob,
      selectedPart,
      rigContext,
      partSummary,
    });

    // Try fast LLM conversational turn when configured
    const runtime = resolveLlmRuntime(config.llm);
    if (runtime.model) {
      try {
        const apiKey = await runtime.modelRegistry.getApiKeyForProvider(runtime.model.provider);
        if (apiKey) {
          const contextLines: string[] = [
            "你是 Nuwa 3D Agent，一个专注于程序化 3D 角色建模（Sculta-Pipe）、WebGL 自动绑骨（15 关节）和 CC0/CC-BY 参考二创的 AI 助手。",
            "请用简洁、友好、专业的中文直接回答用户问题（80~220字以内，可以使用 Markdown 列表与反引号代码标出部件/关节名）。",
            "如果用户是在询问修改建议，请在结尾用自然语言提示他可直接发送修改指令。",
          ];
          if (activeJob) {
            contextLines.push(
              `\n当前画布模型信息：名称=${activeJob.name}, 版本=v${activeJob.version ?? 1}, 状态=${activeJob.status}, 模式=${activeJob.mode}, ` +
                (activeJob.summary ? `摘要=${activeJob.summary}, ` : "") +
                (partSummary.rigSummary ? `绑骨=${partSummary.rigSummary}` : ""),
            );
            if (partSummary.partNames.length > 0) {
              contextLines.push(`部件绑定列表：${partSummary.partNames.slice(0, 18).join(", ")}`);
            }
          } else {
            contextLines.push("\n当前画布未绑定特定生成任务（用户尚未开启对话创作或已开启新对话）。");
          }
          if (selectedPart) {
            contextLines.push(`用户当前选中了 3D 部件：@${selectedPart}`);
          }
          if (rigContext) {
            contextLines.push(
              `前端 WebGL 实时动作自检状态：分数=${rigContext.score ?? "--"}/100, ok=${rigContext.ok}, ` +
                (rigContext.failedChecks?.length ? `异常项=${rigContext.failedChecks.join("; ")}` : "无异常"),
            );
          }

          const priorMessages = (options.history || []).slice(-6).map((t) => ({
            role: t.role as "user" | "assistant",
            content: t.text,
            timestamp: Date.now(),
          }));

          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 8000);
          try {
            const assistantMsg = await completeSimple(
              runtime.model,
              {
                systemPrompt: contextLines.join("\n"),
                messages: [
                  ...priorMessages.map((m) =>
                    m.role === "user"
                      ? { role: "user" as const, content: m.content, timestamp: m.timestamp }
                      : {
                          role: "assistant" as const,
                          content: [{ type: "text" as const, text: m.content }],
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
                          timestamp: m.timestamp,
                        },
                  ),
                  { role: "user" as const, content: rawMessage, timestamp: Date.now() },
                ],
              },
              {
                apiKey,
                maxTokens: 512,
                reasoning: "minimal",
                signal: controller.signal,
              },
            );
            const text = assistantMsg.content
              .filter((c): c is { type: "text"; text: string } => c.type === "text")
              .map((c) => c.text)
              .join("\n")
              .trim();
            if (text && assistantMsg.stopReason !== "error") {
              return {
                action: "reply",
                reply: text,
                suggestedPrompts: fallback.suggestedPrompts,
              };
            }
          } finally {
            clearTimeout(timer);
          }
        }
      } catch {
        // Fall through cleanly to deterministic structured reply
      }
    }

    return {
      action: "reply",
      reply: fallback.reply,
      suggestedPrompts: fallback.suggestedPrompts,
    };
  }

  // 5. Default action routing: incremental edit if an editable model is bound, otherwise new generation!
  if (activeJob && activeJob.status === "succeeded" && activeJob.artifacts["source.sculta"]) {
    const nextVer = (activeJob.version ?? 1) + 1;
    return {
      action: "edit",
      refinedPrompt: buildActionPrompt(),
      reply: `收到！正基于 **${activeJob.name} (v${activeJob.version ?? 1})** 进行对话式增量修改，即将生成 **v${nextVer}**…`,
      suggestedPrompts: [],
    };
  }

  const routed = routeArchetypeFromPrompt(rawMessage);
  return {
    action: "generate",
    refinedPrompt: buildActionPrompt(),
    suggestedName: rawMessage.slice(0, 28),
    reply: `好的！已为您规划 **${routed.archetype.toUpperCase()}** 骨架方案，正在调度 3D Sculpting Agent 实时绘制与自动绑骨…`,
    suggestedPrompts: [],
  };
}
