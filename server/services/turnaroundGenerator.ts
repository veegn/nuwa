import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { SaasConfig } from "../config.js";
import { validateWebhookUrl } from "../auth.js";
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

export interface GenerateTurnaroundResult {
  queryEn: string;
  promptUsed: string;
  model: string;
  imageLlmConfigured: boolean;
  backendUsed: "image-llm" | "none";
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
 * Resolve the effective OpenAI-compatible base URL & key for the Image LLM.
 */
export function resolveImageLlmEndpoint(config: SaasConfig): {
  model: string;
  baseUrl: string | undefined;
  apiKey: string | undefined;
  configured: boolean;
} {
  const model = config.imageLlm.model || "gpt-image-2.6";
  const apiKey = config.imageLlm.apiKey;
  const baseUrl = config.imageLlm.baseUrl || (apiKey ? "https://api.openai.com/v1" : undefined);
  return {
    model,
    baseUrl,
    apiKey,
    configured: Boolean(model && apiKey && baseUrl),
  };
}

export function isImageLlmConfigured(config: SaasConfig): boolean {
  return resolveImageLlmEndpoint(config).configured;
}

/**
 * Build a crisp orthographic 4-view turnaround prompt tuned for 3D Sculta modeling.
 */
export function buildTurnaroundImagePrompt(
  rawPrompt: string,
  options?: { archetype?: string },
): { subjectEn: string; prompt: string } {
  const subjectEn = extractSearchQueryEn(rawPrompt);
  const cleanedRaw = rawPrompt
    .trim()
    .replace(/^(请|帮我)?(生成|画一下|绘制|创建|制作|生成一个|来一个)?/i, "")
    .replace(/(的四视图参考图|的四视图|的三视图|四视图|三视图|参考图)$/i, "")
    .trim();
  const subjectDescriptor =
    cleanedRaw && cleanedRaw.toLowerCase() !== subjectEn.toLowerCase() && /[^\x00-\x7f]/.test(cleanedRaw)
      ? `${subjectEn} (${cleanedRaw})`
      : cleanedRaw.length > subjectEn.length && /[a-z]/i.test(cleanedRaw)
        ? cleanedRaw
        : subjectEn;
  const inferredArchetype =
    options?.archetype || (isPropKeywordQuery(subjectEn) ? "object" : undefined);
  const archetypeHint =
    inferredArchetype === "quadruped"
      ? "neutral standing quadruped pose on level ground, distinct snout, ears, torso, four legs, and tail"
      : inferredArchetype === "bird" || inferredArchetype === "winged" || inferredArchetype === "avian"
        ? "neutral standing silhouette with neatly folded or symmetrical wings, visible beak, crest, claws, and tail"
        : inferredArchetype === "mecha"
          ? "neutral symmetrical standing A-pose hard-surface mecha robot with crisp beveled armor panels, glowing visor, thruster backpack, and flat grounded boots"
          : inferredArchetype === "object" || inferredArchetype === "prop"
            ? "upright centered product orthographic silhouette on flat base, crisp beveled hard-surface details"
            : "neutral symmetrical standing A-pose/T-pose (if character) or clear neutral stance, level feet on ground plane";

  const prompt = [
    `Clean 4-view orthographic 3D modeling turnaround reference sheet of ${subjectDescriptor}.`,
    "Show exactly four clearly separated orthographic views in one crisp 2x2 grid or horizontal row with matching scale and ground alignment:",
    "1) Front view, 2) Left side profile view, 3) Back view, 4) Three-quarter / top structural view.",
    `Pose & anatomy: ${archetypeHint}.`,
    "Style: stylized matte vinyl designer toy / sculpted 3D maquette concept art with clean geometric silhouette boundaries, smooth simplified forms, subtle panel/joint readability, solid neutral light warm-gray background (#ece8df), even soft studio lighting, zero text watermarks, zero cropping.",
  ].join(" ");

  return { subjectEn, prompt };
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

/**
 * Call the configured Image LLM (`gpt-image-2.6` by default) to generate a 4-view orthographic
 * turnaround sheet, persist it under `<dataDir>/reference-sheets/`, and wrap it as a VISUAL-REF asset.
 */
export async function generateTurnaroundReference(
  rawQuery: string,
  config: SaasConfig,
  options?: { archetype?: string },
): Promise<GenerateTurnaroundResult> {
  const t0 = Date.now();
  const trimmed = rawQuery.trim();
  const { subjectEn, prompt } = buildTurnaroundImagePrompt(trimmed, options);
  const ep = resolveImageLlmEndpoint(config);

  if (!ep.configured || !ep.baseUrl || !ep.apiKey) {
    return {
      queryEn: subjectEn,
      promptUsed: prompt,
      model: ep.model,
      imageLlmConfigured: false,
      backendUsed: "none",
      setupHint:
        "尚未配置图像 LLM 密钥。请在服务端 .env 配置 LLM_BASE_URL + LLM_API_KEY（或单独设置 IMAGE_LLM_BASE_URL / IMAGE_LLM_API_KEY），默认使用 gpt-image-2.6 生成四视图；也可直接粘贴图片直链 URL。",
      elapsedMs: Date.now() - t0,
      assets: [],
    };
  }

  try {
    const endpointUrl = `${ep.baseUrl.replace(/\/+$/, "")}/images/generations`;
    const res = await fetch(endpointUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ep.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: ep.model,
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
      // Non-JSON upstream body handled below
    }

    let parsed = parseImageGenerationResponse(payload);

    // Optional fallback to /chat/completions ONLY when gateway indicates /images/generations route is unsupported (404/405)
    if (!res.ok && (res.status === 404 || res.status === 405)) {
      const chatRes = await fetch(`${ep.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ep.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: ep.model,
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
        ? `当前网关 ${ep.baseUrl} 对 ${ep.model} 暂无可用上游授权（${errDetail}）。请在网关补充对应授权池，或在服务端 .env 单独配置 IMAGE_LLM_BASE_URL / IMAGE_LLM_API_KEY；目前也可继续直接粘贴图片 URL 使用。`
        : `图像模型 ${ep.model} 生成四视图失败（HTTP ${res.status}）：${errDetail}`;
      return {
        queryEn: subjectEn,
        promptUsed: prompt,
        model: ep.model,
        imageLlmConfigured: true,
        backendUsed: "none",
        setupHint,
        error: errDetail,
        elapsedMs: Date.now() - t0,
        assets: [],
      };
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
      throw new Error(`Generated image payload too small (${imageBuffer.length} bytes)`);
    }

    const { ext } = detectMimeAndExtension(imageBuffer, hintedMime);
    const idToken = `${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
    const filename = `ref_${idToken}.${ext}`;
    const sheetsDir = getReferenceSheetsDir(config.dataDir);
    fs.mkdirSync(sheetsDir, { recursive: true });
    const filePath = path.join(sheetsDir, filename);
    fs.writeFileSync(filePath, imageBuffer);

    const localApiUrl = `/api/v1/references/images/${filename}`;
    const displaySubject = subjectEn.slice(0, 48);
    const asset: CcReferenceAsset = {
      id: `imgllm:${idToken}`,
      provider: "image-llm",
      title: `${displaySubject} 四视图 (${ep.model})`,
      author: ep.model,
      license: "VISUAL-REF",
      licenseLabel: `AI Turnaround (${ep.model})`,
      attribution: `AI 4-View Turnaround generated by ${ep.model} — "${subjectEn}"`,
      sourceUrl: localApiUrl,
      thumbnailUrl: localApiUrl,
      imageUrl: localApiUrl,
      tags: ["4-view", "turnaround", ep.model, "ai-generated"],
      supportsKitbash: false,
    };

    return {
      queryEn: subjectEn,
      promptUsed: prompt,
      model: ep.model,
      imageLlmConfigured: true,
      backendUsed: "image-llm",
      elapsedMs: Date.now() - t0,
      assets: [asset],
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    return {
      queryEn: subjectEn,
      promptUsed: prompt,
      model: ep.model,
      imageLlmConfigured: true,
      backendUsed: "none",
      setupHint: `调用图像模型 ${ep.model} 生成四视图异常：${errMsg}`,
      error: errMsg,
      elapsedMs: Date.now() - t0,
      assets: [],
    };
  }
}
