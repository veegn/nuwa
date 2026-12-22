/**
 * Deterministic Action Rigging Self-QA Validator (Backend Pipeline Gate)
 *
 * Inspects parsed `# @archetype`, `# @joint`, `# @bind` metadata against the ACTUAL
 * compiled 3D per-part bounding boxes and instance names from `sculta-3d eval`.
 * Catches:
 *   1. Missing essential joints for the detected archetype
 *   2. Invalid / undeclared joint references or orphaned `# @bind` entries
 *   3. Unbound parts (floating hats/eyes/scarves/wings during animation)
 *   4. Swapped Left/Right X-axis signs or asymmetric joint heights
 *   5. Mirror-merged movable limbs/wings/ears (cannot animate independently)
 *   6. Out-of-bounds / displaced joint pivots (gives exact bbox-derived XYZ fix!)
 *   7. Facial/cranial accessories misbound to hips/chest (detachment on head nod/bow)
 *   8. Kinematic hierarchy order errors (e.g. head below chest, wrist inside shoulder)
 */

import type { RigMetadata, SceneBounds } from "./scultaCompiler.js";

export type RigArchetype = "biped" | "quadruped" | "avian" | "aquatic" | "prop" | "mecha";

export interface PartBoundsEntry {
  name: string;
  bbox: SceneBounds;
}

export interface RigQaCheckItem {
  id: string;
  label: string;
  status: "pass" | "warn" | "fail";
  detail: string;
}

export interface RigQaReport {
  ok: boolean;
  score: number;
  archetype: RigArchetype;
  jointCount: number;
  totalParts: number;
  boundParts: number;
  unboundParts: string[];
  isolatedParts?: string[];
  checks: RigQaCheckItem[];
  warnings: string[];
  severeWarnings: string[];
  autoFixHints: string[];
}

export const VALID_AUTORIG_JOINTS = new Set<string>([
  "hips",
  "chest",
  "head",
  "left_ear",
  "right_ear",
  "left_shoulder",
  "left_elbow",
  "left_wrist",
  "right_shoulder",
  "right_elbow",
  "right_wrist",
  "left_hip",
  "left_knee",
  "left_ankle",
  "right_hip",
  "right_knee",
  "right_ankle",
  "front_left_leg",
  "front_right_leg",
  "rear_left_leg",
  "rear_right_leg",
  "tail",
]);

const ESSENTIAL_JOINTS_BY_ARCHETYPE: Record<RigArchetype, string[]> = {
  biped: ["hips", "chest", "head", "left_shoulder", "right_shoulder", "left_hip", "right_hip"],
  mecha: ["hips", "chest", "head", "left_shoulder", "right_shoulder", "left_hip", "right_hip"],
  quadruped: [
    "hips",
    "chest",
    "head",
    "front_left_leg",
    "front_right_leg",
    "rear_left_leg",
    "rear_right_leg",
    "tail",
  ],
  avian: ["hips", "chest", "head", "left_shoulder", "right_shoulder", "tail"],
  aquatic: ["hips", "chest", "head", "left_shoulder", "right_shoulder", "tail"],
  prop: ["hips", "chest"],
};

const SYMMETRY_JOINT_PAIRS: Array<[string, string]> = [
  ["left_ear", "right_ear"],
  ["left_shoulder", "right_shoulder"],
  ["left_elbow", "right_elbow"],
  ["left_wrist", "right_wrist"],
  ["left_hip", "right_hip"],
  ["left_knee", "right_knee"],
  ["left_ankle", "right_ankle"],
  ["front_left_leg", "front_right_leg"],
  ["rear_left_leg", "rear_right_leg"],
];

const CRANIAL_PART_RE =
  /(eye|pupil|catch|nose|snout|muzzle|beak|bill|mouth|blush|cheek|brow|hat|beret|crown|crest|helmet|glasses|goggle|horn|antler)/i;

const MOVABLE_LIMB_RE =
  /(?:^|_)(wing|arm|upper_arm|forearm|hand|ear|leg|thigh|shin|foot|paw|fin|talon)(?:$|_|\d)/i;

