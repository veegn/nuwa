import * as THREE from "three";

export type MaterialPresetId = "plush" | "clay" | "cyber-metal" | "blueprint";

export interface PartMaterialOverride {
  preset?: MaterialPresetId;
  color?: string;
  roughness?: number;
  metalness?: number;
  emissive?: string;
  emissiveIntensity?: number;
  opacity?: number;
}

export type PartMaterialOverridesMap = Record<string, PartMaterialOverride>;

export interface MaterialPresetInfo {
  id: MaterialPresetId;
  label: string;
  description: string;
}

export const MATERIAL_PRESETS: MaterialPresetInfo[] = [
  {
    id: "plush",
    label: "Plush 绒面",
    description: "Microfiber procedural bump + MeshPhysicalMaterial sheen & glossy clearcoat eyes",
  },
  {
    id: "clay",
    label: "Clay 软陶",
    description: "Soft matte designer-toy vinyl/clay finish with subtle surface grain",
  },
  {
    id: "cyber-metal",
    label: "Cyber 金属",
    description: "Brushed anodized metal with glowing optic accents",
  },
  {
    id: "blueprint",
    label: "Blueprint 蓝图",
    description: "Technical CAD shaded surface with crisp blueprint wireframe overlay",
  },
];

interface OriginalMaterialSnapshot {
  color: THREE.Color;
  roughness: number;
  metalness: number;
  name: string;
  hasVertexColors: boolean;
  map: THREE.Texture | null;
}

const originalSnapshots = new WeakMap<THREE.Mesh, OriginalMaterialSnapshot>();
let cachedMicrofiberBump: THREE.CanvasTexture | null = null;
let cachedClayGrainBump: THREE.CanvasTexture | null = null;
let cachedBrushedMetalBump: THREE.CanvasTexture | null = null;

/**
 * Deterministic PRNG so procedural textures are identical across Vite & Remotion renders.
 */
function createSeededRandom(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0xffffffff;
  };
}

