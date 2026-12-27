/**
 * External Sculta-3D Subprocess Compiler (GPL-3.0 Compliance Boundary)
 *
 * `sculta-3d` is strictly executed as a separate OS CLI process communicating
 * only via source files and static output artifacts (`.glb`, `.png`, `.svg`).
 * Zero `sculta-3d` source or WASM runtime is imported into the SaaS application.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { runRigQaValidation, type RigQaReport } from "./rigQaValidator.js";
import { inspectGlbBounds } from "./glbKitbasher.js";

export interface WatertightPartReport {
  line: string;
  wt: string;
  nonManifold: number;
  boundary: number;
  ok: boolean;
}

export interface SceneBounds {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
}

export interface ScultaQualityReport {
  bounds: SceneBounds | null;
  partCount: number;
  distinctMaterials: number;
  partBoundsSummary?: string[];
  warnings: string[];
  severeWarnings: string[];
}

export interface ScultaCompileResult {
  ok: boolean;
  exitCode: number;
  elapsedMs: number;
  jointCount: number;
  watertight: {
    checkedParts: number;
    allWatertight: boolean;
    parts: WatertightPartReport[];
  };
  quality: ScultaQualityReport;
  rigQa: RigQaReport;
  files: {
    sourceSculta: string;
    modelGlb: string;
    previewPng: string;
    previewBackPng?: string;
    blueprintSvg?: string;
    rigJson: string;
  };
  stdout: string;
  stderr: string;
}

export interface RigMetadata {
  name: string;
  archetype?: "biped" | "quadruped" | "avian" | "aquatic" | "prop" | "mecha";
  source: string;
  exportedAt: string;
  watertight: boolean;
  coordinateSystem: {
    sculta: string;
    three: string;
    mapping: string;
  };
  joints: Record<string, { sculta: [number, number, number]; three: [number, number, number] }>;
  partToJoint: Record<string, string>;
  sceneBounds?: SceneBounds | null;
  partBoundsSummary?: string[];
  rigQa?: RigQaReport;
}

export interface ParentGeometryAnchors {
  overallBoundsLine?: string;
  partBoundsSummary: string[];
  jointAnchors: string[];
  boundPartsCount: number;
  namedParts: string[];
}

/**
 * Extract structured geometric & joint anchors from a parent version's `source.sculta`,
 * persisted compile telemetry / `rig.json`, or fallback `model.glb` bounds.
 * Fed into edit/refine prompts so even full-file rewrites stay anchored to parent proportions,
 * grounding (z=0), and joint coordinates.
 */