/**
 * Parse per-part bounding boxes and instance names directly from `sculta-3d eval --scene` stdout.
 */
export function parseCompiledPartInventory(stdout: string): {
  parts: PartBoundsEntry[];
  instances: string[];
} {
  const parts: PartBoundsEntry[] = [];
  const instances: string[] = [];

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    const partMatch = line.match(
      /^-\s+([^\s:]+):.*bbox=\[\s*(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)\s*\]\.\.\[\s*(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)\s*\]/,
    );
    if (partMatch) {
      parts.push({
        name: partMatch[1],
        bbox: {
          minX: Number(partMatch[2]),
          minY: Number(partMatch[3]),
          minZ: Number(partMatch[4]),
          maxX: Number(partMatch[5]),
          maxY: Number(partMatch[6]),
          maxZ: Number(partMatch[7]),
        },
      });
      continue;
    }

    const instLine = line.match(/^instances:\s*\d+\s*\([^:]+:\s*([^)]+)\)/);
    if (instLine) {
      for (const item of instLine[1].split(",")) {
        const m = item.trim().match(/^([^\s]+)\s+x\d+/);
        if (m) instances.push(m[1]);
      }
    }
  }

  return { parts, instances };
}

function suggestJointForPart(partName: string, archetype: RigArchetype): string {
  const n = partName.toLowerCase();
  if (archetype === "prop") {
    if (/(base|plinth|pedestal|stand|foot|ground|floor)/.test(n)) return "hips";
    return "chest";
  }
  const isLeft = /(^|_)left($|_)|^l_|_l$|left_/.test(n);
  const isRight = /(^|_)right($|_)|^r_|_r$|right_/.test(n);

  if (n.includes("ear")) {
    if (archetype === "quadruped") {
      if (isLeft) return "left_ear";
      if (isRight) return "right_ear";
    }
    return "head";
  }
  if (CRANIAL_PART_RE.test(n) || n.includes("head") || n.includes("neck") || n.includes("visor") || n.includes("antenna")) {
    return "head";
  }
  if (n.includes("tail") || n.includes("fluke")) return "tail";
  if (n.includes("wing") || n.includes("fin")) {
    if (isLeft) return "left_shoulder";
    if (isRight) return "right_shoulder";
    return "chest";
  }
  if (/(front|fore).*(leg|paw)/.test(n)) return isRight ? "front_right_leg" : "front_left_leg";
  if (/(rear|back|hind).*(leg|paw)/.test(n)) return isRight ? "rear_right_leg" : "rear_left_leg";
  if (n.includes("hand")) return isRight ? "right_wrist" : "left_wrist";
  if (n.includes("forearm")) return isRight ? "right_elbow" : "left_elbow";
  if (n.includes("upper_arm") || n.includes("arm")) return isRight ? "right_shoulder" : "left_shoulder";
  if (n.includes("foot") || n.includes("boot") || n.includes("shoe")) return isRight ? "right_ankle" : "left_ankle";
  if (n.includes("shin") || n.includes("calf")) return isRight ? "right_knee" : "left_knee";
  if (n.includes("thigh") || n.includes("leg")) return isRight ? "right_hip" : "left_hip";
  if (n.includes("hips") || n.includes("pelvis") || n.includes("base") || n.includes("perch") || n.includes("rock")) {
    return "hips";
  }
  return "chest";
}

function inferArchetypeFromRig(rig: RigMetadata, allPartNames: string[]): RigArchetype {
  if (rig.archetype) return rig.archetype;
  const jointNames = Object.keys(rig.joints);
  if (jointNames.some((j) => j.startsWith("front_") || j.startsWith("rear_"))) return "quadruped";
  const joined = allPartNames.join(" ").toLowerCase();
  if (/(wing|beak|talon|crest)/.test(joined)) return "avian";
  if (/(fluke|dorsal|rostrum|fin)/.test(joined)) return "aquatic";
  return "biped";
}

