import fs from "node:fs";
import path from "node:path";
import { validateWebhookUrl } from "../auth.js";

export type ReferenceProvider =
  | "google-images"
  | "sketchfab"
  | "polyhaven"
  | "polypizza"
  | "custom-url";
export type AllowedCcLicense = "CC0" | "CC-BY" | "VISUAL-REF";
export type RemixMode = "rebuild" | "kitbash";

export interface CcReferenceAsset {
  id: string;
  provider: ReferenceProvider;
  title: string;
  author: string;
  license: AllowedCcLicense;
  licenseLabel: string;
  attribution: string;
  sourceUrl: string;
  thumbnailUrl: string;
  imageUrl?: string;
  width?: number;
  height?: number;
  downloadGlbUrl?: string;
  faceCount?: number;
  tags: string[];
  supportsKitbash: boolean;
}

export interface SearchReferenceOptions {
  provider?: "all" | "google-images" | "sketchfab" | "polyhaven" | "polypizza";
  limit?: number;
  googleCseApiKey?: string;
  googleCseCx?: string;
  serperApiKey?: string;
  serpapiApiKey?: string;
  polyPizzaApiKey?: string;
  sketchfabApiToken?: string;
}

export interface SearchReferenceResult {
  queryEn: string;
  searchQuery?: string;
  googleConfigured: boolean;
  backendUsed?: "google-cse" | "serper" | "serpapi" | "direct-url" | "3d-catalog" | "none";
  setupHint?: string;
  results: CcReferenceAsset[];
}

/**
 * Common Chinese -> English 3D keyword mapping so Chinese prompts hit rich CC0/CC-BY results.
 */
const ZH_TO_EN_KEYWORDS: Array<[RegExp, string]> = [
  [/小狐狸|狐狸|赤狐/, "fox"],
  [/小兔子|兔子|垂耳兔|玉兔/, "rabbit bunny"],
  [/小猫|猫咪|猫/, "cat"],
  [/小狗|狗狗|柯基|柴犬|狗/, "dog"],
  [/凤凰|朱雀/, "phoenix bird"],
  [/猫头鹰/, "owl"],
  [/老鹰|雄鹰|鹰/, "eagle"],
  [/飞龙|巨龙|东方龙|龙/, "dragon"],
  [/海豚/, "dolphin"],
  [/鲸鱼|鲸/, "whale"],
  [/鲨鱼/, "shark"],
  [/锦鲤|金鱼|小鱼|鱼/, "fish"],
  [/熊猫/, "panda"],
  [/小熊|北极熊|棕熊|熊/, "bear"],
  [/梅花鹿|麋鹿|小鹿|鹿/, "deer"],
  [/老虎|虎/, "tiger"],
  [/狮子|狮/, "lion"],
  [/骏马|小马|独角兽|马/, "horse"],
  [/大象|小象/, "elephant"],
  [/恐龙|霸王龙/, "dinosaur"],
  [/椅子|扶手椅|座椅/, "chair"],
  [/桌子|茶几/, "table"],
  [/花瓶|陶罐/, "vase"],
  [/宝箱|木箱/, "chest"],
  [/宝剑|长剑|剑/, "sword"],
  [/机器人|机甲/, "robot"],
  [/汽车|跑车|小车/, "car"],
  [/树木|松树|大树|树/, "tree"],
  [/灯笼|台灯|路灯/, "lamp lantern"],
  [/房子|小屋|亭子/, "house"],
  [/皇冠|王冠/, "crown"],
  [/帽子|贝雷帽/, "hat"],
];

const PROP_OBJECT_KEYWORDS = new Set([
  "chair",
  "table",
  "vase",
  "chest",
  "sword",
  "car",
  "tree",
  "lamp",
  "lantern",
  "house",
  "crown",
  "hat",
]);

export function extractSearchQueryEn(rawQuery: string): string {
  const trimmed = rawQuery.trim();
  const matchedEn: string[] = [];
  for (const [re, en] of ZH_TO_EN_KEYWORDS) {
    if (re.test(trimmed)) matchedEn.push(en);
  }
  const asciiWords = trimmed
    .replace(/[^a-zA-Z0-9\s-]/g, " ")
    .trim()
    .split(/\s+/)
    .filter((w) => w.length >= 2);

  const combined = [...new Set([...matchedEn, ...asciiWords])].join(" ").trim();
  return combined || trimmed.slice(0, 48);
}

/**
 * Build a Google Images query specifically targeting 4-view / turnaround orthographic reference sheets
 * so multimodal 3D reconstruction gets Front, Side, Back, and Top proportions in one sheet.
 */