export function extractParentGeometryAnchors(options: {
  scultaSource: string;
  partBoundsSummary?: string[];
  sceneBounds?: SceneBounds | null;
  rigJson?: Partial<RigMetadata> | null;
  glbPath?: string;
}): ParentGeometryAnchors {
  const parsedRig = parseRigMetadata(options.scultaSource || "", "parent");
  const jointsSource =
    options.rigJson?.joints && Object.keys(options.rigJson.joints).length > 0
      ? options.rigJson.joints
      : parsedRig.joints;
  const partToJoint =
    options.rigJson?.partToJoint && Object.keys(options.rigJson.partToJoint).length > 0
      ? options.rigJson.partToJoint
      : parsedRig.partToJoint;

  const jointAnchors = Object.entries(jointsSource)
    .slice(0, 18)
    .map(([jName, pos]) => {
      const [x, y, z] = pos.sculta;
      return `${jName}: (${Number(x).toFixed(3)}, ${Number(y).toFixed(3)}, ${Number(z).toFixed(3)})`;
    });

  const namedParts: string[] = [];
  for (const line of (options.scultaSource || "").split(/\r?\n/)) {
    const m = line.match(/^([a-zA-Z][a-zA-Z0-9_]*)\s*=/);
    if (m && !m[1].startsWith("_")) namedParts.push(m[1]);
  }
  const uniqueParts = [...new Set(namedParts)].slice(0, 24);

  const partBoundsSummary =
    options.partBoundsSummary && options.partBoundsSummary.length > 0
      ? options.partBoundsSummary.slice(0, 16)
      : options.rigJson?.partBoundsSummary && options.rigJson.partBoundsSummary.length > 0
        ? options.rigJson.partBoundsSummary.slice(0, 16)
        : [];

  let bounds: SceneBounds | null =
    options.sceneBounds ?? options.rigJson?.sceneBounds ?? null;

  // Fallback for legacy jobs that don't have persisted sceneBounds yet: read raw GLB bounds in <5ms
  if (!bounds && options.glbPath && fs.existsSync(options.glbPath)) {
    try {
      const rep = inspectGlbBounds(options.glbPath);
      const [minX, minYThree, minZThree] = rep.rawMinYUp;
      const [maxX, maxYThree, maxZThree] = rep.rawMaxYUp;
      // Three.js (x, y, z) -> Sculta Z-up (x, -z, y)
      bounds = {
        minX,
        maxX,
        minY: -maxZThree,
        maxY: -minZThree,
        minZ: minYThree,
        maxZ: maxYThree,
      };
    } catch {
      bounds = null;
    }
  }

  let overallBoundsLine: string | undefined;
  if (bounds) {
    const w = Math.max(0, bounds.maxX - bounds.minX);
    const d = Math.max(0, bounds.maxY - bounds.minY);
    const h = Math.max(0, bounds.maxZ - bounds.minZ);
    overallBoundsLine = `X[${bounds.minX.toFixed(3)}..${bounds.maxX.toFixed(3)}] (W=${w.toFixed(3)}m), Y[${bounds.minY.toFixed(3)}..${bounds.maxY.toFixed(3)}] (D=${d.toFixed(3)}m), Z[${bounds.minZ.toFixed(3)}..${bounds.maxZ.toFixed(3)}] (H=${h.toFixed(3)}m, floor minZ=${bounds.minZ.toFixed(3)}m)`;
  }

  return {
    ...(overallBoundsLine ? { overallBoundsLine } : {}),
    partBoundsSummary,
    jointAnchors,
    boundPartsCount: Object.keys(partToJoint).length,
    namedParts: uniqueParts,
  };
}

const specCache = new Map<string, string>();

export function parseRigMetadata(sourceText: string, name: string): RigMetadata {
  const joints: RigMetadata["joints"] = {};
  const partToJoint: Record<string, string> = {};
  let archetype: RigMetadata["archetype"];

  for (const rawLine of sourceText.split(/\r?\n/)) {
    const line = rawLine.trim();
    const archMatch = line.match(/^#\s*@archetype\s+(biped|quadruped|avian|aquatic|prop|mecha)\b/i);
    if (archMatch) {
      archetype = archMatch[1].toLowerCase() as RigMetadata["archetype"];
      continue;
    }

    const jointMatch = line.match(
      /^#\s*@joint\s+([a-zA-Z0-9_]+)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/,
    );
    if (jointMatch) {
      const [, jointName, xStr, yStr, zStr] = jointMatch;
      const x = Number(xStr);
      const y = Number(yStr);
      const z = Number(zStr);
      joints[jointName] = {
        sculta: [x, y, z],
        three: [x, z, -y],
      };
      continue;
    }

    const bindMatch = line.match(/^#\s*@bind\s+([^\s]+)\s+([a-zA-Z0-9_]+)/);
    if (bindMatch) {
      const [, partName, jointName] = bindMatch;
      partToJoint[partName] = jointName;
    }
  }

  return {
    name,
    archetype,
    source: "source.sculta",
    exportedAt: new Date().toISOString(),
    watertight: false,
    coordinateSystem: {
      sculta: "Z-up, front=-Y, unit=m, floor=z:0",
      three: "Y-up, front=+Z, unit=m, floor=y:0",
      mapping: "(x, y, z)_sculta -> (x, z, -y)_three",
    },
    joints,
    partToJoint,
  };
}

function parseWatertightOutput(output: string): ScultaCompileResult["watertight"] {
  const lines = output
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const parts: WatertightPartReport[] = [];
  let hasFailure = false;

  for (const line of lines) {
    const wtMatch = line.match(/WT=(\w+)/i);
    if (wtMatch) {
      const wt = wtMatch[1];
      const nmMatch = line.match(/NM=(\d+)/i);
      const bMatch = line.match(/\bB=(\d+)/i);
      const ok =
        wt.toLowerCase() === "ok" &&
        (!nmMatch || Number(nmMatch[1]) === 0) &&
        (!bMatch || Number(bMatch[1]) === 0);
      if (!ok) hasFailure = true;
      parts.push({
        line,
        wt,
        nonManifold: nmMatch ? Number(nmMatch[1]) : 0,
        boundary: bMatch ? Number(bMatch[1]) : 0,
        ok,
      });
    }
  }

  return {
    checkedParts: parts.length,
    allWatertight: !hasFailure,
    parts,
  };
}

function parseSceneBounds(output: string): SceneBounds | null {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  let matched = false;

  const regex =
    /bbox=\[\s*(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)\s*\]\.\.\[\s*(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)\s*\]/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(output)) !== null) {
    matched = true;
    minX = Math.min(minX, Number(m[1]));
    minY = Math.min(minY, Number(m[2]));
    minZ = Math.min(minZ, Number(m[3]));
    maxX = Math.max(maxX, Number(m[4]));
    maxY = Math.max(maxY, Number(m[5]));
    maxZ = Math.max(maxZ, Number(m[6]));
  }

  return matched ? { minX, minY, minZ, maxX, maxY, maxZ } : null;
}