function getMicrofiberBumpTexture(): THREE.CanvasTexture {
  if (cachedMicrofiberBump) return cachedMicrofiberBump;
  const size = 256;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    const rand = createSeededRandom(42071);
    ctx.fillStyle = "#808080";
    ctx.fillRect(0, 0, size, size);

    // Woven microfiber grain
    const img = ctx.getImageData(0, 0, size, size);
    const data = img.data;
    for (let i = 0; i < data.length; i += 4) {
      const v = Math.floor(105 + rand() * 52);
      data[i] = v;
      data[i + 1] = v;
      data[i + 2] = v;
      data[i + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);

    // Fine directional fuzz strokes
    ctx.lineWidth = 1;
    for (let i = 0; i < 650; i++) {
      const x = rand() * size;
      const y = rand() * size;
      const len = 3 + rand() * 7;
      const angle = rand() * Math.PI * 2;
      const shade = Math.floor(95 + rand() * 85);
      ctx.strokeStyle = `rgba(${shade},${shade},${shade},0.35)`;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + Math.cos(angle) * len, y + Math.sin(angle) * len);
      ctx.stroke();
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(6, 6);
  tex.needsUpdate = true;
  cachedMicrofiberBump = tex;
  return tex;
}

function getClayGrainBumpTexture(): THREE.CanvasTexture {
  if (cachedClayGrainBump) return cachedClayGrainBump;
  const size = 128;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    const rand = createSeededRandom(99137);
    const img = ctx.getImageData(0, 0, size, size);
    const data = img.data;
    for (let i = 0; i < data.length; i += 4) {
      const v = Math.floor(118 + rand() * 20);
      data[i] = v;
      data[i + 1] = v;
      data[i + 2] = v;
      data[i + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(4, 4);
  tex.needsUpdate = true;
  cachedClayGrainBump = tex;
  return tex;
}

function getBrushedMetalBumpTexture(): THREE.CanvasTexture {
  if (cachedBrushedMetalBump) return cachedBrushedMetalBump;
  const size = 256;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    const rand = createSeededRandom(73319);
    ctx.fillStyle = "#808080";
    ctx.fillRect(0, 0, size, size);
    for (let y = 0; y < size; y++) {
      const shade = Math.floor(110 + rand() * 38);
      ctx.fillStyle = `rgb(${shade},${shade},${shade})`;
      ctx.fillRect(0, y, size, 1);
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(4, 4);
  tex.needsUpdate = true;
  cachedBrushedMetalBump = tex;
  return tex;
}

/**
 * Generate seamless cubic/triplanar box-projected UVs on meshes lacking a `uv` attribute
 * (standard for parametric Sculta GLBs without explicit LSCM unwrap) so procedural microfiber,
 * clay grain, and brushed metal bump maps render crisply on every surface.
 */
function ensureBoxProjectedUvs(geom: THREE.BufferGeometry): void {
  if (geom.getAttribute("uv")) return;
  const pos = geom.getAttribute("position");
  if (!pos) return;
  if (!geom.getAttribute("normal")) {
    geom.computeVertexNormals();
  }
  const norm = geom.getAttribute("normal");
  const uvs = new Float32Array(pos.count * 2);
  const scale = 2.4;

  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const nx = norm ? Math.abs(norm.getX(i)) : 0;
    const ny = norm ? Math.abs(norm.getY(i)) : 1;
    const nz = norm ? Math.abs(norm.getZ(i)) : 0;

    if (nx >= ny && nx >= nz) {
      uvs[i * 2] = z * scale;
      uvs[i * 2 + 1] = y * scale;
    } else if (ny >= nx && ny >= nz) {
      uvs[i * 2] = x * scale;
      uvs[i * 2 + 1] = z * scale;
    } else {
      uvs[i * 2] = x * scale;
      uvs[i * 2 + 1] = y * scale;
    }
  }

  geom.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
}

function snapshotMeshMaterial(mesh: THREE.Mesh): OriginalMaterialSnapshot {
  const existing = originalSnapshots.get(mesh);
  if (existing) return existing;

  const mat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
  const std = mat as THREE.MeshStandardMaterial | undefined;
  const snap: OriginalMaterialSnapshot = {
    color: std?.color ? std.color.clone() : new THREE.Color(0xece6dc),
    roughness: typeof std?.roughness === "number" ? std.roughness : 0.85,
    metalness: typeof std?.metalness === "number" ? std.metalness : 0.0,
    name: mat?.name || mesh.name || "default",
    hasVertexColors: Boolean(mesh.geometry?.getAttribute("color")),
    map: std?.map ?? null,
  };
  originalSnapshots.set(mesh, snap);
  return snap;
}

function isGlossyEyeOrNose(mesh: THREE.Mesh, snap: OriginalMaterialSnapshot): boolean {
  const key = `${snap.name} ${mesh.name}`.toLowerCase();
  return key.includes("eye") || key.includes("nose") || key.includes("gloss");
}

function isMetallicAccent(mesh: THREE.Mesh, snap: OriginalMaterialSnapshot): boolean {
  const key = `${snap.name} ${mesh.name}`.toLowerCase();
  return key.includes("brass") || key.includes("btn") || key.includes("metal");
}

/**
 * Upgrade all meshes in a loaded Sculta GLB scene to the selected Three.js material preset.
 */
function resolvePartOverride(
  mesh: THREE.Mesh,
  overrides?: PartMaterialOverridesMap | null,
): PartMaterialOverride | undefined {
  if (!overrides) return undefined;
  if (overrides[mesh.name]) return overrides[mesh.name];
  let cur: THREE.Object3D | null = mesh.parent;
  while (cur) {
    if (cur.name && overrides[cur.name]) return overrides[cur.name];
    cur = cur.parent;
  }
  return undefined;
}

export function applyMaterialPreset(
  root: THREE.Object3D,
  preset: MaterialPresetId,
  partOverrides?: PartMaterialOverridesMap | null,
): void {
  const plushBump = getMicrofiberBumpTexture();
  const clayBump = getClayGrainBumpTexture();
  const brushedBump = getBrushedMetalBumpTexture();

  root.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    if (obj.userData.__isRigHelper) return;

    // Ensure every procedural mesh has valid UVs so bump/micro-surface textures render visibly
    ensureBoxProjectedUvs(obj.geometry);

    // Remove previous blueprint overlay edges if switching away
    const prevEdges = obj.children.find((c) => c.userData.__isBlueprintOverlay);
    if (prevEdges) {
      obj.remove(prevEdges);
      if (prevEdges instanceof THREE.LineSegments) {
        prevEdges.geometry.dispose();
        (prevEdges.material as THREE.Material).dispose();
      }
    }

    const snap = snapshotMeshMaterial(obj);
    const partOv = resolvePartOverride(obj, partOverrides);
    const effectivePreset: MaterialPresetId = partOv?.preset || preset;
    const glossy = isGlossyEyeOrNose(obj, snap);
    const accent = isMetallicAccent(obj, snap);
    const overrideColor = partOv?.color ? new THREE.Color(partOv.color) : null;
    const useVColor = overrideColor ? false : snap.hasVertexColors;
    const baseColor = overrideColor
      ? overrideColor
      : useVColor
        ? new THREE.Color(0xffffff)
        : snap.color.clone();

    obj.castShadow = true;
    obj.receiveShadow = true;

    let nextMat: THREE.Material;

    if (effectivePreset === "plush") {
      if (glossy) {
        nextMat = new THREE.MeshPhysicalMaterial({
          name: `${snap.name}_plush_gloss`,
          color: baseColor,
          vertexColors: useVColor,
          map: snap.map,
          roughness: 0.08,
          metalness: 0.05,
          clearcoat: 1.0,
          clearcoatRoughness: 0.06,
        });
      } else if (accent) {
        nextMat = new THREE.MeshPhysicalMaterial({
          name: `${snap.name}_plush_brass`,
          color: baseColor,
          vertexColors: useVColor,
          map: snap.map,
          roughness: 0.28,
          metalness: 0.72,
          clearcoat: 0.35,
        });
      } else {
        const sheenColor = useVColor
          ? new THREE.Color(0xfff5e8)
          : baseColor.clone().lerp(new THREE.Color(0xffffff), 0.38);
        nextMat = new THREE.MeshPhysicalMaterial({
          name: `${snap.name}_plush`,
          color: baseColor,
          vertexColors: useVColor,
          map: snap.map,
          roughness: 0.90,
          metalness: 0.0,
          sheen: 1.0,
          sheenRoughness: 0.62,
          sheenColor,
          bumpMap: plushBump,
          bumpScale: 0.0085,
        });
      }
    } else if (effectivePreset === "clay") {
      if (glossy) {
        nextMat = new THREE.MeshPhysicalMaterial({
          name: `${snap.name}_clay_gloss`,
          color: baseColor,
          vertexColors: useVColor,
          map: snap.map,
          roughness: 0.12,
          metalness: 0.0,
          clearcoat: 0.9,
        });
      } else {
        nextMat = new THREE.MeshPhysicalMaterial({
          name: `${snap.name}_clay`,
          color: useVColor ? new THREE.Color(0xffffff) : baseColor.clone().lerp(new THREE.Color(0xfff7ec), 0.08),
          vertexColors: useVColor,
          map: snap.map,
          roughness: 0.74,
          metalness: 0.0,
          clearcoat: 0.12,
          clearcoatRoughness: 0.55,
          bumpMap: clayBump,
          bumpScale: 0.0042,
        });
      }
    } else if (effectivePreset === "cyber-metal") {
      if (glossy) {
        nextMat = new THREE.MeshPhysicalMaterial({
          name: `${snap.name}_cyber_optic`,
          color: new THREE.Color(0x0b1624),
          emissive: new THREE.Color(0x38e8ff),
          emissiveIntensity: 1.35,
          roughness: 0.1,
          metalness: 0.2,
          clearcoat: 1.0,
        });
      } else {
        const tinted = useVColor
          ? new THREE.Color(0xc8dcf0)
          : baseColor.clone().lerp(new THREE.Color(0x88b4d8), 0.35);
        nextMat = new THREE.MeshPhysicalMaterial({
          name: `${snap.name}_cyber`,
          color: tinted,
          vertexColors: useVColor,
          roughness: accent ? 0.18 : 0.28,
          metalness: 0.84,
          clearcoat: 0.45,
          clearcoatRoughness: 0.2,
          bumpMap: brushedBump,
          bumpScale: 0.0045,
          emissive: accent ? new THREE.Color(0xffb84d) : new THREE.Color(0x05101f),
          emissiveIntensity: accent ? 0.55 : 0.15,
        });
      }
    } else {
      // blueprint preset
      nextMat = new THREE.MeshStandardMaterial({
        name: `${snap.name}_blueprint`,
        color: glossy ? new THREE.Color(0x7be0ff) : new THREE.Color(0x16345c),
        roughness: 0.55,
        metalness: 0.15,
        emissive: new THREE.Color(0x0b2548),
        emissiveIntensity: 0.55,
        polygonOffset: true,
        polygonOffsetFactor: 1,
        polygonOffsetUnits: 1,
      });

      const edgesGeo = new THREE.EdgesGeometry(obj.geometry, 26);
      const edgesMat = new THREE.LineBasicMaterial({
        color: 0x7be0ff,
        transparent: true,
        opacity: 0.78,
      });
      const edges = new THREE.LineSegments(edgesGeo, edgesMat);
      edges.userData.__isBlueprintOverlay = true;
      edges.userData.__isRigHelper = true;
      obj.add(edges);
    }

    if (partOv && nextMat instanceof THREE.MeshStandardMaterial) {
      if (typeof partOv.roughness === "number") {
        nextMat.roughness = Math.max(0.02, Math.min(1.0, partOv.roughness));
      }
      if (typeof partOv.metalness === "number") {
        nextMat.metalness = Math.max(0.0, Math.min(1.0, partOv.metalness));
      }
      if (partOv.emissive) {
        nextMat.emissive = new THREE.Color(partOv.emissive);
        nextMat.emissiveIntensity =
          typeof partOv.emissiveIntensity === "number" ? partOv.emissiveIntensity : 0.85;
      }
      if (typeof partOv.opacity === "number" && partOv.opacity < 0.99) {
        nextMat.transparent = true;
        nextMat.opacity = Math.max(0.1, Math.min(1.0, partOv.opacity));
      }
    }

    const oldMat = obj.material;
    obj.material = nextMat;
    if (oldMat && !Array.isArray(oldMat) && oldMat.name.includes("_")) {
      // Dispose previously generated preset materials cleanly
      const name = oldMat.name;
      if (
        name.endsWith("_plush") ||
        name.endsWith("_plush_gloss") ||
        name.endsWith("_plush_brass") ||
        name.endsWith("_clay") ||
        name.endsWith("_clay_gloss") ||
        name.endsWith("_cyber") ||
        name.endsWith("_cyber_optic") ||
        name.endsWith("_blueprint")
      ) {
        oldMat.dispose();
      }
    }
  });
}