function distPointToBox(p: [number, number, number], b: SceneBounds): number {
  const dx = Math.max(b.minX - p[0], 0, p[0] - b.maxX);
  const dy = Math.max(b.minY - p[1], 0, p[1] - b.maxY);
  const dz = Math.max(b.minZ - p[2], 0, p[2] - b.maxZ);
  return Math.hypot(dx, dy, dz);
}

function distBoxToBox(a: SceneBounds, b: SceneBounds): number {
  const dx = Math.max(a.minX - b.maxX, b.minX - a.maxX, 0);
  const dy = Math.max(a.minY - b.maxY, b.minY - a.maxY, 0);
  const dz = Math.max(a.minZ - b.maxZ, b.minZ - a.maxZ, 0);
  return Math.hypot(dx, dy, dz);
}

const INTENTIONAL_FLOATING_RE = /(halo|aura|orbit_fx|spark|particle|magic_fx|ring_fx)/i;

/**
 * Spatial connectivity analysis via bounding-box adjacency graph (BFS from grounded/largest component).
 * Detects unintended floating disconnected parts so they are caught before WebGL/video rendering.
 */
export function analyzePartConnectivity(
  parts: PartBoundsEntry[],
  gapThresholdMeters = 0.035,
): {
  componentCount: number;
  isolatedParts: Array<{ name: string; nearestGapMeters: number }>;
} {
  if (parts.length <= 1) {
    return { componentCount: parts.length, isolatedParts: [] };
  }

  const n = parts.length;
  const adj: number[][] = Array.from({ length: n }, () => []);
  const minNeighborDist: number[] = Array(n).fill(Infinity);

  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const d = distBoxToBox(parts[i].bbox, parts[j].bbox);
      if (d < minNeighborDist[i]) minNeighborDist[i] = d;
      if (d < minNeighborDist[j]) minNeighborDist[j] = d;
      if (d <= gapThresholdMeters) {
        adj[i].push(j);
        adj[j].push(i);
      }
    }
  }

  const visited = new Array<boolean>(n).fill(false);
  const components: number[][] = [];
  for (let i = 0; i < n; i++) {
    if (visited[i]) continue;
    const comp: number[] = [];
    const queue = [i];
    visited[i] = true;
    while (queue.length > 0) {
      const u = queue.shift()!;
      comp.push(u);
      for (const v of adj[u]) {
        if (!visited[v]) {
          visited[v] = true;
          queue.push(v);
        }
      }
    }
    components.push(comp);
  }

  if (components.length <= 1) {
    return { componentCount: 1, isolatedParts: [] };
  }

  // Primary component: prefer the largest component (breaking ties by lowest minZ / groundedness)
  let primaryIdx = 0;
  let bestScore = -Infinity;
  for (let c = 0; c < components.length; c++) {
    const comp = components[c];
    const minZ = Math.min(...comp.map((idx) => parts[idx].bbox.minZ));
    const groundedBonus = minZ <= 0.05 ? 2 : 0;
    const score = comp.length + groundedBonus;
    if (score > bestScore) {
      bestScore = score;
      primaryIdx = c;
    }
  }

  const isolatedParts: Array<{ name: string; nearestGapMeters: number }> = [];
  for (let c = 0; c < components.length; c++) {
    if (c === primaryIdx) continue;
    for (const idx of components[c]) {
      const p = parts[idx];
      if (INTENTIONAL_FLOATING_RE.test(p.name)) continue;
      // Compute shortest gap from this part to the primary component
      let gapToPrimary = Infinity;
      for (const pIdx of components[primaryIdx]) {
        const d = distBoxToBox(p.bbox, parts[pIdx].bbox);
        if (d < gapToPrimary) gapToPrimary = d;
      }
      isolatedParts.push({
        name: p.name,
        nearestGapMeters: Number((Number.isFinite(gapToPrimary) ? gapToPrimary : minNeighborDist[idx]).toFixed(3)),
      });
    }
  }

  return {
    componentCount: components.length,
    isolatedParts,
  };
}

