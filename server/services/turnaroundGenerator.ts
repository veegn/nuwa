import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { completeSimple, type TextContent } from "@mariozechner/pi-ai";
import type { SaasConfig } from "../config.js";
import { validateWebhookUrl } from "../auth.js";
import { resolveLlmRuntime } from "./llmConfig.js";
import { extractSearchQueryEn, isPropKeywordQuery, type CcReferenceAsset } from "./referenceSearch.js";

const SAFE_LOCAL_IMAGE_PATH_RE =
  /^\/api\/v1\/references\/images\/(ref_[a-zA-Z0-9_-]{4,64}\.(?:png|jpe?g|webp))$/;

export interface ParsedImageGenOutput {
  b64Json?: string;
  mimeType?: string;
  imageUrl?: string;
  revisedPrompt?: string;
  errorMessage?: string;
}

export interface ResolvedImageEndpoint {
  provider: "cloudflare-ai" | "openai-compat";
  model: string;
  baseUrl: string | undefined;
  apiKey: string | undefined;
  cloudflareAccountId: string | undefined;
  configured: boolean;
  openaiFallbackConfigured: boolean;
}

export interface GenerateTurnaroundResult {
  queryEn: string;
  promptUsed: string;
  model: string;
  provider?: "cloudflare-ai" | "openai-compat";
  imageLlmConfigured: boolean;
  backendUsed: "cloudflare-ai" | "image-llm" | "none";
  setupHint?: string;
  error?: string;
  elapsedMs: number;
  assets: CcReferenceAsset[];
}

export function getReferenceSheetsDir(dataDir: string): string {
  return path.join(dataDir, "reference-sheets");
}

export function isLocalReferenceImageUrl(url: string): boolean {
  return SAFE_LOCAL_IMAGE_PATH_RE.test(url.trim());
}

/**
 * Resolve a local `/api/v1/references/images/ref_*.png` URL strictly to its disk path
 * inside `<dataDir>/reference-sheets`, returning `null` for any invalid path.
 */
export function resolveLocalReferenceSheetPath(dataDir: string, rawUrlOrName: string): string | null {
  const trimmed = rawUrlOrName.trim();
  const urlMatch = trimmed.match(SAFE_LOCAL_IMAGE_PATH_RE);
  const candidateName = urlMatch ? urlMatch[1] : path.basename(trimmed);
  if (!/^ref_[a-zA-Z0-9_-]{4,64}\.(png|jpe?g|webp)$/.test(candidateName)) {
    return null;
  }
  const sheetsDir = path.resolve(getReferenceSheetsDir(dataDir));
  const resolved = path.resolve(sheetsDir, candidateName);
  if (!resolved.startsWith(sheetsDir + path.sep)) {
    return null;
  }
  return resolved;
}

/**
 * Resolve the active Image LLM provider (Cloudflare Workers AI or OpenAI-compatible gateway).
 * In `"auto"` mode, Cloudflare Workers AI takes priority whenever `CLOUDFLARE_ACCOUNT_ID` +
 * `CLOUDFLARE_API_TOKEN` are configured, preserving free daily Neurons quota.
 */
export function resolveImageLlmEndpoint(config: SaasConfig): ResolvedImageEndpoint {
  const img = config.imageLlm;
  const cfConfigured = Boolean(img.cloudflareAccountId && img.cloudflareApiToken);
  const openaiModel = img.model || "gpt-image-2.6";
  const openaiBase = img.baseUrl || (img.apiKey ? "https://api.openai.com/v1" : undefined);
  const openaiConfigured = Boolean(openaiModel && img.apiKey && openaiBase);

  const useCloudflare =
    img.provider === "cloudflare-ai" || (img.provider === "auto" && cfConfigured);

  if (useCloudflare) {
    return {
      provider: "cloudflare-ai",
      model: img.cloudflareModel || "@cf/black-forest-labs/flux-2-dev",
      baseUrl: img.cloudflareBaseUrl || "https://api.cloudflare.com/client/v4",
      apiKey: img.cloudflareApiToken,
      cloudflareAccountId: img.cloudflareAccountId,
      configured: cfConfigured,
      openaiFallbackConfigured: img.provider === "auto" && openaiConfigured,
    };
  }

  return {
    provider: "openai-compat",
    model: openaiModel,
    baseUrl: openaiBase,
    apiKey: img.apiKey,
    cloudflareAccountId: undefined,
    configured: openaiConfigured,
    openaiFallbackConfigured: false,
  };
}