export function buildGoogleTurnaroundQuery(rawQuery: string): { subjectEn: string; searchQuery: string } {
  const subjectEn = extractSearchQueryEn(rawQuery);
  const alreadyHasViewTerms = /(turnaround|orthographic|model sheet|4 view|three view|front.*side|reference sheet)/i.test(
    subjectEn,
  );
  if (alreadyHasViewTerms) {
    return { subjectEn, searchQuery: subjectEn };
  }
  const tokens = subjectEn.toLowerCase().split(/\s+/);
  const isProp = tokens.some((t) => PROP_OBJECT_KEYWORDS.has(t));
  const suffix = isProp
    ? "orthographic 4 view reference sheet front side top"
    : "3d character turnaround sheet front side back view";
  return {
    subjectEn,
    searchQuery: `${subjectEn} ${suffix}`.trim(),
  };
}

/**
 * Strict CC Commercial-Remix License Filter:
 * - Allows ONLY CC0 (Public Domain) and CC-BY (Attribution).
 * - Blocks NC (NonCommercial), ND (NoDerivs), SA (ShareAlike), Editorial, Standard.
 */
export function classifyAllowedCcLicense(rawLabel: string | undefined): "CC0" | "CC-BY" | null {
  if (!rawLabel) return null;
  const s = rawLabel.toLowerCase();
  if (/(noncommercial|non-commercial|\bnc\b|noderiv|no-deriv|\bnd\b|sharealike|share-alike|\bsa\b|standard|editorial)/i.test(s)) {
    return null;
  }
  if (/(cc0|public domain|cc-0)/i.test(s)) return "CC0";
  if (/(cc attribution|cc-by|cc by|\bby\b)/i.test(s)) return "CC-BY";
  return null;
}

/**
 * License resolver separating 3D mesh redistribution (`kitbashRequested: true` -> strict CC0/CC-BY only)
 * from 2D visual reference rebuild (`kitbashRequested: false` -> also allows Google Image visual refs).
 */
export function classifyReferenceLicense(
  rawLabel: string | undefined,
  options: { kitbashRequested?: boolean } = {},
): AllowedCcLicense | null {
  const strict = classifyAllowedCcLicense(rawLabel);
  if (strict) return strict;
  if (!options.kitbashRequested && rawLabel && /(visual[-_\s]?ref|google[-_\s]?images|turnaround|reference image)/i.test(rawLabel)) {
    return "VISUAL-REF";
  }
  return null;
}

/**
 * Wrap a direct pasted image URL into a safe Visual-Rebuild reference asset.
 */
export function buildDirectImageReference(rawUrl: string, title?: string): CcReferenceAsset {
  const trimmed = rawUrl.trim();
  const check = validateWebhookUrl(trimmed);
  if (!check.valid) {
    throw new Error(`Invalid reference image URL: ${check.error}`);
  }
  let host = "custom-image";
  let fallbackTitle = "四视图参考图";
  try {
    const parsed = new URL(trimmed);
    host = parsed.hostname;
    const base = path.basename(parsed.pathname).replace(/\.[a-z0-9]+$/i, "").replace(/[-_]+/g, " ").trim();
    if (base) fallbackTitle = base.slice(0, 60);
  } catch {
    // Ignore parse error after validateWebhookUrl
  }
  const cleanTitle = (title || fallbackTitle).slice(0, 100);
  return {
    id: `image-url:${Buffer.from(trimmed).toString("base64url").slice(0, 20)}`,
    provider: "custom-url",
    title: cleanTitle,
    author: host,
    license: "VISUAL-REF",
    licenseLabel: "Visual Reference Image",
    attribution: `Visual 4-View Reference (${host}) — ${trimmed}`,
    sourceUrl: trimmed,
    thumbnailUrl: trimmed,
    imageUrl: trimmed,
    tags: ["4-view", "turnaround", "visual-ref"],
    supportsKitbash: false,
  };
}

// In-memory cache for Poly Haven 100% CC0 3D models catalog (TTL 15 min)
interface PolyHavenEntry {
  id: string;
  name: string;
  categories: string[];
  tags: string[];
  thumbnail_url?: string;
}
let polyHavenCache: { fetchedAt: number; items: PolyHavenEntry[] } | null = null;

async function fetchPolyHavenCatalog(): Promise<PolyHavenEntry[]> {
  const now = Date.now();
  if (polyHavenCache && now - polyHavenCache.fetchedAt < 15 * 60 * 1000) {
    return polyHavenCache.items;
  }
  const res = await fetch("https://api.polyhaven.com/assets?t=models", {
    headers: { "user-agent": "Nuwa3DStudio/0.2 (+https://github.com/veegn/nuwa)" },
    signal: AbortSignal.timeout(7000),
  });
  if (!res.ok) return [];
  const raw = (await res.json()) as Record<
    string,
    { name?: string; categories?: string[]; tags?: string[]; thumbnail_url?: string }
  >;
  const items: PolyHavenEntry[] = Object.entries(raw).map(([id, v]) => ({
    id,
    name: v.name || id,
    categories: Array.isArray(v.categories) ? v.categories : [],
    tags: Array.isArray(v.tags) ? v.tags : [],
    thumbnail_url: v.thumbnail_url,
  }));
  polyHavenCache = { fetchedAt: now, items };
  return items;
}