function parsePartBounds(output: string): Map<string, SceneBounds> {
  const map = new Map<string, SceneBounds>();
  const lineRe =
    /^-\s+([a-zA-Z0-9_]+):.*?bbox=\[\s*(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)\s*\]\.\.\[\s*(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)\s*\]/;
  for (const raw of output.split(/\r?\n/)) {
    const m = raw.trim().match(lineRe);
    if (!m) continue;
    map.set(m[1], {
      minX: Number(m[2]),
      minY: Number(m[3]),
      minZ: Number(m[4]),
      maxX: Number(m[5]),
      maxY: Number(m[6]),
      maxZ: Number(m[7]),
    });
  }
  return map;
}

export function analyzeGeometryQuality(
  scultaSource: string,
  output: string,
  checkedParts: number,
  jointCount: number,
  bindCount: number,
): ScultaQualityReport {
  const bounds = parseSceneBounds(output);
  const partBounds = parsePartBounds(output);
  const warnings: string[] = [];
  const severeWarnings: string[] = [];

  // Count distinct material names in mat("...") calls
  const matNames = new Set<string>();
  const matRegex = /\bmat\(\s*["']([^"']+)["']/g;
  let mm: RegExpExecArray | null;
  while ((mm = matRegex.exec(scultaSource)) !== null) {
    matNames.add(mm[1]);
  }
  const colorCalls = (scultaSource.match(/\bcolor\(/g) || []).length;
  const distinctMaterials = matNames.size > 0 ? matNames.size : colorCalls > 0 ? 1 : 0;

  if (checkedParts <= 1) {
    const msg =
      "Model exported as only 1 monolithic part. Split into multiple named top-level parts with distinct `| mat(...)` colors/roughness instead of wrapping everything in one `union([...])`.";
    warnings.push(msg);
    severeWarnings.push(msg);
  }

  if (distinctMaterials <= 1) {
    const msg =
      "Model uses 0-1 materials/colors. Add rich multi-material contrast using `| mat(\"name\", color=(r,g,b), roughness=..., metallic=...)` across body, accents, eyes, and details.";
    warnings.push(msg);
    if (checkedParts <= 2) severeWarnings.push(msg);
  }

  if (bounds) {
    if (bounds.minZ > 0.02) {
      const msg = `Model floats above the ground plane (minZ=${bounds.minZ.toFixed(3)}m > 0). Ground feet/base cleanly at z=0 (e.g. align_z0(0.0) or connect a grounded perch/base).`;
      warnings.push(msg);
      severeWarnings.push(msg);
    } else if (bounds.minZ < -0.02) {
      warnings.push(`Model sinks below ground plane (minZ=${bounds.minZ.toFixed(3)}m < 0). Align base to z=0.`);
    }
  }

  // Detect degenerate "disconnected sphere chain" anti-pattern
  const sphereCount = (scultaSource.match(/\bsphere\s*\(/g) || []).length;
  const hasSculptedPrims =
    /\b(revolve|sweep|loft|extrude2d|tube|cone|bezier|nurbs|nurbs_surface|arc_tube|smooth_add|sadd|smooth_cut|scut|smooth_intersect|sintersect|map_surface|hull|ellipsoid|capsule|fillet2d|deform|subsurf|solidify|icosphere)\s*\(/.test(
      scultaSource,
    );
  if (sphereCount >= 10 && !hasSculptedPrims) {
    const msg = `Detected degenerate primitive-sphere stacking (${sphereCount} sphere() calls and 0 sculpted curves/surfaces). Use revolve(), bezier()+sweep(), tube(), cone(), and extrude2d() for smooth organic silhouettes.`;
    warnings.push(msg);
    severeWarnings.push(msg);
  }

  // Detect wings buried inside torso X half-width (e.g. wing max|X| <= torso max|X|)
  let torsoHalfX = 0;
  let torsoName = "";
  for (const [pName, pb] of partBounds.entries()) {
    if (/(torso|body)/i.test(pName) && !/(wing|tail|leg|scale|crest|head)/i.test(pName)) {
      const hx = Math.max(Math.abs(pb.minX), Math.abs(pb.maxX));
      if (hx > torsoHalfX) {
        torsoHalfX = hx;
        torsoName = pName;
      }
    }
  }
  if (torsoHalfX > 0.05) {
    const buriedWings: string[] = [];
    for (const [pName, pb] of partBounds.entries()) {
      if (!/wing/i.test(pName)) continue;
      const wingOuterX = Math.max(Math.abs(pb.minX), Math.abs(pb.maxX));
      if (wingOuterX <= torsoHalfX * 1.03) {
        buriedWings.push(`${pName} (max|X|=${wingOuterX.toFixed(3)}m <= ${torsoName} half-width ${torsoHalfX.toFixed(3)}m)`);
      }
    }
    if (buriedWings.length > 0) {
      const msg = `Wing geometry is swallowed inside the torso silhouette: ${buriedWings.slice(0, 4).join(", ")}. Move wing outer X beyond ±${(torsoHalfX + 0.03).toFixed(3)}m so wings read clearly in Front, Side, and Back views.`;
      warnings.push(msg);
      severeWarnings.push(msg);
    }
  }

  // Detect excessive repetitive `inst(..., at=[...])` micro-texture tile grids (e.g. 12-35 floating chest scales)
  const instAtRe = /([^\n;]*\binst\s*\([^;]*?\bat\s*=\s*\[([^\]]+)\])/g;
  let im: RegExpExecArray | null;
  let flaggedMicroGrid = false;
  while ((im = instAtRe.exec(scultaSource)) !== null) {
    const stmt = im[1];
    const tupleCount = (im[2].match(/\([^)]+\)/g) || []).length;
    const isOrganicTextureGrid = /(scale|feather|plume|fur|tile|spike|chest|breast|tuft)/i.test(stmt);
    if (tupleCount >= 16 || (isOrganicTextureGrid && tupleCount >= 10)) {
      const msg = `Detected repetitive micro-texture grid via inst() with ${tupleCount} instances. NEVER fake fur/feather surface texture with repetitive inst() scale grids (causes floating washboard artifacts) — use smooth sculpted shells, smooth_add/map_surface reliefs, and vcolor(ao=0.28) gradients instead.`;
      warnings.push(msg);
      severeWarnings.push(msg);
      flaggedMicroGrid = true;
      break;
    }
  }
  if (!flaggedMicroGrid) {
    const organicPartPrefixCounts = new Map<string, number>();
    for (const pName of partBounds.keys()) {
      const m = pName.match(/^([a-zA-Z_]*?(?:scale|feather|plume|fur|tile|tuft)[a-zA-Z_]*?)[_-]?\d+$/i);
      if (m) {
        const key = m[1].toLowerCase();
        organicPartPrefixCounts.set(key, (organicPartPrefixCounts.get(key) ?? 0) + 1);
      }
    }
    for (const [prefix, count] of organicPartPrefixCounts.entries()) {
      if (count >= 10) {
        const msg = `Detected ${count} repetitive micro-scale parts ("${prefix}_*") faking surface texture. Delete tiny floating scale grids and represent plumage with smooth sculpted shells, map_surface reliefs, and vcolor(ao=0.28) gradients instead.`;
        warnings.push(msg);
        severeWarnings.push(msg);
        break;
      }
    }
  }

  if (checkedParts >= 4 && (jointCount === 0 || bindCount === 0)) {
    warnings.push(
      `No rig metadata found (joints=${jointCount}, binds=${bindCount}). Add # @joint <name> <x> <y> <z> and # @bind <part> <joint> headers (e.g., hips, chest, head, left_shoulder/right_shoulder, left_ear/right_ear, tail, left_hip/right_hip) and keep left/right movable limbs or wings as separate parts (do NOT merge movable wings/arms/ears/legs with mirror("x")) so WebGL actions animate cleanly.`,
    );
  }

  // Concise BBox summary for key structural parts (fed into VLM critic & Pi refine so fixes use exact coordinates)
  const partBoundsSummary: string[] = [];
  for (const [pName, pb] of partBounds.entries()) {
    if (partBoundsSummary.length >= 14) break;
    partBoundsSummary.push(
      `${pName}: X[${pb.minX.toFixed(2)}..${pb.maxX.toFixed(2)}] Y[${pb.minY.toFixed(2)}..${pb.maxY.toFixed(2)}] Z[${pb.minZ.toFixed(2)}..${pb.maxZ.toFixed(2)}]`,
    );
  }

  return {
    bounds,
    partCount: checkedParts,
    distinctMaterials,
    ...(partBoundsSummary.length > 0 ? { partBoundsSummary } : {}),
    warnings,
    severeWarnings,
  };
}

function runCommandAsync(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: 127, stdout, stderr: `${stderr}\n${err.message}`.trim() });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        resolve({ code: 124, stdout, stderr: `${stderr}\nSculta command timed out after ${timeoutMs}ms`.trim() });
      } else {
        resolve({ code: code ?? 1, stdout, stderr });
      }
    });
  });
}

