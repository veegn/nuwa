import * as THREE from "three";
import type { ActionName, AutoRigInstance } from "./autoRig";

export interface WebglRigCheckItem {
  id: string;
  label: string;
  status: "pass" | "warn" | "fail";
  detail: string;
  offendingPart?: string;
}

export interface WebglRigSelfCheckReport {
  ok: boolean;
  score: number;
  archetype: string;
  jointCount: number;
  meshCount: number;
  detachedParts: string[];
  checks: WebglRigCheckItem[];
}

const CRANIAL_RE =
  /(eye|pupil|catch|nose|snout|muzzle|beak|bill|mouth|blush|cheek|brow|hat|beret|crown|crest|helmet|glasses|goggle|horn|antler)/i;
const EXTREMITY_RE = /(arm|forearm|hand|wing|fin|ear|tail|leg|paw|foot)/i;

function getMeshWorldCenter(mesh: THREE.Mesh, out = new THREE.Vector3()): THREE.Vector3 {
  const box = new THREE.Box3().setFromObject(mesh);
  return box.isEmpty() ? mesh.getWorldPosition(out) : box.getCenter(out);
}

function getModelMinY(meshes: THREE.Mesh[]): number {
  const box = new THREE.Box3();
  let hasAny = false;
  for (const m of meshes) {
    if (!m.visible) continue;
    const b = new THREE.Box3().setFromObject(m);
    if (!b.isEmpty()) {
      box.union(b);
      hasAny = true;
    }
  }
  return hasAny ? box.min.y : 0;
}

/**
 * Execute a real-time 5-pose kinematic & geometric detachment self-check directly on a live
 * Three.js `AutoRigInstance`, then cleanly restore the previous action & pose.
 */
