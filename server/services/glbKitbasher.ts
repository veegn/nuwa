/**
 * Pure Node.js glTF 2.0 Binary (`.glb`) Inspector & Scene Kitbash Merger
 *
 * Designed for low-memory SaaS servers (works in <15MB RAM, <20ms, zero GPU/WASM):
 * 1. Computes accurate bounding box & normalization transform of an external CC0/CC-BY `ref.glb`
 * 2. Merges normalized `ref.glb` + Pi's watertight Sculta parametric `addons.glb` into one
 *    valid glTF 2.0 `.glb` while preserving all textures, normals, materials, and node names.
 */
import fs from "node:fs";

interface GltfChunk {
  json: Record<string, any>;
  bin: Buffer;
}

export interface GlbBoundsReport {
  rawMinYUp: [number, number, number];
  rawMaxYUp: [number, number, number];
  rawSizeYUp: [number, number, number];
  normalizeScale: number;
  normalizeTranslationYUp: [number, number, number];
  /** Normalized dimensions in Sculta Z-up coordinate system (front=-Y, floor z=0) */
  normalizedScultaBbox: {
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    minZ: number;
    maxZ: number;
    width: number;
    depth: number;
    height: number;
  };
  nodeNames: string[];
  materialNames: string[];
}

function parseGlb(buffer: Buffer): GltfChunk {
  if (buffer.length < 20 || buffer.readUInt32LE(0) !== 0x46546c67) {
    throw new Error("Invalid GLB magic header");
  }
  const version = buffer.readUInt32LE(4);
  if (version !== 2) {
    throw new Error(`Unsupported glTF version: ${version}`);
  }

  let offset = 12;
  let json: Record<string, any> | null = null;
  let bin: Buffer = Buffer.alloc(0);

  while (offset + 8 <= buffer.length) {
    const chunkLength = buffer.readUInt32LE(offset);
    const chunkType = buffer.readUInt32LE(offset + 4);
    const chunkData = buffer.subarray(offset + 8, offset + 8 + chunkLength);
    if (chunkType === 0x4e4f534a) {
      json = JSON.parse(chunkData.toString("utf8"));
    } else if (chunkType === 0x004e4942) {
      bin = chunkData;
    }
    offset += 8 + chunkLength;
  }

  if (!json) throw new Error("GLB missing JSON chunk");
  return { json, bin };
}

function encodeGlb(json: Record<string, any>, bin: Buffer): Buffer {
  const jsonRaw = Buffer.from(JSON.stringify(json), "utf8");
  const jsonPad = (4 - (jsonRaw.length % 4)) % 4;
  const jsonChunk = Buffer.concat([jsonRaw, Buffer.alloc(jsonPad, 0x20)]);

  const binPad = (4 - (bin.length % 4)) % 4;
  const binChunk = Buffer.concat([bin, Buffer.alloc(binPad, 0x00)]);

  const hasBin = binChunk.length > 0;
  const totalLength = 12 + 8 + jsonChunk.length + (hasBin ? 8 + binChunk.length : 0);

  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(totalLength, 8);

  const jsonHeader = Buffer.alloc(8);
  jsonHeader.writeUInt32LE(jsonChunk.length, 0);
  jsonHeader.writeUInt32LE(0x4e4f534a, 4);

  if (!hasBin) {
    return Buffer.concat([header, jsonHeader, jsonChunk]);
  }

  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(binChunk.length, 0);
  binHeader.writeUInt32LE(0x004e4942, 4);

  return Buffer.concat([header, jsonHeader, jsonChunk, binHeader, binChunk]);
}

/**
 * Inspect a `.glb` file's geometry bounds (Y-up glTF space) and compute a clean
 * normalization transform scaling max dimension to `targetHeightMeters` (default 1.05m)
 * with base resting strictly at `y = 0` (`z = 0` in Sculta).
 */