async function runScultaCli(
  scultaBin: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
): Promise<{ code: number; stdout: string; stderr: string }> {
  let proc = await runCommandAsync(scultaBin, args, cwd, timeoutMs);
  if (proc.code === 127) {
    proc = await runCommandAsync("npx", ["-y", "sculta-3d", ...args], cwd, timeoutMs);
  }
  return proc;
}

/**
 * Fetch and cache an official `sculta-3d spec [topic]` documentation snippet.
 * Safe read-only helper so sandboxed Pi sessions never need `bash`.
 */
export type ScultaSpecTopic =
  | "main"
  | "curves"
  | "scene"
  | "deform"
  | "uv"
  | "remesh"
  | "patterns"
  | "stdlib"
  | "limits";

export async function getScultaSpecTopic(
  scultaBin: string,
  topic: ScultaSpecTopic = "main",
): Promise<string> {
  const cacheKey = `${scultaBin}:${topic}`;
  const cached = specCache.get(cacheKey);
  if (cached) return cached;

  const args = topic === "main" ? ["spec"] : ["spec", topic];
  const proc = await runScultaCli(scultaBin, args, process.cwd(), 15000);
  const text = (proc.stdout || proc.stderr || "").trim();
  if (proc.code === 0 && text) {
    specCache.set(cacheKey, text);
  }
  return text || `Failed to load sculta-3d spec (${topic}).`;
}

