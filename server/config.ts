import fs from "node:fs";
import path from "node:path";

export interface TenantApiKey {
  tenantId: string;
  key: string;
}

export type LlmApiProtocol =
  | "openai-completions"
  | "openai-responses"
  | "anthropic-messages"
  | "google-generative-ai";

export type LlmThinkingLevel = "off" | "minimal" | "low" | "medium" | "high";

export interface LlmConfig {
  provider: string | undefined;
  apiProtocol: LlmApiProtocol;
  baseUrl: string | undefined;
  apiKey: string | undefined;
  model: string | undefined;
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  thinkingLevel: LlmThinkingLevel | undefined;
}

export type LlmRole = "orchestrator" | "author" | "critic";

export interface LlmRoleConfigs {
  orchestrator: LlmConfig;
  author: LlmConfig;
  critic: LlmConfig;
}

export type ImageLlmProvider = "auto" | "cloudflare-ai" | "openai-compat";

export interface ImageLlmConfig {
  provider: ImageLlmProvider;
  model: string;
  baseUrl: string | undefined;
  apiKey: string | undefined;
  size: string;
  timeoutMs: number;
  cloudflareAccountId: string | undefined;
  cloudflareApiToken: string | undefined;
  cloudflareModel: string;
  cloudflareSteps: number;
  cloudflareBaseUrl: string;
}

export interface SaasConfig {
  port: number;
  host: string;
  dataDir: string;
  webDistDir: string;
  publicDir: string;
  scultaDir: string;
  publicBaseUrl: string;
  corsOrigins: string[];
  apiKeys: TenantApiKey[];
  authRequired: boolean;
  rateLimitRpm: number;
  maxConcurrentJobs: number;
  maxConcurrentVideoJobs: number;
  jobTimeoutMs: number;
  maxRefinementRounds: number;
  visualCriticThreshold: number;
  referenceConsistencyThreshold: number;
  maxAutoConsistencyRetries: number;
  verifyReferenceCooldownMs: number;
  enableHeadlessWebglQa: boolean;
  maxRequestBodyBytes: number;
  enablePiAgent: boolean;
  llm: LlmConfig;
  llmRoles: LlmRoleConfigs;
  scultaBin: string;
  browserExecutable: string | undefined;
  polyPizzaApiKey: string | undefined;
  sketchfabApiToken: string | undefined;
  imageLlm: ImageLlmConfig;
  maxReferenceGlbBytes: number;
}

/**
 * Lightweight zero-dependency `.env` loader for native Node.js deployment.
 * Existing process.env values always take precedence over `.env`.
 */
export function loadDotEnvIfPresent(cwd = process.cwd()): void {
  const envPath = path.resolve(cwd, ".env");
  if (!fs.existsSync(envPath)) return;

  const raw = fs.readFileSync(envPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    if (!key || process.env[key] !== undefined) continue;
    let val = trimmed.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    process.env[key] = val;
  }
}

function parseApiKeys(raw: string | undefined): TenantApiKey[] {
  if (!raw || !raw.trim()) return [];
  const entries: TenantApiKey[] = [];
  for (const token of raw.split(",")) {
    const trimmed = token.trim();
    if (!trimmed) continue;
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx > 0) {
      const tenantId = trimmed.slice(0, colonIdx).trim();
      const key = trimmed.slice(colonIdx + 1).trim();
      if (tenantId && key) entries.push({ tenantId, key });
    } else {
      entries.push({ tenantId: `tenant_${entries.length + 1}`, key: trimmed });
    }
  }
  return entries;
}

function parseApiProtocol(raw: string | undefined): LlmApiProtocol {
  const normalized = (raw || "").trim().toLowerCase();
  if (
    normalized === "openai-completions" ||
    normalized === "openai-responses" ||
    normalized === "anthropic-messages" ||
    normalized === "google-generative-ai"
  ) {
    return normalized;
  }
  return "openai-completions";
}

function parseThinkingLevel(raw: string | undefined): LlmThinkingLevel | undefined {
  const normalized = (raw || "").trim().toLowerCase();
  if (
    normalized === "off" ||
    normalized === "minimal" ||
    normalized === "low" ||
    normalized === "medium" ||
    normalized === "high"
  ) {
    return normalized;
  }
  return undefined;
}