function unionBoxes(boxes: SceneBounds[]): SceneBounds {
  return {
    minX: Math.min(...boxes.map((b) => b.minX)),
    minY: Math.min(...boxes.map((b) => b.minY)),
    minZ: Math.min(...boxes.map((b) => b.minZ)),
    maxX: Math.max(...boxes.map((b) => b.maxX)),
    maxY: Math.max(...boxes.map((b) => b.maxY)),
    maxZ: Math.max(...boxes.map((b) => b.maxZ)),
  };
}

/**
 * Run full deterministic Action Rigging Self-QA on compiled Sculta geometry & rig metadata.
 */
export function runRigQaValidation(options: {
  scultaSource: string;
  rig: RigMetadata;
  stdout: string;
  sceneBounds: SceneBounds | null;
}): RigQaReport {
  const { scultaSource, rig, stdout, sceneBounds } = options;
  const { parts, instances } = parseCompiledPartInventory(stdout);
  const partMap = new Map<string, SceneBounds>(parts.map((p) => [p.name, p.bbox]));
  const allCompiledNames = [...new Set([...parts.map((p) => p.name), ...instances])];
  const archetype = inferArchetypeFromRig(rig, allCompiledNames);

  const checks: RigQaCheckItem[] = [];
  const warnings: string[] = [];
  const severeWarnings: string[] = [];
  const autoFixHints: string[] = [];
  let penalty = 0;

  const declaredJoints = Object.keys(rig.joints);
  const bindEntries = Object.entries(rig.partToJoint);

  // Skip strict character rig checks on simple non-character static props (< 4 parts and 0 joints)
  const isStaticSmallProp = allCompiledNames.length <= 3 && declaredJoints.length === 0;
  if (isStaticSmallProp) {
    return {
      ok: true,
      score: 100,
      archetype,
      jointCount: 0,
      totalParts: allCompiledNames.length,
      boundParts: 0,
      unboundParts: [],
      checks: [
        {
          id: "static_prop",
          label: "静态道具模式",
          status: "pass",
          detail: `小型静态资产（${allCompiledNames.length} 部件），无需骨骼绑定`,
        },
      ],
      warnings: [],
      severeWarnings: [],
      autoFixHints: [],
    };
  }

  // ---- Check 1: Archetype & Essential Joints ----
  const essential = ESSENTIAL_JOINTS_BY_ARCHETYPE[archetype];
  const missingEssential = essential.filter((j) => !rig.joints[j]);
  if (declaredJoints.length === 0) {
    const msg = `Rig QA: Missing all \`# @joint\` definitions for ${archetype} character (${allCompiledNames.length} parts).`;
    checks.push({ id: "essential_joints", label: "核心骨骼完整性", status: "fail", detail: msg });
    warnings.push(msg);
    severeWarnings.push(msg);
    penalty += 35;
  } else if (missingEssential.length > 0) {
    const msg = `Rig QA: Missing essential ${archetype} joints: ${missingEssential.join(", ")}.`;
    const isSevere = missingEssential.includes("hips") || missingEssential.includes("head") || missingEssential.length >= 3;
    checks.push({
      id: "essential_joints",
      label: "核心骨骼完整性",
      status: isSevere ? "fail" : "warn",
      detail: `缺少关键关节：${missingEssential.join(", ")}`,
    });
    warnings.push(msg);
    if (isSevere) severeWarnings.push(msg);
    penalty += isSevere ? 20 : 10;
  } else {
    checks.push({
      id: "essential_joints",
      label: "核心骨骼完整性",
      status: "pass",
      detail: `${archetype.toUpperCase()} 核心关节齐全 (${declaredJoints.length} 个关节)`,
    });
  }

  // ---- Check 2: Valid Joint Names & Orphaned `@bind` Integrity ----
  const invalidJointNames = declaredJoints.filter((j) => !VALID_AUTORIG_JOINTS.has(j));
  const badBindTargets = bindEntries.filter(
    ([, j]) => !VALID_AUTORIG_JOINTS.has(j) || (declaredJoints.length > 0 && !rig.joints[j]),
  );
  const compiledNameSet = new Set(allCompiledNames);
  const orphanedBinds =
    allCompiledNames.length > 0 ? bindEntries.filter(([p]) => !compiledNameSet.has(p)).map(([p]) => p) : [];

  if (invalidJointNames.length > 0 || badBindTargets.length > 0) {
    const detail = [
      invalidJointNames.length ? `无效关节名: ${invalidJointNames.join(", ")}` : "",
      badBindTargets.length
        ? `绑定指向未声明关节: ${badBindTargets.map(([p, j]) => `${p}->${j}`).join(", ")}`
        : "",
    ]
      .filter(Boolean)
      .join("；");
    const msg = `Rig QA: Invalid joint/bind contract (${detail}).`;
    checks.push({ id: "bind_integrity", label: "绑定契约有效性", status: "fail", detail });
    warnings.push(msg);
    severeWarnings.push(msg);
    penalty += 20;
  } else if (orphanedBinds.length > 0) {
    const msg = `Rig QA: Orphaned # @bind entries not matching any compiled part: ${orphanedBinds.slice(0, 6).join(", ")}.`;
    checks.push({
      id: "bind_integrity",
      label: "绑定契约有效性",
      status: "warn",
      detail: `存在孤立 @bind：${orphanedBinds.slice(0, 4).join(", ")}`,
    });
    warnings.push(msg);
    penalty += 6;
  } else {
    checks.push({
      id: "bind_integrity",
      label: "绑定契约有效性",
      status: "pass",
      detail: `全部 ${bindEntries.length} 条 @bind 均指向有效已声明关节`,
    });
  }

  // ---- Check 3: Unbound Part Coverage ----
  const unboundParts = allCompiledNames.filter((name) => !rig.partToJoint[name]);
  const boundPartsCount = allCompiledNames.length - unboundParts.length;
  if (unboundParts.length > 0) {
    const hints = unboundParts
      .slice(0, 8)
      .map((p) => `# @bind ${p} ${suggestJointForPart(p, archetype)}`);
    autoFixHints.push(...hints);
    const hasCriticalUnbound = unboundParts.some((p) => CRANIAL_PART_RE.test(p) || MOVABLE_LIMB_RE.test(p));
    const msg = `Rig QA: ${unboundParts.length} compiled part(s) have no # @bind mapping (${unboundParts.slice(0, 6).join(", ")}). Add: ${hints.slice(0, 4).join(" | ")}`;
    checks.push({
      id: "part_coverage",
      label: "部件绑定覆盖率",
      status: hasCriticalUnbound || unboundParts.length >= 3 ? "fail" : "warn",
      detail: `${boundPartsCount}/${allCompiledNames.length} 已绑定；未绑定：${unboundParts.slice(0, 4).join(", ")}`,
    });
    warnings.push(msg);
    if (hasCriticalUnbound || unboundParts.length >= 3) severeWarnings.push(msg);
    penalty += Math.min(25, unboundParts.length * 6);
  } else {
    checks.push({
      id: "part_coverage",
      label: "部件绑定覆盖率",
      status: "pass",
      detail: `${boundPartsCount}/${allCompiledNames.length} 部件 100% 绑定`,
    });
  }

  // ---- Check 4: Left/Right Symmetry Sign & Mirror-Merged Movable Limb Detection ----
  const symmetryErrors: string[] = [];
  for (const [lName, rName] of SYMMETRY_JOINT_PAIRS) {
    const l = rig.joints[lName]?.sculta;
    const r = rig.joints[rName]?.sculta;
    if (l && l[0] >= 0) {
      symmetryErrors.push(`${lName} has X=${l[0].toFixed(3)} (must be < 0 on left side)`);
    }
    if (r && r[0] <= 0) {
      symmetryErrors.push(`${rName} has X=${r[0].toFixed(3)} (must be > 0 on right side)`);
    }
    if (l && r && Math.abs(l[2] - r[2]) > 0.08) {
      symmetryErrors.push(`${lName}/${rName} Z mismatch (${l[2].toFixed(3)} vs ${r[2].toFixed(3)})`);
    }
  }

  // Detect mirror-merged movable limb/wing/ear spanning both -X and +X (skip for static `prop` archetype)
  const mirroredLimbParts: string[] = [];
  if (archetype !== "prop") {
    for (const { name, bbox } of parts) {
      if (MOVABLE_LIMB_RE.test(name) && !name.toLowerCase().includes("tail")) {
        if (bbox.minX < -0.14 && bbox.maxX > 0.14) {
          mirroredLimbParts.push(name);
        }
      }
    }
  }
  if (mirroredLimbParts.length > 0) {
    symmetryErrors.push(
      `Movable limb/wing/ear part(s) span both -X and +X (${mirroredLimbParts.join(", ")}): split into separate left_* and right_* parts instead of mirror("x")`,
    );
  }

  if (symmetryErrors.length > 0) {
    const msg = `Rig QA: Left/Right symmetry issue — ${symmetryErrors.join("; ")}.`;
    checks.push({
      id: "lr_symmetry",
      label: "左右对称与分体校验",
      status: "fail",
      detail: symmetryErrors[0],
    });
    warnings.push(msg);
    severeWarnings.push(msg);
    penalty += 20;
  } else {
    checks.push({
      id: "lr_symmetry",
      label: "左右对称与分体校验",
      status: "pass",
      detail: "左(-X)/右(+X) 关节符号与可动分体全部合规",
    });
  }

  // ---- Check 5: Joint Pivot Placement vs. Compiled Part BBox ----
  const displacedJoints: string[] = [];
  const jointToBoxes = new Map<string, SceneBounds[]>();
  for (const [partName, jointName] of bindEntries) {
    const b = partMap.get(partName);
    if (!b) continue;
    const list = jointToBoxes.get(jointName) || [];
    list.push(b);
    jointToBoxes.set(jointName, list);
  }

  for (const [jointName, entry] of Object.entries(rig.joints)) {
    const p = entry.sculta;
    if (sceneBounds) {
      const distScene = distPointToBox(p, sceneBounds);
      if (distScene > 0.16) {
        displacedJoints.push(`${jointName} is ${distScene.toFixed(2)}m outside model bounds`);
        continue;
      }
    }
    const boxes = jointToBoxes.get(jointName);
    if (boxes && boxes.length > 0) {
      const combined = unionBoxes(boxes);
      const dist = distPointToBox(p, combined);
      if (dist > 0.22) {
        const cx = ((combined.minX + combined.maxX) / 2).toFixed(3);
        const cy = ((combined.minY + combined.maxY) / 2).toFixed(3);
        const cz = (combined.minZ + (combined.maxZ - combined.minZ) * 0.25).toFixed(3);
        displacedJoints.push(
          `${jointName} (${p.map((v) => v.toFixed(2)).join(",")}) is ${dist.toFixed(2)}m away from its bound parts (recommended: # @joint ${jointName} ${cx} ${cy} ${cz})`,
        );
        autoFixHints.push(`# @joint ${jointName} ${cx} ${cy} ${cz}`);
      }
    }
  }

  if (displacedJoints.length > 0) {
    const msg = `Rig QA: Displaced joint pivot(s) — ${displacedJoints.slice(0, 3).join("; ")}.`;
    checks.push({
      id: "joint_pivots",
      label: "关节点位几何贴合度",
      status: "fail",
      detail: displacedJoints[0],
    });
    warnings.push(msg);
    severeWarnings.push(msg);
    penalty += 18;
  } else {
    checks.push({
      id: "joint_pivots",
      label: "关节点位几何贴合度",
      status: "pass",
      detail: "所有关节枢轴均贴合所属几何部件包围盒",
    });
  }

  // ---- Check 6: Facial / Cranial Cohesion (Zero Detached Eyes/Hat on Head Nod) ----
  const misboundCranial: string[] = [];
  if (archetype !== "prop") {
    for (const [partName, jointName] of bindEntries) {
      if (CRANIAL_PART_RE.test(partName) && jointName !== "head") {
        misboundCranial.push(`${partName} -> ${jointName} (should be head)`);
        autoFixHints.push(`# @bind ${partName} head`);
      }
    }
  }

  if (misboundCranial.length > 0) {
    const msg = `Rig QA: Facial/head accessory misbound (will detach during Idle/Bow head nod): ${misboundCranial.join(", ")}.`;
    checks.push({
      id: "cranial_cohesion",
      label: "头面部五官凝聚度",
      status: "fail",
      detail: misboundCranial.slice(0, 2).join("；"),
    });
    warnings.push(msg);
    severeWarnings.push(msg);
    penalty += 15;
  } else {
    checks.push({
      id: "cranial_cohesion",
      label: "头面部五官凝聚度",
      status: "pass",
      detail: "眼/鼻/嘴/帽等头面部部件全部统一跟随 head 关节",
    });
  }

  // ---- Check 7: Kinematic Spine & Limb Order ----
  const hierarchyIssues: string[] = [];
  const hipsP = rig.joints.hips?.sculta;
  const chestP = rig.joints.chest?.sculta;
  const headP = rig.joints.head?.sculta;

  if ((archetype === "biped" || archetype === "mecha") && hipsP && chestP && headP) {
    if (chestP[2] <= hipsP[2]) hierarchyIssues.push(`${archetype} chest.z must be above hips.z`);
    if (headP[2] <= chestP[2]) hierarchyIssues.push(`${archetype} head.z must be above chest.z`);
  } else if (archetype === "quadruped" && hipsP && chestP && headP) {
    // Quadruped faces -Y, so chest.y < hips.y and head.y <= chest.y
    if (chestP[1] >= hipsP[1]) hierarchyIssues.push("quadruped chest.y must be in front of (-Y) hips.y");
    if (headP[1] > chestP[1] + 0.05) hierarchyIssues.push("quadruped head.y must be in front of (-Y) chest.y");
  }

  if (rig.joints.left_shoulder && rig.joints.left_wrist) {
    if (rig.joints.left_wrist.sculta[0] > rig.joints.left_shoulder.sculta[0]) {
      hierarchyIssues.push("left_wrist.x should extend outward (-X) from left_shoulder.x");
    }
  }
  if (rig.joints.right_shoulder && rig.joints.right_wrist) {
    if (rig.joints.right_wrist.sculta[0] < rig.joints.right_shoulder.sculta[0]) {
      hierarchyIssues.push("right_wrist.x should extend outward (+X) from right_shoulder.x");
    }
  }

  // Check if source uses `mirror("x")` directly on a line assigning a limb name
  if (/^\s*(left_|right_|front_|rear_)\w+\s*=.*\|\s*mirror\s*\(/m.test(scultaSource)) {
    hierarchyIssues.push("Avoid piping a single named limb through mirror() — define left/right separately");
  }

  if (hierarchyIssues.length > 0) {
    const msg = `Rig QA: Kinematic hierarchy order error — ${hierarchyIssues.join("; ")}.`;
    checks.push({
      id: "kinematic_order",
      label: "运动学骨架拓扑顺序",
      status: "warn",
      detail: hierarchyIssues[0],
    });
    warnings.push(msg);
    penalty += 10;
  } else {
    checks.push({
      id: "kinematic_order",
      label: "运动学骨架拓扑顺序",
      status: "pass",
      detail: "脊柱朝向与四肢关节层级顺序正确",
    });
  }

  // ---- Check 8: Spatial Part Connectivity (Floating / Disconnected Part Detection) ----
  const connectivity = analyzePartConnectivity(parts, 0.035);
  const isolatedPartNames = connectivity.isolatedParts.map((item) => item.name);
  if (connectivity.isolatedParts.length > 0) {
    const worst = connectivity.isolatedParts[0];
    const gapSummary = connectivity.isolatedParts
      .slice(0, 4)
      .map((item) => `${item.name} (gap=${item.nearestGapMeters.toFixed(3)}m)`)
      .join(", ");
    const isSevere = connectivity.isolatedParts.some((item) => item.nearestGapMeters >= 0.06);
    const msg = `Rig QA: Detected ${connectivity.isolatedParts.length} floating/disconnected part(s): ${gapSummary}. Overlap adjacent geometry by 15%-30% so all parts connect solidly.`;
    checks.push({
      id: "part_connectivity",
      label: "空间部件连通性检测",
      status: isSevere ? "fail" : "warn",
      detail: `发现 ${connectivity.isolatedParts.length} 个悬空孤立件：${worst.name}（间隙 ${worst.nearestGapMeters.toFixed(3)}m）`,
    });
    warnings.push(msg);
    if (isSevere) severeWarnings.push(msg);
    penalty += isSevere ? 18 : 8;
  } else if (parts.length > 1) {
    checks.push({
      id: "part_connectivity",
      label: "空间部件连通性检测",
      status: "pass",
      detail: `全部 ${parts.length} 个几何部件空间连通无悬空孤立件`,
    });
  }

  const score = Math.max(0, 100 - penalty);
  const ok = severeWarnings.length === 0;

  return {
    ok,
    score,
    archetype,
    jointCount: declaredJoints.length,
    totalParts: allCompiledNames.length,
    boundParts: boundPartsCount,
    unboundParts,
    isolatedParts: isolatedPartNames,
    checks,
    warnings,
    severeWarnings,
    autoFixHints: [...new Set(autoFixHints)],
  };
}

/**
 * Deterministic Rig Auto-Patcher (zero LLM cost):
 * Automatically applies `# @bind` and `# @joint` auto-fix hints directly to `source.sculta`,
 * closing the loop on unbound parts, misbound facial parts, and displaced joint pivots.
 */
export function applyRigAutoPatch(
  scultaSource: string,
  rigQa: RigQaReport,
): { patched: boolean; source: string; appliedHints: string[] } {
  if (!rigQa.autoFixHints || rigQa.autoFixHints.length === 0) {
    return { patched: false, source: scultaSource, appliedHints: [] };
  }

  const lines = scultaSource.split(/\r?\n/);
  const appliedHints: string[] = [];

  const findHeaderInsertIdx = (): number => {
    let insertAt = 0;
    for (let i = 0; i < lines.length; i++) {
      if (/^#\s*@(archetype|joint|bind)\b/.test(lines[i].trim())) {
        insertAt = i + 1;
      }
    }
    return insertAt;
  };

  for (const hint of rigQa.autoFixHints) {
    const trimmed = hint.trim();
    const bindMatch = trimmed.match(/^#\s*@bind\s+([^\s]+)\s+([a-zA-Z0-9_]+)$/);
    if (bindMatch) {
      const [, partName, jointName] = bindMatch;
      const escapedPart = partName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const existingIdx = lines.findIndex((l) =>
        new RegExp(`^#\\s*@bind\\s+${escapedPart}\\s+\\S+`).test(l.trim()),
      );
      const nextLine = `# @bind ${partName} ${jointName}`;
      if (existingIdx >= 0) {
        if (lines[existingIdx].trim() !== nextLine) {
          lines[existingIdx] = nextLine;
          appliedHints.push(nextLine);
        }
      } else {
        lines.splice(findHeaderInsertIdx(), 0, nextLine);
        appliedHints.push(nextLine);
      }
      continue;
    }

    const jointMatch = trimmed.match(
      /^#\s*@joint\s+([a-zA-Z0-9_]+)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)$/,
    );
    if (jointMatch) {
      const [, jointName, x, y, z] = jointMatch;
      const escapedJoint = jointName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const existingIdx = lines.findIndex((l) =>
        new RegExp(`^#\\s*@joint\\s+${escapedJoint}\\s+`).test(l.trim()),
      );
      const nextLine = `# @joint ${jointName} ${x} ${y} ${z}`;
      if (existingIdx >= 0) {
        if (lines[existingIdx].trim() !== nextLine) {
          lines[existingIdx] = nextLine;
          appliedHints.push(nextLine);
        }
      } else {
        lines.splice(findHeaderInsertIdx(), 0, nextLine);
        appliedHints.push(nextLine);
      }
    }
  }

  return {
    patched: appliedHints.length > 0,
    source: lines.join("\n"),
    appliedHints,
  };
}