export function isImageLlmConfigured(config: SaasConfig): boolean {
  return resolveImageLlmEndpoint(config).configured;
}

/**
 * Build a crisp full-color 4-view orthographic turnaround prompt tuned for FLUX.2 / Image LLMs & 3D Sculta modeling.
 */
export function buildTurnaroundImagePrompt(
  rawPrompt: string,
  options?: { archetype?: string; translatedSubjectEn?: string },
): { subjectEn: string; prompt: string } {
  const subjectEn = extractSearchQueryEn(rawPrompt);
  const cleanedRaw = rawPrompt
    .trim()
    .replace(/^(请|帮我)?(生成|画一下|绘制|创建|制作|生成一个|来一个)?/i, "")
    .replace(/(的四视图参考图|的四视图|的三视图|四视图|三视图|参考图)$/i, "")
    .trim();
  const translated = options?.translatedSubjectEn?.trim();
  const subjectDescriptor = translated
    ? translated
    : cleanedRaw && cleanedRaw.toLowerCase() !== subjectEn.toLowerCase() && /[^\x00-\x7f]/.test(cleanedRaw)
      ? `${subjectEn} (${cleanedRaw})`
      : cleanedRaw.length > subjectEn.length && /[a-z]/i.test(cleanedRaw)
        ? cleanedRaw
        : subjectEn;
  const inferredArchetype =
    options?.archetype || (isPropKeywordQuery(subjectEn) ? "object" : undefined);
  const combinedPoseText = `${rawPrompt} ${translated || ""}`;
  const wantsSpreadWings =
    /(展翅|张开翅膀|翼展|飞翔|腾飞|翱翔|spread\s*wings|open\s*wings|outstretched\s*wings|wings\s*wide|soaring|flying)/i.test(
      combinedPoseText,
    );
  const archetypeHint =
    inferredArchetype === "quadruped"
      ? "neutral standing quadruped or cute toy stance on level ground, distinct snout, ears, torso, legs, and tail"
      : inferredArchetype === "bird" || inferredArchetype === "winged" || inferredArchetype === "avian"
        ? wantsSpreadWings
          ? "majestic symmetrical perched silhouette with wide outstretched spread wings clearly visible in every view, distinct sculpted wing layers, beak, flame crest, claws gripping the perch, and flowing fan tail"
          : "symmetrical standing silhouette with distinct smooth layered wings, visible beak, crest, claws, and tail"
        : inferredArchetype === "mecha"
          ? "neutral symmetrical standing A-pose hard-surface mecha robot with crisp beveled armor panels, glowing visor, thruster backpack, and flat grounded boots"
          : inferredArchetype === "object" || inferredArchetype === "prop"
            ? "upright centered product orthographic silhouette on flat base, crisp beveled hard-surface details"
            : "neutral symmetrical standing A-pose with level feet on ground plane";

  const prompt = [
    `Full-color 4-view orthographic 3D modeling turnaround reference sheet of ${subjectDescriptor}.`,
    "Four clearly separated full-body views of the exact same character arranged in a neat 2x2 grid with identical proportions and colors on a clean solid light cream background (#f7f4ec):",
    "top-left: Front view, top-right: Right side profile view, bottom-left: Back view, bottom-right: Left side profile view.",
    `Pose & anatomy: ${archetypeHint}, complete intact head, body, limbs, clothing, and accessories in every single panel.`,
    "Style: clean minimalist designer vinyl collectible toy / Pop Mart 3D render made of smooth sculpted geometric volumes and bold simplified color blocks (NO tiny engraved feather noise, NO fine fur hatching, NO busy photorealistic micro-textures), crisp silhouette boundaries, soft even studio lighting, zero text, zero watermarks, zero cropping.",
  ].join(" ");

  return { subjectEn, prompt };
}