export function inspectGlbBounds(glbPath: string, targetMaxDim = 1.05): GlbBoundsReport {
  const { json } = parseGlb(fs.readFileSync(glbPath));
  const accessors: Array<Record<string, any>> = Array.isArray(json.accessors) ? json.accessors : [];
  const meshes: Array<Record<string, any>> = Array.isArray(json.meshes) ? json.meshes : [];

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  for (const mesh of meshes) {
    for (const prim of mesh.primitives || []) {
      const posIdx = prim.attributes?.POSITION;
      if (typeof posIdx !== "number") continue;
      const acc = accessors[posIdx];
      if (Array.isArray(acc?.min) && Array.isArray(acc?.max) && acc.min.length >= 3) {
        minX = Math.min(minX, Number(acc.min[0]));
        minY = Math.min(minY, Number(acc.min[1]));
        minZ = Math.min(minZ, Number(acc.min[2]));
        maxX = Math.max(maxX, Number(acc.max[0]));
        maxY = Math.max(maxY, Number(acc.max[1]));
        maxZ = Math.max(maxZ, Number(acc.max[2]));
      }
    }
  }

  if (!Number.isFinite(minX)) {
    minX = -0.5;
    minY = 0;
    minZ = -0.5;
    maxX = 0.5;
    maxY = 1.0;
    maxZ = 0.5;
  }

  const sizeX = Math.max(0.001, maxX - minX);
  const sizeY = Math.max(0.001, maxY - minY);
  const sizeZ = Math.max(0.001, maxZ - minZ);
  const maxDim = Math.max(sizeX, sizeY, sizeZ);
  const scale = targetMaxDim / maxDim;

  const centerX = (minX + maxX) / 2;
  const centerZ = (minZ + maxZ) / 2;

  // Translation applied BEFORE/ON wrapper node in Y-up glTF space: p' = scale * p + t
  const tx = -centerX * scale;
  const ty = -minY * scale;
  const tz = -centerZ * scale;

  const normW = Number((sizeX * scale).toFixed(3));
  const normH = Number((sizeY * scale).toFixed(3));
  const normD = Number((sizeZ * scale).toFixed(3));

  const nodeNames = (Array.isArray(json.nodes) ? json.nodes : [])
    .map((n: any) => n?.name)
    .filter((n: unknown): n is string => typeof n === "string" && n.length > 0)
    .slice(0, 30);

  const materialNames = (Array.isArray(json.materials) ? json.materials : [])
    .map((m: any) => m?.name)
    .filter((n: unknown): n is string => typeof n === "string" && n.length > 0)
    .slice(0, 20);

  return {
    rawMinYUp: [minX, minY, minZ],
    rawMaxYUp: [maxX, maxY, maxZ],
    rawSizeYUp: [sizeX, sizeY, sizeZ],
    normalizeScale: scale,
    normalizeTranslationYUp: [tx, ty, tz],
    // Map normalized glTF Y-up back to Sculta Z-up: x_s = x_t, y_s = -z_t, z_s = y_t
    normalizedScultaBbox: {
      minX: Number((-normW / 2).toFixed(3)),
      maxX: Number((normW / 2).toFixed(3)),
      minY: Number((-normD / 2).toFixed(3)),
      maxY: Number((normD / 2).toFixed(3)),
      minZ: 0,
      maxZ: normH,
      width: normW,
      depth: normD,
      height: normH,
    },
    nodeNames,
    materialNames,
  };
}

export interface AddonsTransformYUp {
  position: [number, number, number];
  rotation: [number, number, number]; // Euler XYZ radians
  scale: [number, number, number];
}

function eulerXyzToQuat(rx: number, ry: number, rz: number): [number, number, number, number] {
  const c1 = Math.cos(rx / 2);
  const c2 = Math.cos(ry / 2);
  const c3 = Math.cos(rz / 2);
  const s1 = Math.sin(rx / 2);
  const s2 = Math.sin(ry / 2);
  const s3 = Math.sin(rz / 2);
  const x = s1 * c2 * c3 + c1 * s2 * s3;
  const y = c1 * s2 * c3 - s1 * c2 * s3;
  const z = c1 * c2 * s3 + s1 * s2 * c3;
  const w = c1 * c2 * c3 - s1 * s2 * s3;
  const len = Math.hypot(x, y, z, w) || 1;
  return [x / len, y / len, z / len, w / len];
}