/**
 * Fetch and cache the essential Sculta-Pipe 0.5.1 syntax bundle (core + curves + deform/sculpt + patterns + scene)
 * to pre-inject into headless Pi 3D modeling prompts.
 */
export async function getScultaSpecBundle(scultaBin: string): Promise<string> {
  const [mainSpec, curvesSpec, deformSpec, patternsSpec, sceneSpec] = await Promise.all([
    getScultaSpecTopic(scultaBin, "main"),
    getScultaSpecTopic(scultaBin, "curves"),
    getScultaSpecTopic(scultaBin, "deform"),
    getScultaSpecTopic(scultaBin, "patterns"),
    getScultaSpecTopic(scultaBin, "scene"),
  ]);

  return [
    "### Sculta-Pipe 0.5.1 Core Spec",
    mainSpec,
    "",
    "### Sculta-Pipe Curves, 2D Booleans & Variable-Scale Sweeps",
    curvesSpec,
    "",
    "### Sculta-Pipe Sculpting, SDF Smooth Booleans (`smooth_add`/`smooth_cut`), `map_surface` & Deform",
    deformSpec,
    "",
    "### Sculta-Pipe Complex Modeling Patterns",
    patternsSpec,
    "",
    "### Sculta-Pipe Multi-Part Scene, Contracts & Instancing",
    sceneSpec,
  ].join("\n");
}