async function searchPolyHaven(queryEn: string, limit: number): Promise<CcReferenceAsset[]> {
  try {
    const items = await fetchPolyHavenCatalog();
    const tokens = queryEn
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length >= 2);
    if (tokens.length === 0) return [];

    const scored = items
      .map((item) => {
        const hay = `${item.id} ${item.name} ${item.categories.join(" ")} ${item.tags.join(" ")}`.toLowerCase();
        let score = 0;
        for (const tok of tokens) {
          if (item.name.toLowerCase().includes(tok)) score += 4;
          else if (item.tags.some((t) => t.toLowerCase() === tok)) score += 3;
          else if (hay.includes(tok)) score += 1;
        }
        return { item, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    return scored.map(({ item }) => ({
      id: `polyhaven:${item.id}`,
      provider: "polyhaven",
      title: item.name,
      author: "Poly Haven",
      license: "CC0",
      licenseLabel: "CC0 1.0 Public Domain",
      attribution: `"${item.name}" by Poly Haven (CC0 1.0) — https://polyhaven.com/a/${item.id}`,
      sourceUrl: `https://polyhaven.com/a/${item.id}`,
      thumbnailUrl:
        item.thumbnail_url ||
        `https://cdn.polyhaven.com/asset_img/thumbs/${item.id}.png?width=512&height=512`,
      tags: item.tags.slice(0, 6),
      supportsKitbash: true,
    }));
  } catch {
    return [];
  }
}

async function searchSketchfab(
  queryEn: string,
  limit: number,
  sketchfabApiToken?: string,
): Promise<CcReferenceAsset[]> {
  try {
    const params = new URLSearchParams({
      type: "models",
      downloadable: "true",
      count: String(Math.min(24, limit * 2)),
      q: queryEn,
    });
    params.append("licenses", "cc0");
    params.append("licenses", "by");

    const headers: Record<string, string> = {
      "user-agent": "Nuwa3DStudio/0.2",
    };
    if (sketchfabApiToken) {
      headers.authorization = `Token ${sketchfabApiToken}`;
    }

    const res = await fetch(`https://api.sketchfab.com/v3/search?${params.toString()}`, {
      headers,
      signal: AbortSignal.timeout(7000),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      results?: Array<{
        uid?: string;
        name?: string;
        viewerUrl?: string;
        faceCount?: number;
        license?: { label?: string; slug?: string };
        user?: { displayName?: string; username?: string };
        tags?: Array<{ name?: string }>;
        thumbnails?: { images?: Array<{ width?: number; height?: number; url?: string }> };
      }>;
    };

    const out: CcReferenceAsset[] = [];
    for (const r of data.results || []) {
      if (!r.uid || !r.name) continue;
      const lic = classifyAllowedCcLicense(r.license?.label || r.license?.slug);
      if (!lic) continue;

      const imgs = (r.thumbnails?.images || [])
        .filter((i) => typeof i.url === "string" && (i.width || 0) >= 400)
        .sort((a, b) => Math.abs((a.width || 0) - 800) - Math.abs((b.width || 0) - 800));
      const thumbUrl = imgs[0]?.url || r.thumbnails?.images?.[0]?.url || "";
      if (!thumbUrl) continue;

      const author = r.user?.displayName || r.user?.username || "Sketchfab Creator";
      const sourceUrl = r.viewerUrl || `https://sketchfab.com/3d-models/${r.uid}`;
      const licenseLabel = r.license?.label || (lic === "CC0" ? "CC0 Public Domain" : "CC Attribution");

      out.push({
        id: `sketchfab:${r.uid}`,
        provider: "sketchfab",
        title: r.name,
        author,
        license: lic,
        licenseLabel,
        attribution: `"${r.name}" by ${author} (${licenseLabel}) — ${sourceUrl}`,
        sourceUrl,
        thumbnailUrl: thumbUrl,
        faceCount: typeof r.faceCount === "number" ? r.faceCount : undefined,
        tags: (r.tags || [])
          .map((t) => t.name || "")
          .filter(Boolean)
          .slice(0, 6),
        supportsKitbash: Boolean(sketchfabApiToken),
      });

      if (out.length >= limit) break;
    }
    return out;
  } catch {
    return [];
  }
}

async function searchPolyPizza(
  queryEn: string,
  limit: number,
  apiKey?: string,
): Promise<CcReferenceAsset[]> {
  if (!apiKey) return [];
  try {
    const url = `https://api.poly.pizza/v1/search/${encodeURIComponent(queryEn)}?limit=${limit}&format=glb`;
    const res = await fetch(url, {
      headers: {
        "X-Auth-Token": apiKey,
        "user-agent": "Nuwa3DStudio/0.2",
      },
      signal: AbortSignal.timeout(7000),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      results?: Array<{
        ID?: string;
        Title?: string;
        Author?: string;
        Licence?: string;
        Thumbnail?: string;
        Download?: string;
        TriCount?: number;
        Tags?: string[];
      }>;
    };

    const out: CcReferenceAsset[] = [];
    for (const r of data.results || []) {
      if (!r.ID || !r.Title) continue;
      const lic = classifyAllowedCcLicense(r.Licence || "CC-BY");
      if (!lic) continue;
      const author = r.Author || "Poly Pizza Creator";
      const sourceUrl = `https://poly.pizza/m/${r.ID}`;
      out.push({
        id: `polypizza:${r.ID}`,
        provider: "polypizza",
        title: r.Title,
        author,
        license: lic,
        licenseLabel: r.Licence || lic,
        attribution: `"${r.Title}" by ${author} (${r.Licence || lic}) — ${sourceUrl}`,
        sourceUrl,
        thumbnailUrl: r.Thumbnail || "",
        downloadGlbUrl: r.Download,
        faceCount: r.TriCount,
        tags: Array.isArray(r.Tags) ? r.Tags.slice(0, 6) : [],
        supportsKitbash: Boolean(r.Download),
      });
      if (out.length >= limit) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function isGoogleImagesConfigured(options: SearchReferenceOptions): boolean {
  return Boolean(
    (options.googleCseApiKey && options.googleCseCx) ||
      options.serperApiKey ||
      options.serpapiApiKey,
  );
}

function scoreTurnaroundSheetCandidate(item: CcReferenceAsset): number {
  let score = 0;
  const t = item.title.toLowerCase();
  if (/(turnaround|orthographic|model sheet|4[- ]view|three[- ]view|三视图|四视图)/.test(t)) score += 6;
  if (/(front|side|back|character sheet|reference)/.test(t)) score += 3;
  if (item.width && item.height && item.width >= 500) {
    const ratio = item.width / Math.max(1, item.height);
    // Turnaround sheets are typically landscape or square (1.0 .. 2.4)
    if (ratio >= 0.95 && ratio <= 2.6) score += 3;
  }
  return score;
}

export function parseGoogleCseItems(data: {
  items?: Array<{
    title?: string;
    link?: string;
    displayLink?: string;
    image?: {
      contextLink?: string;
      thumbnailLink?: string;
      width?: number;
      height?: number;
    };
  }>;
}): CcReferenceAsset[] {
  const out: CcReferenceAsset[] = [];
  for (const item of data.items || []) {
    if (!item.link || !item.title) continue;
    const sourceUrl = item.image?.contextLink || item.link;
    const host = item.displayLink || "google-images";
    out.push({
      id: `google-img:${Buffer.from(item.link).toString("base64url").slice(0, 20)}`,
      provider: "google-images",
      title: item.title.slice(0, 100),
      author: host,
      license: "VISUAL-REF",
      licenseLabel: "Google Picture Turnaround Ref",
      attribution: `"${item.title.slice(0, 70)}" via Google Images (${host}) — ${sourceUrl}`,
      sourceUrl,
      thumbnailUrl: item.image?.thumbnailLink || item.link,
      imageUrl: item.link,
      width: item.image?.width,
      height: item.image?.height,
      tags: ["google-images", "4-view", "turnaround"],
      supportsKitbash: false,
    });
  }
  return out;
}

export function parseSerperImagesPayload(data: {
  images?: Array<{
    title?: string;
    imageUrl?: string;
    thumbnailUrl?: string;
    source?: string;
    link?: string;
    imageWidth?: number;
    imageHeight?: number;
  }>;
}): CcReferenceAsset[] {
  const out: CcReferenceAsset[] = [];
  for (const item of data.images || []) {
    if (!item.imageUrl || !item.title) continue;
    const sourceUrl = item.link || item.imageUrl;
    const host = item.source || "google-images";
    out.push({
      id: `google-img:${Buffer.from(item.imageUrl).toString("base64url").slice(0, 20)}`,
      provider: "google-images",
      title: item.title.slice(0, 100),
      author: host,
      license: "VISUAL-REF",
      licenseLabel: "Google Picture Turnaround Ref",
      attribution: `"${item.title.slice(0, 70)}" via Google Images (${host}) — ${sourceUrl}`,
      sourceUrl,
      thumbnailUrl: item.thumbnailUrl || item.imageUrl,
      imageUrl: item.imageUrl,
      width: item.imageWidth,
      height: item.imageHeight,
      tags: ["google-images", "4-view", "turnaround"],
      supportsKitbash: false,
    });
  }
  return out;
}

export function parseSerpApiImagesPayload(data: {
  images_results?: Array<{
    title?: string;
    original?: string;
    thumbnail?: string;
    source?: string;
    link?: string;
    original_width?: number;
    original_height?: number;
  }>;
}): CcReferenceAsset[] {
  const out: CcReferenceAsset[] = [];
  for (const item of data.images_results || []) {
    const imgUrl = item.original || item.thumbnail;
    if (!imgUrl || !item.title) continue;
    const sourceUrl = item.link || imgUrl;
    const host = item.source || "google-images";
    out.push({
      id: `google-img:${Buffer.from(imgUrl).toString("base64url").slice(0, 20)}`,
      provider: "google-images",
      title: item.title.slice(0, 100),
      author: host,
      license: "VISUAL-REF",
      licenseLabel: "Google Picture Turnaround Ref",
      attribution: `"${item.title.slice(0, 70)}" via Google Images (${host}) — ${sourceUrl}`,
      sourceUrl,
      thumbnailUrl: item.thumbnail || imgUrl,
      imageUrl: imgUrl,
      width: item.original_width,
      height: item.original_height,
      tags: ["google-images", "4-view", "turnaround"],
      supportsKitbash: false,
    });
  }
  return out;
}

async function searchGoogleTurnaroundImages(
  searchQuery: string,
  limit: number,
  options: SearchReferenceOptions,
): Promise<{
  backendUsed: "google-cse" | "serper" | "serpapi" | "none";
  results: CcReferenceAsset[];
}> {
  // 1. Official Google Custom Search JSON API (searchType=image)
  if (options.googleCseApiKey && options.googleCseCx) {
    try {
      const url = new URL("https://www.googleapis.com/customsearch/v1");
      url.searchParams.set("key", options.googleCseApiKey);
      url.searchParams.set("cx", options.googleCseCx);
      url.searchParams.set("q", searchQuery);
      url.searchParams.set("searchType", "image");
      url.searchParams.set("num", String(Math.min(10, Math.max(4, limit))));
      url.searchParams.set("imgSize", "large");
      url.searchParams.set("safe", "active");
      const res = await fetch(url.toString(), { signal: AbortSignal.timeout(8000) });
      if (res.ok) {
        const parsed = parseGoogleCseItems((await res.json()) as Parameters<typeof parseGoogleCseItems>[0]);
        parsed.sort((a, b) => scoreTurnaroundSheetCandidate(b) - scoreTurnaroundSheetCandidate(a));
        return { backendUsed: "google-cse", results: parsed.slice(0, limit) };
      }
    } catch {
      // Fall through to next provider if configured
    }
  }

  // 2. Serper.dev Google Images API
  if (options.serperApiKey) {
    try {
      const res = await fetch("https://google.serper.dev/images", {
        method: "POST",
        headers: {
          "X-API-KEY": options.serperApiKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ q: searchQuery, num: Math.min(20, Math.max(6, limit * 2)) }),
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) {
        const parsed = parseSerperImagesPayload((await res.json()) as Parameters<typeof parseSerperImagesPayload>[0]);
        parsed.sort((a, b) => scoreTurnaroundSheetCandidate(b) - scoreTurnaroundSheetCandidate(a));
        return { backendUsed: "serper", results: parsed.slice(0, limit) };
      }
    } catch {
      // Fall through
    }
  }

  // 3. SerpAPI Google Images
  if (options.serpapiApiKey) {
    try {
      const url = new URL("https://serpapi.com/search.json");
      url.searchParams.set("engine", "google_images");
      url.searchParams.set("q", searchQuery);
      url.searchParams.set("api_key", options.serpapiApiKey);
      const res = await fetch(url.toString(), { signal: AbortSignal.timeout(8000) });
      if (res.ok) {
        const parsed = parseSerpApiImagesPayload((await res.json()) as Parameters<typeof parseSerpApiImagesPayload>[0]);
        parsed.sort((a, b) => scoreTurnaroundSheetCandidate(b) - scoreTurnaroundSheetCandidate(a));
        return { backendUsed: "serpapi", results: parsed.slice(0, limit) };
      }
    } catch {
      // Fall through
    }
  }

  return { backendUsed: "none", results: [] };
}

export interface ReferenceConfigKeys {
  googleCseApiKey?: string;
  googleCseCx?: string;
  serperApiKey?: string;
  serpapiApiKey?: string;
  polyPizzaApiKey?: string;
  sketchfabApiToken?: string;
}

export function searchReferencesWithConfig(
  rawQuery: string,
  keys: ReferenceConfigKeys,
  options: { provider?: SearchReferenceOptions["provider"]; limit?: number } = {},
): Promise<SearchReferenceResult> {
  return searchCcReferences(rawQuery, {
    provider: options.provider,
    limit: options.limit,
    googleCseApiKey: keys.googleCseApiKey,
    googleCseCx: keys.googleCseCx,
    serperApiKey: keys.serperApiKey,
    serpapiApiKey: keys.serpapiApiKey,
    polyPizzaApiKey: keys.polyPizzaApiKey,
    sketchfabApiToken: keys.sketchfabApiToken,
  });
}

/**
 * Shared parser/validator for `body.referenceAsset` across `/generate` and `/resume` endpoints.
 */
export function parseIncomingReferenceAsset(
  raw: Record<string, unknown>,
  kitbashRequested: boolean,
): { asset?: CcReferenceAsset; error?: string } {
  const rawLic =
    typeof raw.licenseLabel === "string"
      ? raw.licenseLabel
      : typeof raw.license === "string"
        ? raw.license
        : undefined;
  const license = classifyReferenceLicense(rawLic, { kitbashRequested });
  if (!license) {
    return {
      error: kitbashRequested
        ? "Reference asset license not permitted for GLB kitbashing. Only CC0 and CC-BY assets are allowed."
        : "Reference asset license not permitted.",
    };
  }

  const dlUrl = typeof raw.downloadGlbUrl === "string" ? raw.downloadGlbUrl.trim() : undefined;
  if (dlUrl) {
    const check = validateWebhookUrl(dlUrl);
    if (!check.valid) return { error: `Invalid reference downloadGlbUrl: ${check.error}` };
  }
  const imageUrl = typeof raw.imageUrl === "string" ? raw.imageUrl.trim() : undefined;
  if (imageUrl) {
    const check = validateWebhookUrl(imageUrl);
    if (!check.valid) return { error: `Invalid reference imageUrl: ${check.error}` };
  }
  const thumbnailUrl = typeof raw.thumbnailUrl === "string" ? raw.thumbnailUrl.trim() : "";
  if (thumbnailUrl) {
    const check = validateWebhookUrl(thumbnailUrl);
    if (!check.valid) return { error: `Invalid reference thumbnailUrl: ${check.error}` };
  }

  const provider: ReferenceProvider =
    raw.provider === "google-images" ||
    raw.provider === "sketchfab" ||
    raw.provider === "polyhaven" ||
    raw.provider === "polypizza" ||
    raw.provider === "custom-url"
      ? raw.provider
      : "custom-url";

  const title = typeof raw.title === "string" ? raw.title.slice(0, 120) : "Turnaround Reference";
  const author = typeof raw.author === "string" ? raw.author.slice(0, 80) : "Web Source";
  const sourceUrl = typeof raw.sourceUrl === "string" ? raw.sourceUrl : dlUrl || imageUrl || "";
  const licenseLabel = typeof raw.licenseLabel === "string" ? raw.licenseLabel : license;

  return {
    asset: {
      id: typeof raw.id === "string" ? raw.id : "custom:ref",
      provider,
      title,
      author,
      license,
      licenseLabel,
      attribution:
        typeof raw.attribution === "string" && raw.attribution.trim()
          ? raw.attribution
          : `"${title}" (${licenseLabel}) — ${sourceUrl}`,
      sourceUrl,
      thumbnailUrl: thumbnailUrl || imageUrl || "",
      imageUrl,
      width: typeof raw.width === "number" ? raw.width : undefined,
      height: typeof raw.height === "number" ? raw.height : undefined,
      downloadGlbUrl: dlUrl,
      faceCount: typeof raw.faceCount === "number" ? raw.faceCount : undefined,
      tags: Array.isArray(raw.tags) ? raw.tags.map(String).slice(0, 8) : [],
      supportsKitbash:
        provider === "google-images"
          ? false
          : Boolean(dlUrl || provider === "polyhaven" || raw.supportsKitbash),
    },
  };
}

/**
 * Search 4-view turnaround reference images from Google Images by default
 * (supports direct image URL paste cleanly too; legacy 3D catalogs only when explicitly requested).
 */
export async function searchCcReferences(
  rawQuery: string,
  options: SearchReferenceOptions = {},
): Promise<SearchReferenceResult> {
  const provider = options.provider || "all";
  const limit = Math.max(1, Math.min(20, options.limit || 8));
  const trimmed = rawQuery.trim();

  // Direct pasted image URL (e.g. copied from Google Images in browser)
  if (/^https?:\/\/\S+/i.test(trimmed)) {
    const direct = buildDirectImageReference(trimmed);
    return {
      queryEn: direct.title,
      searchQuery: trimmed,
      googleConfigured: true,
      backendUsed: "direct-url",
      results: [direct],
    };
  }

  const { subjectEn, searchQuery } = buildGoogleTurnaroundQuery(trimmed);

  // Explicit legacy 3D mesh catalog search (only when explicitly requested via ?provider=sketchfab|polyhaven|polypizza)
  if (provider === "sketchfab" || provider === "polyhaven" || provider === "polypizza") {
    const tasks: Array<Promise<CcReferenceAsset[]>> = [];
    if (provider === "polypizza") tasks.push(searchPolyPizza(subjectEn, limit, options.polyPizzaApiKey));
    if (provider === "sketchfab") tasks.push(searchSketchfab(subjectEn, limit, options.sketchfabApiToken));
    if (provider === "polyhaven") tasks.push(searchPolyHaven(subjectEn, limit));
    const settled = await Promise.all(tasks);
    return {
      queryEn: subjectEn,
      searchQuery: subjectEn,
      googleConfigured: isGoogleImagesConfigured(options),
      backendUsed: "3d-catalog",
      results: settled.flat().slice(0, limit),
    };
  }

  // Primary Default: Google Picture 4-View Turnaround Sheets
  const googleConfigured = isGoogleImagesConfigured(options);
  if (!googleConfigured) {
    return {
      queryEn: subjectEn,
      searchQuery,
      googleConfigured: false,
      backendUsed: "none",
      setupHint:
        "尚未配置 Google Picture 检索密钥。请在服务端 .env 配置 GOOGLE_CSE_API_KEY + GOOGLE_CSE_CX（或 SERPER_API_KEY / SERPAPI_API_KEY）以自动检索 Google 四视图；也可直接将 Google 图片链接粘贴到检索框立即使用。",
      results: [],
    };
  }

  const googleRes = await searchGoogleTurnaroundImages(searchQuery, limit, options);
  return {
    queryEn: subjectEn,
    searchQuery,
    googleConfigured: true,
    backendUsed: googleRes.backendUsed,
    results: googleRes.results,
  };
}

async function downloadPublicBuffer(
  url: string,
  maxBytes: number,
  extraHeaders?: Record<string, string>,
): Promise<{ buffer: Buffer; contentType: string }> {
  const ssrf = validateWebhookUrl(url);
  if (!ssrf.valid) {
    throw new Error(`Blocked reference URL: ${ssrf.error}`);
  }
  const res = await fetch(url, {
    headers: {
      "user-agent": "Nuwa3DStudio/0.2",
      ...extraHeaders,
    },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) {
    throw new Error(`Download failed (${res.status}) from ${url}`);
  }
  const contentLength = Number(res.headers.get("content-length") || 0);
  if (contentLength > maxBytes) {
    throw new Error(`Reference file too large (${contentLength} bytes > limit ${maxBytes} bytes)`);
  }
  const arr = await res.arrayBuffer();
  if (arr.byteLength > maxBytes) {
    throw new Error(`Reference file exceeded limit (${arr.byteLength} bytes > ${maxBytes} bytes)`);
  }
  return {
    buffer: Buffer.from(arr),
    contentType: res.headers.get("content-type") || "application/octet-stream",
  };
}

/**
 * Download Poly Haven 1k glTF + `.bin` geometry and pack into a clean self-contained `ref.glb`
 * (without external textures, keeping memory < 6MB on small VPS instances).
 */
async function downloadPolyHavenAsGlb(assetId: string, maxBytes: number): Promise<Buffer | null> {
  const filesRes = await fetch(`https://api.polyhaven.com/files/${encodeURIComponent(assetId)}`, {
    headers: { "user-agent": "Nuwa3DStudio/0.2" },
    signal: AbortSignal.timeout(10000),
  });
  if (!filesRes.ok) return null;
  const filesJson = (await filesRes.json()) as {
    gltf?: Record<
      string,
      {
        gltf?: {
          url?: string;
          include?: Record<string, { url?: string; size?: number }>;
        };
      }
    >;
  };

  const tier = filesJson.gltf?.["1k"]?.gltf;
  if (!tier?.url) return null;

  const { buffer: gltfBuf } = await downloadPublicBuffer(tier.url, 2 * 1024 * 1024);
  const gltf = JSON.parse(gltfBuf.toString("utf8")) as Record<string, unknown>;

  // Find geometry `.bin` include entry
  const includeMap = tier.include || {};
  const binEntry = Object.entries(includeMap).find(([k]) => k.toLowerCase().endsWith(".bin"));
  if (!binEntry || !binEntry[1]?.url) return null;
  if (binEntry[1].size && binEntry[1].size > maxBytes) {
    throw new Error(`Poly Haven binary geometry exceeds ${maxBytes} bytes`);
  }

  const { buffer: binBuf } = await downloadPublicBuffer(binEntry[1].url, maxBytes);

  // Strip external image/texture URI references so packed GLB is 100% self-contained & lightweight
  delete gltf.images;
  delete gltf.textures;
  delete gltf.samplers;
  if (Array.isArray(gltf.materials)) {
    for (const mat of gltf.materials as Array<Record<string, unknown>>) {
      delete mat.normalTexture;
      delete mat.occlusionTexture;
      delete mat.emissiveTexture;
      const pbr = mat.pbrMetallicRoughness as Record<string, unknown> | undefined;
      if (pbr) {
        delete pbr.baseColorTexture;
        delete pbr.metallicRoughnessTexture;
      }
    }
  }
  if (Array.isArray(gltf.buffers) && gltf.buffers.length > 0) {
    const firstBuf = gltf.buffers[0] as Record<string, unknown>;
    delete firstBuf.uri;
    firstBuf.byteLength = binBuf.byteLength;
    gltf.buffers = [firstBuf];
  }

  const jsonRaw = Buffer.from(JSON.stringify(gltf), "utf8");
  const jsonPad = (4 - (jsonRaw.length % 4)) % 4;
  const jsonChunk = Buffer.concat([jsonRaw, Buffer.alloc(jsonPad, 0x20)]);

  const binPad = (4 - (binBuf.length % 4)) % 4;
  const binChunk = Buffer.concat([binBuf, Buffer.alloc(binPad, 0x00)]);

  const totalLength = 12 + 8 + jsonChunk.length + 8 + binChunk.length;
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0); // "glTF"
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(totalLength, 8);

  const jsonHeader = Buffer.alloc(8);
  jsonHeader.writeUInt32LE(jsonChunk.length, 0);
  jsonHeader.writeUInt32LE(0x4e4f534a, 4); // "JSON"

  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(binChunk.length, 0);
  binHeader.writeUInt32LE(0x004e4942, 4); // "BIN\0"

  return Buffer.concat([header, jsonHeader, jsonChunk, binHeader, binChunk]);
}

export interface PreparedReferenceFiles {
  asset: CcReferenceAsset;
  thumbPath?: string;
  thumbFilename?: string;
  glbPath?: string;
}

/**
 * Download reference thumbnail (for Pi vision `read`) and optionally `ref.glb` (for Kitbash Remix)
 * inside the isolated job directory with strict SSRF & size checks.
 */
export async function prepareReferenceInJobDir(options: {
  asset: CcReferenceAsset;
  jobDir: string;
  wantGlb: boolean;
  maxGlbBytes?: number;
  sketchfabApiToken?: string;
  polyPizzaApiKey?: string;
}): Promise<PreparedReferenceFiles> {
  const { asset, jobDir, wantGlb, maxGlbBytes = 6 * 1024 * 1024, sketchfabApiToken, polyPizzaApiKey } =
    options;

  const allowed = classifyReferenceLicense(asset.licenseLabel || asset.license, {
    kitbashRequested: wantGlb,
  });
  if (!allowed) {
    throw new Error(
      `Reference asset license "${asset.licenseLabel}" is not allowed${wantGlb ? " for GLB kitbashing (requires CC0 or CC-BY)" : ""}.`,
    );
  }

  fs.mkdirSync(jobDir, { recursive: true });
  const result: PreparedReferenceFiles = { asset };

  // 1. Download full-res turnaround sheet (or thumbnail fallback) so Pi Vision `read` sees crisp 4-view outlines
  const imgCandidates = [...new Set([asset.imageUrl, asset.thumbnailUrl].filter((u): u is string => Boolean(u)))];
  for (const candidateUrl of imgCandidates) {
    try {
      const { buffer, contentType } = await downloadPublicBuffer(candidateUrl, 4 * 1024 * 1024);
      if (!contentType.startsWith("image/") && buffer.length < 16) continue;
      const ext = contentType.includes("png") ? "png" : contentType.includes("webp") ? "webp" : "jpg";
      const thumbFilename = `ref_thumb.${ext}`;
      const thumbPath = path.join(jobDir, thumbFilename);
      fs.writeFileSync(thumbPath, buffer);
      result.thumbPath = thumbPath;
      result.thumbFilename = thumbFilename;
      break;
    } catch {
      // Try next URL candidate (e.g. thumbnailUrl fallback)
    }
  }

  // 2. Download base GLB when Kitbash mode is requested
  if (wantGlb) {
    let glbBuffer: Buffer | null = null;

    if (asset.downloadGlbUrl) {
      const extraHeaders: Record<string, string> = {};
      if (asset.provider === "polypizza" && polyPizzaApiKey) {
        extraHeaders["X-Auth-Token"] = polyPizzaApiKey;
      }
      const dl = await downloadPublicBuffer(asset.downloadGlbUrl, maxGlbBytes, extraHeaders);
      glbBuffer = dl.buffer;
    } else if (asset.provider === "polyhaven") {
      const phId = asset.id.replace(/^polyhaven:/, "");
      glbBuffer = await downloadPolyHavenAsGlb(phId, maxGlbBytes);
    } else if (asset.provider === "sketchfab" && sketchfabApiToken) {
      const uid = asset.id.replace(/^sketchfab:/, "");
      const dlMetaRes = await fetch(`https://api.sketchfab.com/v3/models/${encodeURIComponent(uid)}/download`, {
        headers: {
          authorization: `Token ${sketchfabApiToken}`,
          "user-agent": "Nuwa3DStudio/0.2",
        },
        signal: AbortSignal.timeout(10000),
      });
      if (dlMetaRes.ok) {
        const dlMeta = (await dlMetaRes.json()) as { glb?: { url?: string; size?: number } };
        if (dlMeta.glb?.url) {
          const dl = await downloadPublicBuffer(dlMeta.glb.url, maxGlbBytes);
          glbBuffer = dl.buffer;
        }
      }
    }

    if (glbBuffer && glbBuffer.length >= 12 && glbBuffer.readUInt32LE(0) === 0x46546c67) {
      const glbPath = path.join(jobDir, "ref.glb");
      fs.writeFileSync(glbPath, glbBuffer);
      result.glbPath = glbPath;
    }
  }

  return result;
}