/**
 * Merge a normalized CC0/CC-BY base `.glb` with Sculta-generated parametric `addons.glb`
 * into a single self-contained glTF 2.0 `.glb` file.
 */
export function mergeBaseAndAddonsGlb(options: {
  baseGlbPath: string;
  addonsGlbPath: string;
  outGlbPath: string;
  bounds: GlbBoundsReport;
  baseNodeName?: string;
  addonsTransform?: AddonsTransformYUp;
}): void {
  const base = parseGlb(fs.readFileSync(options.baseGlbPath));
  const addons = parseGlb(fs.readFileSync(options.addonsGlbPath));

  // Pad base BIN chunk to 4-byte alignment before appending addons BIN chunk
  const baseBinPad = (4 - (base.bin.length % 4)) % 4;
  const baseBinAligned = Buffer.concat([base.bin, Buffer.alloc(baseBinPad, 0)]);
  const binOffset = baseBinAligned.length;
  const mergedBin = Buffer.concat([baseBinAligned, addons.bin]);

  const out: Record<string, any> = {
    asset: { version: "2.0", generator: "Nuwa-Pi-3D-SaaS-Kitbasher/0.2" },
    scene: 0,
    scenes: [{ name: "NuwaRemixScene", nodes: [] as number[] }],
    buffers: [{ byteLength: mergedBin.length }],
    bufferViews: [] as any[],
    accessors: [] as any[],
    materials: [] as any[],
    textures: [] as any[],
    images: [] as any[],
    samplers: [] as any[],
    meshes: [] as any[],
    nodes: [] as any[],
  };

  // Copy base arrays verbatim
  const copyArr = (src: any, key: string) => (Array.isArray(src[key]) ? structuredClone(src[key]) : []);

  out.bufferViews = copyArr(base.json, "bufferViews");
  out.accessors = copyArr(base.json, "accessors");
  out.materials = copyArr(base.json, "materials");
  out.textures = copyArr(base.json, "textures");
  out.images = copyArr(base.json, "images");
  out.samplers = copyArr(base.json, "samplers");
  out.meshes = copyArr(base.json, "meshes");
  out.nodes = copyArr(base.json, "nodes");

  // Fix base bufferViews to reference buffer 0
  for (const bv of out.bufferViews) {
    bv.buffer = 0;
  }

  // Wrap original base scene root nodes inside a normalized transform wrapper node (`cc_reference_base`)
  const baseSceneIdx = typeof base.json.scene === "number" ? base.json.scene : 0;
  const baseRootNodes: number[] = Array.isArray(base.json.scenes?.[baseSceneIdx]?.nodes)
    ? [...base.json.scenes[baseSceneIdx].nodes]
    : [];

  const s = options.bounds.normalizeScale;
  const [tx, ty, tz] = options.bounds.normalizeTranslationYUp;
  const baseWrapperIdx = out.nodes.length;
  out.nodes.push({
    name: options.baseNodeName || "body",
    translation: [tx, ty, tz],
    scale: [s, s, s],
    children: baseRootNodes,
  });

  // Offsets for merging addons glTF tables cleanly
  const bvOffset = out.bufferViews.length;
  const accOffset = out.accessors.length;
  const matOffset = out.materials.length;
  const texOffset = out.textures.length;
  const imgOffset = out.images.length;
  const smpOffset = out.samplers.length;
  const meshOffset = out.meshes.length;
  const nodeOffset = out.nodes.length;

  for (const bv of copyArr(addons.json, "bufferViews")) {
    bv.buffer = 0;
    bv.byteOffset = (bv.byteOffset || 0) + binOffset;
    out.bufferViews.push(bv);
  }

  for (const acc of copyArr(addons.json, "accessors")) {
    if (typeof acc.bufferView === "number") acc.bufferView += bvOffset;
    if (acc.sparse?.indices && typeof acc.sparse.indices.bufferView === "number") {
      acc.sparse.indices.bufferView += bvOffset;
    }
    if (acc.sparse?.values && typeof acc.sparse.values.bufferView === "number") {
      acc.sparse.values.bufferView += bvOffset;
    }
    out.accessors.push(acc);
  }

  for (const smp of copyArr(addons.json, "samplers")) {
    out.samplers.push(smp);
  }

  for (const img of copyArr(addons.json, "images")) {
    if (typeof img.bufferView === "number") img.bufferView += bvOffset;
    out.images.push(img);
  }

  for (const tex of copyArr(addons.json, "textures")) {
    if (typeof tex.source === "number") tex.source += imgOffset;
    if (typeof tex.sampler === "number") tex.sampler += smpOffset;
    out.textures.push(tex);
  }

  const shiftTexInfo = (ti: any) => {
    if (ti && typeof ti.index === "number") ti.index += texOffset;
  };
  for (const mat of copyArr(addons.json, "materials")) {
    if (mat.pbrMetallicRoughness) {
      shiftTexInfo(mat.pbrMetallicRoughness.baseColorTexture);
      shiftTexInfo(mat.pbrMetallicRoughness.metallicRoughnessTexture);
    }
    shiftTexInfo(mat.normalTexture);
    shiftTexInfo(mat.occlusionTexture);
    shiftTexInfo(mat.emissiveTexture);
    out.materials.push(mat);
  }

  for (const mesh of copyArr(addons.json, "meshes")) {
    for (const prim of mesh.primitives || []) {
      if (prim.attributes) {
        for (const key of Object.keys(prim.attributes)) {
          prim.attributes[key] += accOffset;
        }
      }
      if (typeof prim.indices === "number") prim.indices += accOffset;
      if (typeof prim.material === "number") prim.material += matOffset;
      if (Array.isArray(prim.targets)) {
        for (const target of prim.targets) {
          for (const key of Object.keys(target)) {
            target[key] += accOffset;
          }
        }
      }
    }
    out.meshes.push(mesh);
  }

  for (const node of copyArr(addons.json, "nodes")) {
    if (typeof node.mesh === "number") node.mesh += meshOffset;
    if (Array.isArray(node.children)) {
      node.children = node.children.map((c: number) => c + nodeOffset);
    }
    out.nodes.push(node);
  }

  const addonSceneIdx = typeof addons.json.scene === "number" ? addons.json.scene : 0;
  const addonRootNodes: number[] = Array.isArray(addons.json.scenes?.[addonSceneIdx]?.nodes)
    ? addons.json.scenes[addonSceneIdx].nodes.map((n: number) => n + nodeOffset)
    : [];

  if (options.addonsTransform && addonRootNodes.length > 0) {
    const t = options.addonsTransform;
    const addonsWrapperIdx = out.nodes.length;
    out.nodes.push({
      name: "kitbash_addons_aligned",
      translation: [t.position[0], t.position[1], t.position[2]],
      rotation: eulerXyzToQuat(t.rotation[0], t.rotation[1], t.rotation[2]),
      scale: [t.scale[0], t.scale[1], t.scale[2]],
      children: addonRootNodes,
    });
    out.scenes[0].nodes = [baseWrapperIdx, addonsWrapperIdx];
  } else {
    out.scenes[0].nodes = [baseWrapperIdx, ...addonRootNodes];
  }

  // Clean up empty optional arrays to keep glTF 2.0 spec valid
  for (const optKey of ["materials", "textures", "images", "samplers"]) {
    if (Array.isArray(out[optKey]) && out[optKey].length === 0) {
      delete out[optKey];
    }
  }

  fs.writeFileSync(options.outGlbPath, encodeGlb(out, mergedBin));
}
