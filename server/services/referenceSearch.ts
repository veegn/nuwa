import fs from "node:fs";
import path from "node:path";
import { validateWebhookUrl } from "../auth.js";

export type ReferenceProvider = "sketchfab" | "polyhaven" | "polypizza" | "custom-url";
export type AllowedCcLicense = "CC0" | "CC-BY";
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
  downloadGlbUrl?: string;
  faceCount?: number;
  tags: string[];
  supportsKitbash: boolean;
}

export interface SearchReferenceOptions {
  provider?: "all" | "sketchfab" | "polyhaven" | "polypizza";
  limit?: number;
  polyPizzaApiKey?: string;
  sketchfabApiToken?: string;
}

/**
 * Common Chinese -> English 3D keyword mapping so Chinese prompts hit rich CC0/CC-BY results.
 */
const ZH_TO_EN_KEYWORDS: Array<[RegExp, string]> = [
  [/小狐狸|狐狸|赤狐/g, "fox"],
  [/小兔子|兔子|垂耳兔|玉兔/g, "rabbit bunny"],
  [/小猫|猫咪|猫/g, "cat"],
  [/小狗|狗狗|柯基|柴犬|狗/g, "dog"],
  [/凤凰|朱雀/g, "phoenix bird"],
  [/猫头鹰/g, "owl"],
  [/老鹰|雄鹰|鹰/g, "eagle"],
  [/飞龙|巨龙|东方龙|龙/g, "dragon"],
  [/海豚/g, "dolphin"],
  [/鲸鱼|鲸/g, "whale"],
  [/鲨鱼/g, "shark"],
  [/锦鲤|金鱼|小鱼|鱼/g, "fish"],
  [/熊猫/g, "panda"],
  [/小熊|北极熊|棕熊|熊/g, "bear"],
  [/梅花鹿|麋鹿|小鹿|鹿/g, "deer"],
  [/老虎|虎/g, "tiger"],
  [/狮子|狮/g, "lion"],
  [/骏马|小马|独角兽|马/g, "horse"],
  [/大象|小象/g, "elephant"],
  [/恐龙|霸王龙/g, "dinosaur"],
  [/椅子|扶手椅|座椅/g, "chair"],
  [/桌子|茶几/g, "table"],
  [/花瓶|陶罐/g, "vase"],
  [/宝箱|木箱/g, "chest"],
  [/宝剑|长剑|剑/g, "sword"],
  [/机器人|机甲/g, "robot"],
  [/汽车|跑车|小车/g, "car"],
  [/树木|松树|大树|树/g, "tree"],
  [/灯笼|台灯|路灯/g, "lamp lantern"],
  [/房子|小屋|亭子/g, "house"],
  [/皇冠|王冠/g, "crown"],
  [/帽子|贝雷帽/g, "hat"],
];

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
 * Strict CC Commercial-Remix License Filter:
 * - Allows ONLY CC0 (Public Domain) and CC-BY (Attribution).
 * - Blocks NC (NonCommercial), ND (NoDerivs), SA (ShareAlike), Editorial, Standard.
 */
export function classifyAllowedCcLicense(rawLabel: string | undefined): AllowedCcLicense | null {
  if (!rawLabel) return null;
  const s = rawLabel.toLowerCase();
  if (/(noncommercial|non-commercial|\bnc\b|noderiv|no-deriv|\bnd\b|sharealike|share-alike|\bsa\b|standard|editorial)/i.test(s)) {
    return null;
  }
  if (/(cc0|public domain|cc-0)/i.test(s)) return "CC0";
  if (/(cc attribution|cc-by|cc by|\bby\b)/i.test(s)) return "CC-BY";
  return null;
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

/**
 * Search across enabled online CC0 / CC-BY 3D model catalogs in parallel.
 */
export async function searchCcReferences(
  rawQuery: string,
  options: SearchReferenceOptions = {},
): Promise<{ queryEn: string; results: CcReferenceAsset[] }> {
  const provider = options.provider || "all";
  const limit = Math.max(1, Math.min(20, options.limit || 8));
  const queryEn = extractSearchQueryEn(rawQuery);

  const tasks: Array<Promise<CcReferenceAsset[]>> = [];
  if (provider === "all" || provider === "polypizza") {
    tasks.push(searchPolyPizza(queryEn, limit, options.polyPizzaApiKey));
  }
  if (provider === "all" || provider === "sketchfab") {
    tasks.push(searchSketchfab(queryEn, limit, options.sketchfabApiToken));
  }
  if (provider === "all" || provider === "polyhaven") {
    tasks.push(searchPolyHaven(queryEn, limit));
  }

  const settled = await Promise.all(tasks);
  const merged = settled.flat();

  // Prefer CC0 & lower-poly assets with direct kitbash GLB support first
  merged.sort((a, b) => {
    const scoreA =
      (a.supportsKitbash ? 4 : 0) +
      (a.license === "CC0" ? 2 : 0) +
      (a.faceCount && a.faceCount < 25000 ? 2 : 0);
    const scoreB =
      (b.supportsKitbash ? 4 : 0) +
      (b.license === "CC0" ? 2 : 0) +
      (b.faceCount && b.faceCount < 25000 ? 2 : 0);
    return scoreB - scoreA;
  });

  return {
    queryEn,
    results: merged.slice(0, limit),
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

  const allowed = classifyAllowedCcLicense(asset.licenseLabel || asset.license);
  if (!allowed) {
    throw new Error(
      `Reference asset license "${asset.licenseLabel}" is not allowed. Only CC0 and CC-BY licenses are permitted for commercial SaaS remixing.`,
    );
  }

  fs.mkdirSync(jobDir, { recursive: true });
  const result: PreparedReferenceFiles = { asset };

  // 1. Download visual thumbnail so Pi can inspect silhouette, proportions, and palette via `read`
  if (asset.thumbnailUrl) {
    try {
      const { buffer, contentType } = await downloadPublicBuffer(asset.thumbnailUrl, 2 * 1024 * 1024);
      const ext = contentType.includes("png") ? "png" : contentType.includes("webp") ? "webp" : "jpg";
      const thumbFilename = `ref_thumb.${ext}`;
      const thumbPath = path.join(jobDir, thumbFilename);
      fs.writeFileSync(thumbPath, buffer);
      result.thumbPath = thumbPath;
      result.thumbFilename = thumbFilename;
    } catch {
      // Non-fatal: proceed even if external thumbnail CDN fails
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