export function loadConfig(cwd = process.cwd(), options?: { skipDotEnv?: boolean }): SaasConfig {
  if (!options?.skipDotEnv) {
    loadDotEnvIfPresent(cwd);
  }

  const port = Number(process.env.PORT || 8080);
  const host = process.env.HOST || "0.0.0.0";
  const apiKeys = parseApiKeys(process.env.SAAS_API_KEYS);
  const corsRaw = (process.env.CORS_ORIGINS || "*").trim();
  const corsOrigins =
    corsRaw === "*"
      ? ["*"]
      : corsRaw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);

  const rawModel = (process.env.LLM_MODEL || process.env.PI_MODEL || "").trim() || undefined;
  const rawBaseUrl = (process.env.LLM_BASE_URL || "").trim().replace(/\/+$/, "") || undefined;
  const rawApiKey = (process.env.LLM_API_KEY || "").trim() || undefined;
  const rawProvider = (process.env.LLM_PROVIDER || "").trim() || undefined;

  const parsedThinkingLevel = parseThinkingLevel(process.env.LLM_THINKING_LEVEL);
  const resolvedReasoning =
    process.env.LLM_REASONING === "true"
      ? true
      : process.env.LLM_REASONING === "false"
        ? false
        : Boolean(parsedThinkingLevel && parsedThinkingLevel !== "off");

  const baseLlm: LlmConfig = {
    provider: rawProvider,
    apiProtocol: parseApiProtocol(process.env.LLM_API_PROTOCOL),
    baseUrl: rawBaseUrl,
    apiKey: rawApiKey,
    model: rawModel,
    contextWindow: Math.max(4096, Number(process.env.LLM_CONTEXT_WINDOW || 128000)),
    maxTokens: Math.max(512, Number(process.env.LLM_MAX_TOKENS || 32768)),
    reasoning: resolvedReasoning,
    thinkingLevel: parsedThinkingLevel,
  };

  const resolveRoleLlm = (prefix: "ORCHESTRATOR_LLM" | "AUTHOR_LLM" | "CRITIC_LLM"): LlmConfig => {
    const roleProvider = (process.env[`${prefix}_PROVIDER`] || "").trim() || baseLlm.provider;
    const roleProtocolRaw = process.env[`${prefix}_API_PROTOCOL`];
    const roleProtocol = roleProtocolRaw ? parseApiProtocol(roleProtocolRaw) : baseLlm.apiProtocol;
    const roleBaseUrl =
      (process.env[`${prefix}_BASE_URL`] || "").trim().replace(/\/+$/, "") || baseLlm.baseUrl;
    const roleApiKey = (process.env[`${prefix}_API_KEY`] || "").trim() || baseLlm.apiKey;
    const roleModel = (process.env[`${prefix}_MODEL`] || "").trim() || baseLlm.model;
    const roleThinkingRaw = process.env[`${prefix}_THINKING_LEVEL`];
    const roleThinking = roleThinkingRaw ? parseThinkingLevel(roleThinkingRaw) : baseLlm.thinkingLevel;
    const roleReasoningRaw = process.env[`${prefix}_REASONING`];
    const roleReasoning =
      roleReasoningRaw === "true"
        ? true
        : roleReasoningRaw === "false"
          ? false
          : roleThinkingRaw
            ? Boolean(roleThinking && roleThinking !== "off")
            : baseLlm.reasoning;
    const roleContextWindow = process.env[`${prefix}_CONTEXT_WINDOW`]
      ? Math.max(4096, Number(process.env[`${prefix}_CONTEXT_WINDOW`]))
      : baseLlm.contextWindow;
    const roleMaxTokens = process.env[`${prefix}_MAX_TOKENS`]
      ? Math.max(512, Number(process.env[`${prefix}_MAX_TOKENS`]))
      : baseLlm.maxTokens;

    return {
      provider: roleProvider,
      apiProtocol: roleProtocol,
      baseUrl: roleBaseUrl,
      apiKey: roleApiKey,
      model: roleModel,
      contextWindow: roleContextWindow,
      maxTokens: roleMaxTokens,
      reasoning: roleReasoning,
      thinkingLevel: roleThinking,
    };
  };

  return {
    port,
    host,
    dataDir: path.resolve(cwd, process.env.DATA_DIR || "data"),
    webDistDir: path.resolve(cwd, process.env.WEB_DIST_DIR || "dist"),
    publicDir: path.resolve(cwd, "public"),
    scultaDir: path.resolve(cwd, "sculta"),
    publicBaseUrl: (process.env.PUBLIC_BASE_URL || `http://127.0.0.1:${port}`).replace(/\/+$/, ""),
    corsOrigins,
    apiKeys,
    authRequired: apiKeys.length > 0,
    rateLimitRpm: Math.max(1, Number(process.env.RATE_LIMIT_RPM || 30)),
    maxConcurrentJobs: Math.max(1, Number(process.env.MAX_CONCURRENT_JOBS || 2)),
    maxConcurrentVideoJobs: Math.max(1, Number(process.env.MAX_CONCURRENT_VIDEO_JOBS || 1)),
    jobTimeoutMs: Math.max(10000, Number(process.env.JOB_TIMEOUT_MS || 300000)),
    maxRefinementRounds: Math.min(5, Math.max(0, Number(process.env.MAX_REFINEMENT_ROUNDS ?? 2) || 2)),
    visualCriticThreshold: Math.min(
      95,
      Math.max(40, Number(process.env.VISUAL_CRITIC_THRESHOLD ?? 75) || 75),
    ),
    referenceConsistencyThreshold: Math.min(
      95,
      Math.max(
        0,
        Number.isFinite(Number(process.env.REFERENCE_CONSISTENCY_THRESHOLD))
          ? Math.round(Number(process.env.REFERENCE_CONSISTENCY_THRESHOLD))
          : 50,
      ),
    ),
    maxAutoConsistencyRetries: Math.min(
      5,
      Math.max(
        0,
        Number.isFinite(Number(process.env.MAX_AUTO_CONSISTENCY_RETRIES))
          ? Math.round(Number(process.env.MAX_AUTO_CONSISTENCY_RETRIES))
          : 2,
      ),
    ),
    verifyReferenceCooldownMs: Math.max(
      0,
      Number(process.env.VERIFY_REFERENCE_COOLDOWN_MS ?? 15000),
    ),
    enableHeadlessWebglQa: process.env.ENABLE_HEADLESS_WEBGL_QA === "true",
    maxRequestBodyBytes: Math.max(32 * 1024, Number(process.env.MAX_BODY_BYTES || 2 * 1024 * 1024)),
    enablePiAgent: process.env.ENABLE_PI_AGENT !== "false",
    llm: baseLlm,
    llmRoles: {
      orchestrator: resolveRoleLlm("ORCHESTRATOR_LLM"),
      author: resolveRoleLlm("AUTHOR_LLM"),
      critic: resolveRoleLlm("CRITIC_LLM"),
    },
    scultaBin: process.env.SCULTA_BIN || "sculta-3d",
    browserExecutable: process.env.REMOTION_BROWSER_EXECUTABLE || process.env.CHROME_PATH || undefined,
    polyPizzaApiKey: (process.env.POLY_PIZZA_API_KEY || "").trim() || undefined,
    sketchfabApiToken: (process.env.SKETCHFAB_API_TOKEN || "").trim() || undefined,
    imageLlm: {
      provider: (() => {
        const raw = (process.env.IMAGE_LLM_PROVIDER || "auto").trim().toLowerCase();
        if (raw === "cloudflare-ai" || raw === "cloudflare" || raw === "workers-ai") return "cloudflare-ai";
        if (raw === "openai-compat" || raw === "openai") return "openai-compat";
        return "auto";
      })(),
      model: (process.env.IMAGE_LLM_MODEL || "gpt-image-2.6").trim() || "gpt-image-2.6",
      baseUrl:
        (process.env.IMAGE_LLM_BASE_URL || "")
          .trim()
          .replace(/\/+$/, "") || rawBaseUrl,
      apiKey:
        (process.env.IMAGE_LLM_API_KEY || "").trim() || rawApiKey || process.env.OPENAI_API_KEY?.trim() || undefined,
      size: (process.env.IMAGE_LLM_SIZE || "1024x1024").trim() || "1024x1024",
      timeoutMs: Math.min(
        300_000,
        Math.max(10_000, Number(process.env.IMAGE_LLM_TIMEOUT_MS || 90_000) || 90_000),
      ),
      cloudflareAccountId: (process.env.CLOUDFLARE_ACCOUNT_ID || "").trim() || undefined,
      cloudflareApiToken: (process.env.CLOUDFLARE_API_TOKEN || "").trim() || undefined,
      cloudflareModel:
        (process.env.CLOUDFLARE_IMAGE_MODEL || "@cf/black-forest-labs/flux-2-dev").trim() ||
        "@cf/black-forest-labs/flux-2-dev",
      cloudflareSteps: Math.min(
        50,
        Math.max(1, Number(process.env.CLOUDFLARE_IMAGE_STEPS || 20) || 20),
      ),
      cloudflareBaseUrl:
        (process.env.CLOUDFLARE_API_BASE_URL || "https://api.cloudflare.com/client/v4")
          .trim()
          .replace(/\/+$/, "") || "https://api.cloudflare.com/client/v4",
    },
    maxReferenceGlbBytes: Math.max(
      512 * 1024,
      Number(process.env.MAX_REF_GLB_BYTES || 6 * 1024 * 1024),
    ),
  };
}
