import path from "node:path";
import { AuthStorage, getAgentDir, ModelRegistry } from "@mariozechner/pi-coding-agent";
import type { Api, Model } from "@mariozechner/pi-ai";
import type { LlmApiProtocol, LlmConfig, LlmRole, LlmThinkingLevel, SaasConfig } from "../config.js";

export interface ResolvedLlmSummary {
  configured: boolean;
  provider: string | null;
  modelId: string | null;
  baseUrl: string | null;
  protocol: string | null;
  supportsVision: boolean;
  reasoning: boolean;
  thinkingLevel: string | null;
}

export interface ResolvedLlmRuntime {
  authStorage: AuthStorage;
  modelRegistry: ModelRegistry;
  model: Model<Api> | undefined;
  thinkingLevel: LlmThinkingLevel | undefined;
  summary: ResolvedLlmSummary;
}

const PROVIDER_ENV_KEYS: Array<{ provider: string; envKeys: string[]; defaultProtocol: LlmApiProtocol }> = [
  { provider: "anthropic", envKeys: ["ANTHROPIC_API_KEY"], defaultProtocol: "anthropic-messages" },
  { provider: "google", envKeys: ["GEMINI_API_KEY", "GOOGLE_API_KEY"], defaultProtocol: "google-generative-ai" },
  { provider: "openai", envKeys: ["OPENAI_API_KEY"], defaultProtocol: "openai-completions" },
  { provider: "openrouter", envKeys: ["OPENROUTER_API_KEY"], defaultProtocol: "openai-completions" },
  { provider: "deepseek", envKeys: ["DEEPSEEK_API_KEY"], defaultProtocol: "openai-completions" },
  { provider: "xai", envKeys: ["XAI_API_KEY"], defaultProtocol: "openai-completions" },
  { provider: "mistral", envKeys: ["MISTRAL_API_KEY"], defaultProtocol: "openai-completions" },
  { provider: "groq", envKeys: ["GROQ_API_KEY"], defaultProtocol: "openai-completions" },
];

function splitProviderAndModel(
  explicitProvider: string | undefined,
  rawModel: string | undefined,
): { provider: string | undefined; modelId: string | undefined } {
  if (!rawModel) return { provider: explicitProvider, modelId: undefined };
  if (!explicitProvider && rawModel.includes("/")) {
    const slashIdx = rawModel.indexOf("/");
    const prefix = rawModel.slice(0, slashIdx).trim();
    const rest = rawModel.slice(slashIdx + 1).trim();
    // Avoid splitting OpenRouter model IDs like `anthropic/claude-sonnet-4-5` when OPENROUTER_API_KEY is active
    const knownDirectProviders = new Set(PROVIDER_ENV_KEYS.map((p) => p.provider).concat(["custom"]));
    if (knownDirectProviders.has(prefix) && rest) {
      return { provider: prefix, modelId: rest };
    }
  }
  return { provider: explicitProvider, modelId: rawModel };
}

function inferProviderFromEnv(llm: LlmConfig): string | undefined {
  if (llm.provider) return llm.provider;
  if (llm.baseUrl) return "custom";
  for (const item of PROVIDER_ENV_KEYS) {
    if (item.envKeys.some((k) => Boolean(process.env[k]?.trim()))) {
      return item.provider;
    }
  }
  return undefined;
}

function resolveApiKeyForProvider(provider: string | undefined, llm: LlmConfig): string | undefined {
  if (llm.apiKey) return llm.apiKey;
  if (!provider) return undefined;
  const entry = PROVIDER_ENV_KEYS.find((p) => p.provider === provider);
  if (!entry) return undefined;
  for (const envKey of entry.envKeys) {
    const val = process.env[envKey]?.trim();
    if (val) return val;
  }
  return undefined;
}

/**
 * Resolve Pi `AuthStorage`, `ModelRegistry`, and active `Model` from Web SaaS `.env` config.
 *
 * Supports:
 * 1. Custom endpoints (`LLM_BASE_URL` + `LLM_API_KEY` + `LLM_MODEL` + `LLM_API_PROTOCOL`)
 *    for OpenAI-compatible gateways, Anthropic proxies, Gemini proxies, vLLM, OneAPI/NewAPI.
 * 2. Official providers (`ANTHROPIC_API_KEY` / `GEMINI_API_KEY` / `OPENAI_API_KEY` / etc.)
 *    with optional `LLM_MODEL` (or `PI_MODEL`) pinning.
 * 3. Fallback to persisted `~/.pi/agent/models.json` & `auth.json` if present.
 */