/**
 * Translate non-ASCII (e.g. Chinese) visual descriptions into rich English so FLUX / diffusion models
 * accurately render clothing, colors, species, and props instead of dropping non-English tokens.
 */
async function translateVisualSubjectToEnglish(rawText: string, config: SaasConfig): Promise<string | undefined> {
  if (!/[^\x00-\x7f]/.test(rawText)) return undefined;
  const roleCfg = config.llmRoles?.orchestrator || config.llm;
  const runtime = resolveLlmRuntime(roleCfg);
  if (!runtime.model) return undefined;
  try {
    const apiKey = await runtime.modelRegistry.getApiKeyForProvider(runtime.model.provider);
    if (!apiKey) return undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await completeSimple(
        runtime.model,
        {
          systemPrompt:
            "Translate the user's 3D character/object description into one concise, vivid English visual phrase (10-35 words) suitable for a text-to-image model. Preserve species, breed, outfit, colors, materials, and accessories accurately. Output ONLY the English phrase with no quotes or explanation.",
          messages: [{ role: "user", content: rawText, timestamp: Date.now() }],
        },
        {
          apiKey,
          maxTokens: 120,
          reasoning: "minimal",
          signal: controller.signal,
        },
      );
      const out = res.content
        .filter((c): c is TextContent => c.type === "text")
        .map((c) => c.text)
        .join(" ")
        .replace(/^["'`]+|["'`]+$/g, "")
        .replace(/\s+/g, " ")
        .trim();
      if (out && res.stopReason !== "error" && /[a-zA-Z]{3,}/.test(out)) {
        return out.slice(0, 260);
      }
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // Non-fatal: fall back cleanly to raw descriptor
  }
  return undefined;
}

/**
 * Parse Cloudflare Workers AI JSON responses (`{ success: true, result: { image: "<base64>" } }`).
 */
export function parseCloudflareImagePayload(payload: unknown): ParsedImageGenOutput {
  if (!payload || typeof payload !== "object") {
    return { errorMessage: "Empty or non-object response from Cloudflare Workers AI." };
  }
  const obj = payload as Record<string, unknown>;
  if (obj.success === false || (Array.isArray(obj.errors) && obj.errors.length > 0)) {
    const errs = Array.isArray(obj.errors)
      ? obj.errors
          .map((e) => {
            if (e && typeof e === "object") {
              const rec = e as Record<string, unknown>;
              const code = rec.code !== undefined ? `[${rec.code}] ` : "";
              return `${code}${String(rec.message || JSON.stringify(e))}`;
            }
            return String(e);
          })
          .join("; ")
      : "Unknown Cloudflare Workers AI error";
    return { errorMessage: errs };
  }
  if (obj.result && typeof obj.result === "object") {
    const res = obj.result as Record<string, unknown>;
    if (typeof res.image === "string" && res.image.trim()) {
      const cleaned = res.image.trim().replace(/^data:image\/[a-z0-9+.-]+;base64,/i, "");
      const mimeMatch = res.image.match(/^data:(image\/[a-z0-9+.-]+);base64,/i);
      return {
        b64Json: cleaned,
        mimeType: mimeMatch?.[1]?.toLowerCase() || "image/jpeg",
      };
    }
  }
  return { errorMessage: "Cloudflare Workers AI JSON response did not contain result.image." };
}

/**
 * Parse OpenAI `/v1/images/generations` payloads as well as chat-completion image relays.
 */
export function parseImageGenerationResponse(payload: unknown): ParsedImageGenOutput {
  if (!payload || typeof payload !== "object") {
    return { errorMessage: "Empty or non-object response from image LLM." };
  }
  const obj = payload as Record<string, unknown>;

  if (obj.error && typeof obj.error === "object") {
    const errObj = obj.error as Record<string, unknown>;
    const msg = typeof errObj.message === "string" ? errObj.message : JSON.stringify(obj.error);
    return { errorMessage: msg };
  }

  // Standard OpenAI /v1/images/generations: { data: [{ b64_json?, url?, revised_prompt? }] }
  if (Array.isArray(obj.data) && obj.data.length > 0 && obj.data[0] && typeof obj.data[0] === "object") {
    const first = obj.data[0] as Record<string, unknown>;
    const revisedPrompt = typeof first.revised_prompt === "string" ? first.revised_prompt : undefined;
    if (typeof first.b64_json === "string" && first.b64_json.trim()) {
      const cleaned = first.b64_json.trim().replace(/^data:image\/[a-z0-9+.-]+;base64,/i, "");
      const mimeMatch = first.b64_json.match(/^data:(image\/[a-z0-9+.-]+);base64,/i);
      return {
        b64Json: cleaned,
        mimeType: mimeMatch?.[1]?.toLowerCase() || "image/png",
        revisedPrompt,
      };
    }
    if (typeof first.url === "string" && first.url.trim()) {
      return {
        imageUrl: first.url.trim(),
        revisedPrompt,
      };
    }
  }

  // Fallback for chat-completions image relays: choices[0].message.content / images
  if (Array.isArray(obj.choices) && obj.choices[0] && typeof obj.choices[0] === "object") {
    const choice = obj.choices[0] as Record<string, unknown>;
    const msg = (choice.message && typeof choice.message === "object"
      ? choice.message
      : {}) as Record<string, unknown>;

    if (Array.isArray(msg.images) && msg.images[0] && typeof msg.images[0] === "object") {
      const imgEntry = msg.images[0] as Record<string, unknown>;
      const nestedUrl =
        imgEntry.image_url && typeof imgEntry.image_url === "object"
          ? (imgEntry.image_url as Record<string, unknown>).url
          : imgEntry.url;
      if (typeof nestedUrl === "string") {
        const parsedData = extractImageFromMarkdownOrDataUri(nestedUrl);
        if (parsedData) return parsedData;
      }
    }

    if (typeof msg.content === "string" && msg.content.trim()) {
      const parsedData = extractImageFromMarkdownOrDataUri(msg.content);
      if (parsedData) return parsedData;
    }
  }

  return { errorMessage: "Image LLM response contained neither b64_json nor image URL." };
}

function extractImageFromMarkdownOrDataUri(text: string): ParsedImageGenOutput | null {
  const dataMatch = text.match(/data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=_-]+)/i);
  if (dataMatch) {
    return {
      mimeType: dataMatch[1].toLowerCase() === "image/jpg" ? "image/jpeg" : dataMatch[1].toLowerCase(),
      b64Json: dataMatch[2],
    };
  }
  const mdUrlMatch = text.match(/!\[[^\]]*\]\((https?:\/\/[^\s)]+)\)/i);
  if (mdUrlMatch) {
    return { imageUrl: mdUrlMatch[1] };
  }
  const bareUrlMatch = text.match(/^(https?:\/\/\S+)$/i);
  if (bareUrlMatch) {
    return { imageUrl: bareUrlMatch[1] };
  }
  return null;
}