/**
 * Render a dedicated orthographic Back View (`preview_back.png`) via Sculta CLI
 * so independent VLM consistency audits can actually see rear features (tail, backpack, cape, hair back)
 * instead of guessing from the F/R/T/ISO quad preview.
 */
export async function renderScultaBackView(options: {
  jobDir: string;
  scultaBin: string;
  size?: number;
  timeoutMs?: number;
}): Promise<string | undefined> {
  const { jobDir, scultaBin, size = 512, timeoutMs = 20000 } = options;
  const sourcePath = path.join(jobDir, "source.sculta");
  if (!fs.existsSync(sourcePath)) return undefined;
  const backPath = path.join(jobDir, "preview_back.png");
  const args = [
    "render",
    "--scene",
    "--no-strict",
    "--view",
    "back",
    "--size",
    String(size),
    "--out",
    backPath,
    sourcePath,
  ];
  const proc = await runScultaCli(scultaBin, args, jobDir, timeoutMs);
  if (proc.code === 0 && fs.existsSync(backPath) && fs.statSync(backPath).size > 64) {
    return backPath;
  }
  return undefined;
}

/**
 * Render an orthographic 3-view SVG blueprint (`blueprint.svg`) lazily on demand
 * so iterative modeling builds don't waste CPU/disk emitting multi-megabyte SVGs every compile.
 */
export async function renderScultaBlueprintSvg(options: {
  jobDir: string;
  scultaBin: string;
  timeoutMs?: number;
}): Promise<string | undefined> {
  const { jobDir, scultaBin, timeoutMs = 25000 } = options;
  const sourcePath = path.join(jobDir, "source.sculta");
  if (!fs.existsSync(sourcePath)) return undefined;
  const svgPath = path.join(jobDir, "blueprint.svg");
  const args = ["draw", "--scene", "--no-strict", "--out", svgPath, sourcePath];
  const proc = await runScultaCli(scultaBin, args, jobDir, timeoutMs);
  if (proc.code === 0 && fs.existsSync(svgPath) && fs.statSync(svgPath).size > 64) {
    return svgPath;
  }
  return undefined;
}

/**
 * Compile a `.sculta` source string inside an isolated job directory.
 * Produces `source.sculta`, `model.glb`, `preview.png`, `preview_back.png`, and `rig.json`.
 * (`blueprint.svg` is lazily generated on download unless `includeBlueprint: true`).
 */