export function resolveLlmRuntime(llm: LlmConfig): ResolvedLlmRuntime {
  const agentDir = getAgentDir();
  const authStorage = AuthStorage.create(path.join(agentDir, "auth.json"));
  const modelRegistry = ModelRegistry.create(authStorage, path.join(agentDir, "models.json"));

  const split = splitProviderAndModel(llm.provider, llm.model);
  const provider = split.provider || inferProviderFromEnv(llm);
  const requestedModelId = split.modelId;
  const resolvedApiKey = resolveApiKeyForProvider(provider, llm);

  // Inject runtime API key override (in-memory only, never persisted to disk)
  if (provider && resolvedApiKey) {
    authStorage.setRuntimeApiKey(provider, resolvedApiKey);
  }

  // Case 1: Custom endpoint (`LLM_BASE_URL`) configured via environment variables
  if (llm.baseUrl) {
    const targetProvider = provider || "custom";
    const existingModel = requestedModelId
      ? modelRegistry.find(targetProvider, requestedModelId)
      : undefined;

    if (existingModel && !llm.provider) {
      // Override baseUrl on built-in provider models
      modelRegistry.registerProvider(targetProvider, {
        baseUrl: llm.baseUrl,
        apiKey: resolvedApiKey,
      });
    } else if (requestedModelId) {
      // Register custom gateway/proxy provider + explicit model with vision enabled for Visual Self-QA
      modelRegistry.registerProvider(targetProvider, {
        baseUrl: llm.baseUrl,
        apiKey: resolvedApiKey,
        api: llm.apiProtocol,
        models: [
          {
            id: requestedModelId,
            name: requestedModelId,
            api: llm.apiProtocol,
            baseUrl: llm.baseUrl,
            reasoning: llm.reasoning,
            input: ["text", "image"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: llm.contextWindow,
            maxTokens: llm.maxTokens,
          },
        ],
      });
    } else {
      // Override baseUrl for all built-in models under targetProvider
      modelRegistry.registerProvider(targetProvider, {
        baseUrl: llm.baseUrl,
        apiKey: resolvedApiKey,
      });
    }

    if (resolvedApiKey) {
      authStorage.setRuntimeApiKey(targetProvider, resolvedApiKey);
    }
  }

  // Resolve target Model object
  let selectedModel: Model<Api> | undefined;

  if (requestedModelId) {
    if (provider) {
      selectedModel = modelRegistry.find(provider, requestedModelId);
    }
    if (!selectedModel) {
      // Fallback: search by model ID across available models first, then all models
      selectedModel =
        modelRegistry.getAvailable().find((m) => m.id === requestedModelId) ||
        modelRegistry.getAll().find((m) => m.id === requestedModelId);
    }
    // If user specified a brand-new model ID for an official provider not yet in Pi's catalog, register it
    if (!selectedModel && provider && resolvedApiKey) {
      const envMeta = PROVIDER_ENV_KEYS.find((p) => p.provider === provider);
      const protocol = envMeta?.defaultProtocol ?? llm.apiProtocol;
      modelRegistry.registerProvider(provider, {
        apiKey: resolvedApiKey,
        api: protocol,
        models: [
          {
            id: requestedModelId,
            name: requestedModelId,
            api: protocol,
            reasoning: llm.reasoning,
            input: ["text", "image"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: llm.contextWindow,
            maxTokens: llm.maxTokens,
          },
        ],
      });
      selectedModel = modelRegistry.find(provider, requestedModelId);
    }
  } else {
    // Pick best available model (prefer multimodal vision-capable models for 4-view Self-QA)
    const available = modelRegistry.getAvailable();
    const scoped = provider ? available.filter((m) => m.provider === provider) : available;
    const pool = scoped.length > 0 ? scoped : available;
    selectedModel = pool.find((m) => m.input.includes("image")) || pool[0];
  }

  const configured = Boolean(
    selectedModel &&
      (modelRegistry.hasConfiguredAuth(selectedModel) || Boolean(resolvedApiKey)),
  );

  return {
    authStorage,
    modelRegistry,
    model: selectedModel,
    thinkingLevel: llm.thinkingLevel,
    summary: {
      configured,
      provider: selectedModel?.provider ?? provider ?? null,
      modelId: selectedModel?.id ?? requestedModelId ?? null,
      baseUrl: selectedModel?.baseUrl ?? llm.baseUrl ?? null,
      protocol: selectedModel?.api ?? (llm.baseUrl ? llm.apiProtocol : null),
      supportsVision: Boolean(selectedModel?.input.includes("image")),
      reasoning: Boolean(selectedModel?.reasoning ?? llm.reasoning),
      thinkingLevel: llm.thinkingLevel ?? null,
    },
  };
}

/**
 * Resolve role-specific LLM runtime (`orchestrator`, `author`, `critic`),
 * falling back cleanly to `config.llm` when role overrides are unset or partial.
 */
export function resolveLlmRuntimeForRole(config: SaasConfig, role: LlmRole): ResolvedLlmRuntime {
  const roleCfg = config.llmRoles?.[role];
  const merged: LlmConfig = roleCfg
    ? {
        provider: roleCfg.provider ?? config.llm.provider,
        apiProtocol: roleCfg.apiProtocol || config.llm.apiProtocol,
        baseUrl: roleCfg.baseUrl ?? config.llm.baseUrl,
        apiKey: roleCfg.apiKey ?? config.llm.apiKey,
        model: roleCfg.model ?? config.llm.model,
        contextWindow: roleCfg.contextWindow || config.llm.contextWindow,
        maxTokens: roleCfg.maxTokens || config.llm.maxTokens,
        reasoning: roleCfg.reasoning ?? config.llm.reasoning,
        thinkingLevel: roleCfg.thinkingLevel ?? config.llm.thinkingLevel,
      }
    : config.llm;
  return resolveLlmRuntime(merged);
}

/**
 * Inspect non-sensitive summaries for all tiered LLM roles (`orchestrator`, `author`, `critic`).
 */
export function getLlmRolesSummary(config: SaasConfig): Record<LlmRole, ResolvedLlmSummary> {
  return {
    orchestrator: resolveLlmRuntimeForRole(config, "orchestrator").summary,
    author: resolveLlmRuntimeForRole(config, "author").summary,
    critic: resolveLlmRuntimeForRole(config, "critic").summary,
  };
}