function detectMimeAndExtension(buffer: Buffer, hintedMime?: string): { mime: string; ext: "png" | "jpg" | "webp" } {
  if (buffer.length >= 8 && buffer.subarray(0, 4).toString("hex") === "89504e47") {
    return { mime: "image/png", ext: "png" };
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { mime: "image/jpeg", ext: "jpg" };
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { mime: "image/webp", ext: "webp" };
  }
  if (hintedMime?.includes("jpeg") || hintedMime?.includes("jpg")) return { mime: "image/jpeg", ext: "jpg" };
  if (hintedMime?.includes("webp")) return { mime: "image/webp", ext: "webp" };
  return { mime: "image/png", ext: "png" };
}

function parseSizeDimensions(sizeStr: string): { width: number; height: number } {
  const m = sizeStr.match(/^(\d{3,4})x(\d{3,4})$/i);
  if (m) {
    return {
      width: Math.min(2048, Math.max(256, Number(m[1]))),
      height: Math.min(2048, Math.max(256, Number(m[2]))),
    };
  }
  return { width: 1024, height: 1024 };
}

async function fetchGeneratedImageBytes(imageUrl: string, timeoutMs: number): Promise<{ buffer: Buffer; mime?: string }> {
  const ssrf = validateWebhookUrl(imageUrl);
  if (!ssrf.valid) {
    throw new Error(`Blocked generated image URL: ${ssrf.error}`);
  }
  const res = await fetch(imageUrl, {
    headers: { "user-agent": "Nuwa3DStudio/0.2" },
    signal: AbortSignal.timeout(Math.min(30_000, timeoutMs)),
  });
  if (!res.ok) {
    throw new Error(`Failed downloading generated image (${res.status})`);
  }
  const arr = await res.arrayBuffer();
  if (arr.byteLength > 10 * 1024 * 1024) {
    throw new Error(`Generated image too large (${arr.byteLength} bytes)`);
  }
  return {
    buffer: Buffer.from(arr),
    mime: res.headers.get("content-type")?.toLowerCase(),
  };
}