export async function compileScultaInJobDir(options: {
  jobDir: string;
  jobName: string;
  scultaSource: string;
  scultaBin: string;
  previewSize?: number;
  timeoutMs?: number;
  skipRigQa?: boolean;
  includeBlueprint?: boolean;
}): Promise<ScultaCompileResult> {
  const {
    jobDir,
    jobName,
    scultaSource,
    scultaBin,
    previewSize = 1024,
    timeoutMs = 45000,
    skipRigQa = false,
    includeBlueprint = false,
  } = options;

  fs.mkdirSync(jobDir, { recursive: true });
  const sourcePath = path.join(jobDir, "source.sculta");
  const glbPath = path.join(jobDir, "model.glb");
  const pngPath = path.join(jobDir, "preview.png");
  const svgPath = path.join(jobDir, "blueprint.svg");
  const rigPath = path.join(jobDir, "rig.json");

  fs.writeFileSync(sourcePath, scultaSource, "utf8");

  const evalArgs = [
    "eval",
    "--scene",
    "--strict",
    "--out",
    glbPath,
    "--render",
    pngPath,
    "--size",
    String(previewSize),
    "--view",
    "quad",
    ...(includeBlueprint ? ["--draw", svgPath] : []),
    sourcePath,
  ];

  const startedAt = Date.now();
  const proc = await runScultaCli(scultaBin, evalArgs, jobDir, timeoutMs);
  const elapsedMs = Date.now() - startedAt;

  const combined = [proc.stdout, proc.stderr].filter(Boolean).join("\n");
  const watertight = parseWatertightOutput(combined);
  const rigMeta = parseRigMetadata(scultaSource, jobName);
  const jointCount = Object.keys(rigMeta.joints).length;
  const bindCount = Object.keys(rigMeta.partToJoint).length;
  const quality = analyzeGeometryQuality(scultaSource, combined, watertight.checkedParts, jointCount, bindCount);

  // Run deterministic Action Rigging Self-QA (validates joints, @bind coverage, L/R symmetry, bbox pivots & cranial cohesion)
  const rigQa: RigQaReport = skipRigQa
    ? {
        ok: true,
        score: 100,
        archetype: rigMeta.archetype || "biped",
        jointCount,
        totalParts: watertight.checkedParts,
        boundParts: bindCount,
        unboundParts: [],
        checks: [
          {
            id: "kitbash_addons",
            label: "Kitbash 配件模式",
            status: "pass",
            detail: "配件合并至外部底模，跳过全角色骨架门禁",
          },
        ],
        warnings: [],
        severeWarnings: [],
        autoFixHints: [],
      }
    : runRigQaValidation({
        scultaSource,
        rig: rigMeta,
        stdout: proc.stdout,
        sceneBounds: quality.bounds,
      });

  if (!skipRigQa) {
    quality.warnings.push(...rigQa.warnings);
    quality.severeWarnings.push(...rigQa.severeWarnings);
  }

  const outputsReady =
    fs.existsSync(glbPath) &&
    fs.statSync(glbPath).size > 0 &&
    fs.existsSync(pngPath) &&
    fs.statSync(pngPath).size > 0 &&
    (!includeBlueprint || (fs.existsSync(svgPath) && fs.statSync(svgPath).size > 0));

  const ok = proc.code === 0 && watertight.allWatertight && outputsReady;

  let previewBackPng: string | undefined;
  if (ok) {
    try {
      previewBackPng = await renderScultaBackView({
        jobDir,
        scultaBin,
        size: Math.min(512, previewSize),
        timeoutMs: Math.min(20000, timeoutMs),
      });
    } catch {
      previewBackPng = undefined;
    }
  }

  rigMeta.watertight = ok;
  rigMeta.sceneBounds = quality.bounds;
  if (quality.partBoundsSummary && quality.partBoundsSummary.length > 0) {
    rigMeta.partBoundsSummary = quality.partBoundsSummary;
  }
  rigMeta.rigQa = rigQa;
  fs.writeFileSync(rigPath, `${JSON.stringify(rigMeta, null, 2)}\n`, "utf8");

  return {
    ok,
    exitCode: proc.code,
    elapsedMs,
    jointCount,
    watertight,
    quality,
    rigQa,
    files: {
      sourceSculta: sourcePath,
      modelGlb: glbPath,
      previewPng: pngPath,
      ...(previewBackPng ? { previewBackPng } : {}),
      ...(includeBlueprint && fs.existsSync(svgPath) ? { blueprintSvg: svgPath } : {}),
      rigJson: rigPath,
    },
    stdout: proc.stdout.trim(),
    stderr: proc.stderr.trim(),
  };
}