export function runWebglRigSelfCheck(
  autoRig: AutoRigInstance,
  restoreAction: ActionName,
  restoreTimeSec: number,
): WebglRigSelfCheckReport {
  const meshes: THREE.Mesh[] = [];
  autoRig.root.traverse((obj) => {
    if (obj instanceof THREE.Mesh && !obj.userData.__isRigHelper && !obj.userData.__isBlueprintOverlay) {
      meshes.push(obj);
    }
  });

  const checks: WebglRigCheckItem[] = [];
  const detachedParts: string[] = [];
  let penalty = 0;

  const samplePose = (action: ActionName, t: number) => {
    autoRig.applyAction(action, t);
    autoRig.root.updateMatrixWorld(true);
  };

  // 1. Sample A-Pose / Rest baseline
  samplePose("apose", 0);
  const restMinY = getModelMinY(meshes);
  const restCenters = new Map<THREE.Mesh, THREE.Vector3>();
  for (const m of meshes) {
    restCenters.set(m, getMeshWorldCenter(m));
  }

  // Check 1: Ground contact at y = 0
  const absMinY = Math.abs(restMinY);
  if (absMinY <= 0.035) {
    checks.push({
      id: "ground_contact",
      label: "落脚点接地校验",
      status: "pass",
      detail: `基准姿最低点 y=${restMinY.toFixed(3)}m（精准贴地）`,
    });
  } else if (absMinY <= 0.08) {
    checks.push({
      id: "ground_contact",
      label: "落脚点接地校验",
      status: "warn",
      detail: `基准姿轻微偏移地面 y=${restMinY.toFixed(3)}m`,
    });
    penalty += 8;
  } else {
    checks.push({
      id: "ground_contact",
      label: "落脚点接地校验",
      status: "fail",
      detail: `模型悬空或沉地 y=${restMinY.toFixed(3)}m（应贴齐 y=0）`,
    });
    penalty += 20;
  }

  // 2. Sample Peak Bow pose -> test Cranial Cohesion (zero detached eyes/nose/hat) + Bow response
  samplePose("bow", 1.42);
  const headMain =
    meshes.find((m) => /^head(_main|_part)?$/i.test(m.name)) ||
    meshes.find((m) => m.name.toLowerCase().includes("head"));
  const headRest = headMain ? restCenters.get(headMain) : null;
  const headBow = headMain ? getMeshWorldCenter(headMain) : null;

  const cranialMeshes = meshes.filter((m) => m !== headMain && CRANIAL_RE.test(m.name));
  let maxCranialDrift = 0;
  let worstCranialName = "";

  if (headMain && headRest && headBow && cranialMeshes.length > 0) {
    for (const cm of cranialMeshes) {
      const cRest = restCenters.get(cm);
      if (!cRest) continue;
      const cBow = getMeshWorldCenter(cm);
      const restDist = cRest.distanceTo(headRest);
      const bowDist = cBow.distanceTo(headBow);
      const drift = Math.abs(bowDist - restDist);
      if (drift > maxCranialDrift) {
        maxCranialDrift = drift;
        worstCranialName = cm.name;
      }
      if (drift > 0.022) {
        detachedParts.push(cm.name);
      }
    }
  }

  if (detachedParts.length > 0) {
    checks.push({
      id: "cranial_cohesion",
      label: "头面部随动凝聚度",
      status: "fail",
      detail: `${worstCranialName} 在 Bow 低头时相对头部脱节偏移 ${maxCranialDrift.toFixed(3)}m（共 ${detachedParts.length} 件，请重绑至 head）`,
      offendingPart: worstCranialName,
    });
    penalty += 25;
  } else {
    checks.push({
      id: "cranial_cohesion",
      label: "头面部随动凝聚度",
      status: "pass",
      detail:
        cranialMeshes.length > 0
          ? `${cranialMeshes.length} 个五官/帽饰部件随头联动零脱节 (最大漂移 ${(maxCranialDrift * 1000).toFixed(1)}mm)`
          : "头面部结构完整无脱节",
    });
  }

  // Check 3: Bow motion response
  let maxBowDisp = 0;
  for (const m of meshes) {
    const r = restCenters.get(m);
    if (!r) continue;
    const d = getMeshWorldCenter(m).distanceTo(r);
    if (d > maxBowDisp) maxBowDisp = d;
  }
  if (maxBowDisp >= 0.015) {
    checks.push({
      id: "bow_motion",
      label: "Bow 俯身/鞠躬响应",
      status: "pass",
      detail: `最大部位位移 ${(maxBowDisp * 100).toFixed(1)}cm（动作响应正常）`,
    });
  } else {
    checks.push({
      id: "bow_motion",
      label: "Bow 俯身/鞠躬响应",
      status: "warn",
      detail: "Bow 姿态下无明显躯干/头部位移，请检查 chest/head 绑定",
    });
    penalty += 12;
  }

  // 3. Sample Peak Wave pose -> verify extremity animation (arms / wings / ears / tail / fins)
  let maxWaveDisp = 0;
  for (const t of [0.22, 0.55]) {
    samplePose("wave", t);
    for (const m of meshes) {
      if (!EXTREMITY_RE.test(m.name) && m !== headMain) continue;
      const r = restCenters.get(m);
      if (!r) continue;
      const d = getMeshWorldCenter(m).distanceTo(r);
      if (d > maxWaveDisp) maxWaveDisp = d;
    }
  }
  if (maxWaveDisp >= 0.015) {
    checks.push({
      id: "wave_motion",
      label: "Wave 肢体/耳翼响应",
      status: "pass",
      detail: `肢体/可动部件最大摆幅 ${(maxWaveDisp * 100).toFixed(1)}cm`,
    });
  } else {
    checks.push({
      id: "wave_motion",
      label: "Wave 肢体/耳翼响应",
      status: "warn",
      detail: "Wave 动作下可动肢体无明显位移（可能未拆分左右肢体或未绑定关节）",
    });
    penalty += 15;
  }

  // 4. Sample Peak Jump pose -> verify vertical lift above ground
  samplePose("jump", 0.36);
  const jumpMinY = getModelMinY(meshes);
  const jumpLift = jumpMinY - restMinY;
  if (jumpLift >= 0.04) {
    checks.push({
      id: "jump_motion",
      label: "Jump 离地腾空校验",
      status: "pass",
      detail: `腾空高度 +${(jumpLift * 100).toFixed(1)}cm（全身联动正常）`,
    });
  } else {
    checks.push({
      id: "jump_motion",
      label: "Jump 离地腾空校验",
      status: "warn",
      detail: `Jump 最低点抬升仅 ${(jumpLift * 100).toFixed(1)}cm（可能存在固定底座或未绑到 hips 树）`,
    });
    penalty += 10;
  }

  // 5. Check joint count & rig binding coverage
  if (autoRig.jointCount >= 6 && autoRig.boundPartsCount > 0) {
    checks.push({
      id: "rig_structure",
      label: "骨骼树与绑定覆盖",
      status: "pass",
      detail: `${autoRig.archetype.toUpperCase()} · ${autoRig.jointCount} 关节 · ${autoRig.boundPartsCount} 绑定组`,
    });
  } else {
    checks.push({
      id: "rig_structure",
      label: "骨骼树与绑定覆盖",
      status: "fail",
      detail: `有效关节偏少 (${autoRig.jointCount}) 或未绑定部件 (${autoRig.boundPartsCount})`,
    });
    penalty += 20;
  }

  // Restore original pose cleanly
  samplePose(restoreAction, restoreTimeSec);

  const score = Math.max(0, 100 - penalty);
  const ok = !checks.some((c) => c.status === "fail");

  return {
    ok,
    score,
    archetype: autoRig.archetype,
    jointCount: autoRig.jointCount,
    meshCount: meshes.length,
    detachedParts: [...new Set(detachedParts)],
    checks,
  };
}