async function callCloudflareWorkersAiImage(
  prompt: string,
  config: SaasConfig,
): Promise<{
  ok: boolean;
  buffer?: Buffer;
  mimeType?: string;
  status?: number;
  error?: string;
  setupHint?: string;
}> {
  const img = config.imageLlm;
  const accountId = img.cloudflareAccountId;
  const token = img.cloudflareApiToken;
  const model = img.cloudflareModel || "@cf/black-forest-labs/flux-1-schnell";
  const cfBase = (img.cloudflareBaseUrl || "https://api.cloudflare.com/client/v4").replace(/\/+$/, "");

  if (!accountId || !token) {
    return {
      ok: false,
      setupHint:
        "已启用 Cloudflare Workers AI 生图，但尚未配置 CLOUDFLARE_ACCOUNT_ID 或 CLOUDFLARE_API_TOKEN。请在服务端 .env 填写后重启服务；目前也可直接粘贴图片直链 URL 使用。",
    };
  }

  const endpointUrl = `${cfBase}/accounts/${encodeURIComponent(accountId)}/ai/run/${model}`;
  const isFlux2 = /flux-2/i.test(model);
  const isFlux1Schnell = /flux-1-schnell/i.test(model);
  const steps = isFlux1Schnell
    ? Math.min(8, Math.max(1, img.cloudflareSteps || 4))
    : Math.min(50, Math.max(1, img.cloudflareSteps || 20));
  const { width, height } = parseSizeDimensions(img.size || "1024x1024");

  let fetchInit: RequestInit;
  if (isFlux2) {
    const form = new FormData();
    form.set("prompt", prompt);
    form.set("steps", String(steps));
    form.set("width", String(width));
    form.set("height", String(height));
    fetchInit = {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: form,
      signal: AbortSignal.timeout(img.timeoutMs),
    };
  } else {
    const bodyPayload: Record<string, unknown> = { prompt, steps };
    if (!isFlux1Schnell) {
      bodyPayload.width = width;
      bodyPayload.height = height;
    }
    fetchInit = {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(bodyPayload),
      signal: AbortSignal.timeout(img.timeoutMs),
    };
  }

  const res = await fetch(endpointUrl, fetchInit);
  const contentType = (res.headers.get("content-type") || "").toLowerCase();

  // SDXL / DreamShaper models return raw binary image bytes directly
  if (res.ok && contentType.startsWith("image/")) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 64) {
      return { ok: false, status: res.status, error: `Cloudflare returned empty image (${buf.length} bytes)` };
    }
    return { ok: true, buffer: buf, mimeType: contentType };
  }

  const rawText = await res.text();
  let payload: unknown = null;
  try {
    payload = JSON.parse(rawText);
  } catch {
    // Non-JSON error body
  }

  const parsed = parseCloudflareImagePayload(payload);
  if (res.ok && parsed.b64Json) {
    const buf = Buffer.from(parsed.b64Json, "base64");
    if (buf.length < 64) {
      return { ok: false, status: res.status, error: `Cloudflare decoded image too small (${buf.length} bytes)` };
    }
    return { ok: true, buffer: buf, mimeType: parsed.mimeType };
  }

  const errDetail = parsed.errorMessage || rawText.slice(0, 240) || `HTTP ${res.status}`;
  let setupHint = `Cloudflare Workers AI (${model}) 生图失败（HTTP ${res.status}）：${errDetail}`;
  if (res.status === 401 || res.status === 403) {
    setupHint = `Cloudflare API Token 权限不足或无效（HTTP ${res.status}：${errDetail}）。请确认 Token 具备 Account -> Workers AI -> Read/Edit 权限且 CLOUDFLARE_ACCOUNT_ID 正确。`;
  } else if (res.status === 429) {
    setupHint = `Cloudflare Workers AI 免费每日 10,000 Neurons 额度已用尽或触发限流（HTTP 429：${errDetail}）。明日 UTC 00:00 重置，或可直接粘贴参考图 URL。`;
  }
  return { ok: false, status: res.status, error: errDetail, setupHint };
}

async function callOpenAiCompatImage(
  prompt: string,
  config: SaasConfig,
): Promise<{
  ok: boolean;
  buffer?: Buffer;
  mimeType?: string;
  model: string;
  error?: string;
  setupHint?: string;
}> {
  const model = config.imageLlm.model || "gpt-image-2.6";
  const apiKey = config.imageLlm.apiKey;
  const baseUrl = config.imageLlm.baseUrl || (apiKey ? "https://api.openai.com/v1" : undefined);

  if (!apiKey || !baseUrl) {
    return {
      ok: false,
      model,
      setupHint:
        "尚未配置图像 LLM 密钥。请在服务端 .env 配置 CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN（推荐，每日免费 10,000 Neurons）或 IMAGE_LLM_BASE_URL + IMAGE_LLM_API_KEY；也可直接粘贴图片直链 URL。",
    };
  }

  const endpointUrl = `${baseUrl.replace(/\/+$/, "")}/images/generations`;
  const res = await fetch(endpointUrl, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model,
      prompt,
      n: 1,
      size: config.imageLlm.size || "1024x1024",
    }),
    signal: AbortSignal.timeout(config.imageLlm.timeoutMs),
  });

  const rawText = await res.text();
  let payload: unknown = null;
  try {
    payload = JSON.parse(rawText);
  } catch {
    // Non-JSON upstream body
  }

  let parsed = parseImageGenerationResponse(payload);

  // Optional fallback to /chat/completions ONLY when gateway indicates /images/generations route is unsupported (404/405)
  if (!res.ok && (res.status === 404 || res.status === 405)) {
    const chatRes = await fetch(`${baseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: prompt }],
      }),
      signal: AbortSignal.timeout(config.imageLlm.timeoutMs),
    });
    if (chatRes.ok) {
      const chatJson = (await chatRes.json()) as unknown;
      parsed = parseImageGenerationResponse(chatJson);
    }
  }

  if (!parsed.b64Json && !parsed.imageUrl) {
    const errDetail = parsed.errorMessage || rawText.slice(0, 240) || `HTTP ${res.status}`;
    const isAuthPoolMissing = /auth_not_found|no auth available/i.test(errDetail);
    const setupHint = isAuthPoolMissing
      ? `当前网关 ${baseUrl} 对 ${model} 暂无可用上游授权（${errDetail}）。可在服务端 .env 配置 CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN 使用 Workers AI 免费额度，或更换 IMAGE_LLM_BASE_URL。`
      : `图像模型 ${model} 生成四视图失败（HTTP ${res.status}）：${errDetail}`;
    return { ok: false, model, error: errDetail, setupHint };
  }

  let imageBuffer: Buffer;
  let hintedMime = parsed.mimeType;
  if (parsed.b64Json) {
    imageBuffer = Buffer.from(parsed.b64Json, "base64");
  } else {
    const downloaded = await fetchGeneratedImageBytes(parsed.imageUrl!, config.imageLlm.timeoutMs);
    imageBuffer = downloaded.buffer;
    hintedMime = downloaded.mime;
  }

  if (imageBuffer.length < 64) {
    return { ok: false, model, error: `Generated image payload too small (${imageBuffer.length} bytes)` };
  }

  return { ok: true, buffer: imageBuffer, mimeType: hintedMime, model };
}

function persistGeneratedTurnaround(options: {
  dataDir: string;
  imageBuffer: Buffer;
  hintedMime?: string;
  subjectEn: string;
  model: string;
  providerLabel: string;
}): CcReferenceAsset {
  const { ext } = detectMimeAndExtension(options.imageBuffer, options.hintedMime);
  const idToken = `${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
  const filename = `ref_${idToken}.${ext}`;
  const sheetsDir = getReferenceSheetsDir(options.dataDir);
  fs.mkdirSync(sheetsDir, { recursive: true });
  const filePath = path.join(sheetsDir, filename);
  fs.writeFileSync(filePath, options.imageBuffer);

  const localApiUrl = `/api/v1/references/images/${filename}`;
  const displaySubject = options.subjectEn.slice(0, 48);
  const shortModel = options.model.split("/").pop() || options.model;
  return {
    id: `imgllm:${idToken}`,
    provider: "image-llm",
    title: `${displaySubject} 四视图 (${shortModel})`,
    author: shortModel,
    license: "VISUAL-REF",
    licenseLabel: `AI Turnaround (${shortModel})`,
    attribution: `AI 4-View Turnaround generated via ${options.providerLabel} (${options.model}) — "${options.subjectEn}"`,
    sourceUrl: localApiUrl,
    thumbnailUrl: localApiUrl,
    imageUrl: localApiUrl,
    tags: ["4-view", "turnaround", shortModel, options.providerLabel, "ai-generated"],
    supportsKitbash: false,
  };
}

/**
 * Call the configured Image LLM provider (Cloudflare Workers AI or OpenAI-compatible gateway)
 * to generate a 4-view orthographic turnaround sheet, persist it under `<dataDir>/reference-sheets/`,
 * and wrap it as a VISUAL-REF asset.
 */
export async function generateTurnaroundReference(
  rawQuery: string,
  config: SaasConfig,
  options?: { archetype?: string },
): Promise<GenerateTurnaroundResult> {
  const t0 = Date.now();
  const trimmed = rawQuery.trim();
  const ep = resolveImageLlmEndpoint(config);
  const translatedSubjectEn = ep.configured
    ? await translateVisualSubjectToEnglish(trimmed, config)
    : undefined;
  const { subjectEn, prompt } = buildTurnaroundImagePrompt(trimmed, {
    archetype: options?.archetype,
    translatedSubjectEn,
  });

  if (!ep.configured) {
    const setupHint =
      ep.provider === "cloudflare-ai"
        ? "已选择 Cloudflare Workers AI 生图，但尚未配置 CLOUDFLARE_ACCOUNT_ID 或 CLOUDFLARE_API_TOKEN。请在服务端 .env 填写后重启服务；也可直接粘贴图片直链 URL。"
        : "尚未配置图像模型密钥。请在服务端 .env 配置 CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN（推荐，每日免费 10,000 Neurons）或 IMAGE_LLM_BASE_URL + IMAGE_LLM_API_KEY；也可直接粘贴图片直链 URL。";
    return {
      queryEn: subjectEn,
      promptUsed: prompt,
      model: ep.model,
      provider: ep.provider,
      imageLlmConfigured: false,
      backendUsed: "none",
      setupHint,
      elapsedMs: Date.now() - t0,
      assets: [],
    };
  }

  try {
    if (ep.provider === "cloudflare-ai") {
      const cfRes = await callCloudflareWorkersAiImage(prompt, config);
      if (cfRes.ok && cfRes.buffer) {
        const asset = persistGeneratedTurnaround({
          dataDir: config.dataDir,
          imageBuffer: cfRes.buffer,
          hintedMime: cfRes.mimeType,
          subjectEn,
          model: ep.model,
          providerLabel: "cloudflare-ai",
        });
        return {
          queryEn: subjectEn,
          promptUsed: prompt,
          model: ep.model,
          provider: "cloudflare-ai",
          imageLlmConfigured: true,
          backendUsed: "cloudflare-ai",
          elapsedMs: Date.now() - t0,
          assets: [asset],
        };
      }

      // In `auto` mode, if Cloudflare failed (e.g., daily free quota exhausted) and OpenAI-compat is configured, try fallback
      if (ep.openaiFallbackConfigured) {
        const oaFallback = await callOpenAiCompatImage(prompt, config);
        if (oaFallback.ok && oaFallback.buffer) {
          const asset = persistGeneratedTurnaround({
            dataDir: config.dataDir,
            imageBuffer: oaFallback.buffer,
            hintedMime: oaFallback.mimeType,
            subjectEn,
            model: oaFallback.model,
            providerLabel: "openai-compat",
          });
          return {
            queryEn: subjectEn,
            promptUsed: prompt,
            model: oaFallback.model,
            provider: "openai-compat",
            imageLlmConfigured: true,
            backendUsed: "image-llm",
            elapsedMs: Date.now() - t0,
            assets: [asset],
          };
        }
      }

      return {
        queryEn: subjectEn,
        promptUsed: prompt,
        model: ep.model,
        provider: "cloudflare-ai",
        imageLlmConfigured: true,
        backendUsed: "none",
        setupHint: cfRes.setupHint,
        error: cfRes.error,
        elapsedMs: Date.now() - t0,
        assets: [],
      };
    }

    // OpenAI-compatible image endpoint
    const oaRes = await callOpenAiCompatImage(prompt, config);
    if (oaRes.ok && oaRes.buffer) {
      const asset = persistGeneratedTurnaround({
        dataDir: config.dataDir,
        imageBuffer: oaRes.buffer,
        hintedMime: oaRes.mimeType,
        subjectEn,
        model: oaRes.model,
        providerLabel: "openai-compat",
      });
      return {
        queryEn: subjectEn,
        promptUsed: prompt,
        model: oaRes.model,
        provider: "openai-compat",
        imageLlmConfigured: true,
        backendUsed: "image-llm",
        elapsedMs: Date.now() - t0,
        assets: [asset],
      };
    }

    return {
      queryEn: subjectEn,
      promptUsed: prompt,
      model: oaRes.model,
      provider: "openai-compat",
      imageLlmConfigured: true,
      backendUsed: "none",
      setupHint: oaRes.setupHint,
      error: oaRes.error,
      elapsedMs: Date.now() - t0,
      assets: [],
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    return {
      queryEn: subjectEn,
      promptUsed: prompt,
      model: ep.model,
      provider: ep.provider,
      imageLlmConfigured: true,
      backendUsed: "none",
      setupHint: `调用图像模型 ${ep.model} 生成四视图异常：${errMsg}`,
      error: errMsg,
      elapsedMs: Date.now() - t0,
      assets: [],
    };
  }
}
