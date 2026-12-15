import * as THREE from "three";

export type JointName =
  | "hips"
  | "chest"
  | "head"
  | "left_shoulder"
  | "left_elbow"
  | "left_wrist"
  | "right_shoulder"
  | "right_elbow"
  | "right_wrist"
  | "left_hip"
  | "left_knee"
  | "left_ankle"
  | "right_hip"
  | "right_knee"
  | "right_ankle";

export type ActionName = "idle" | "wave" | "jump" | "bow" | "apose";

export interface RigJointEntry {
  sculta: [number, number, number];
  three: [number, number, number];
}

export interface ModelRigConfig {
  name?: string;
  joints: Partial<Record<JointName, RigJointEntry>>;
  partToJoint?: Record<string, JointName>;
}

/**
 * Default 15-joint coordinates (Sculta Z-up -> Three.js Y-up).
 * Matches `sculta/plush-doll.sculta` header contract.
 */
export const DEFAULT_SCULTA_JOINTS: Record<JointName, [number, number, number]> = {
  hips: [0.0, 0.0, 0.44],
  chest: [0.0, 0.0, 0.62],
  head: [0.0, 0.0, 0.875],
  left_shoulder: [-0.18, 0.0, 0.775],
  left_elbow: [-0.275, 0.0, 0.63],
  left_wrist: [-0.355, 0.0, 0.505],
  right_shoulder: [0.18, 0.0, 0.775],
  right_elbow: [0.275, 0.0, 0.63],
  right_wrist: [0.355, 0.0, 0.505],
  left_hip: [-0.095, 0.0, 0.425],
  left_knee: [-0.105, 0.0, 0.26],
  left_ankle: [-0.105, 0.0, 0.095],
  right_hip: [0.095, 0.0, 0.425],
  right_knee: [0.105, 0.0, 0.26],
  right_ankle: [0.105, 0.0, 0.095],
};

/**
 * 15-Joint parent hierarchy tree.
 */
export const JOINT_PARENTS: Record<JointName, JointName | null> = {
  hips: null,
  chest: "hips",
  head: "chest",
  left_shoulder: "chest",
  left_elbow: "left_shoulder",
  left_wrist: "left_elbow",
  right_shoulder: "chest",
  right_elbow: "right_shoulder",
  right_wrist: "right_elbow",
  left_hip: "hips",
  left_knee: "left_hip",
  left_ankle: "left_knee",
  right_hip: "hips",
  right_knee: "right_hip",
  right_ankle: "right_knee",
};

/**
 * Default Sculta group node name -> AutoRig joint binding.
 */
const DEFAULT_GROUP_TO_JOINT: Record<string, JointName> = {
  hips: "hips",
  torso: "chest",
  chest: "chest",
  neck: "head",
  head: "head",
  left_upper_arm: "left_shoulder",
  left_forearm: "left_elbow",
  left_hand: "left_wrist",
  right_upper_arm: "right_shoulder",
  right_forearm: "right_elbow",
  right_hand: "right_wrist",
  left_thigh: "left_hip",
  left_shin: "left_knee",
  left_foot: "left_ankle",
  right_thigh: "right_hip",
  right_shin: "right_knee",
  right_foot: "right_ankle",
};

/**
 * Convert Sculta Z-up (front = -Y) coordinates to Three.js Y-up (front = +Z).
 */
export function scultaToThree(x: number, y: number, z: number): THREE.Vector3 {
  return new THREE.Vector3(x, z, -y);
}

export interface AutoRigInstance {
  root: THREE.Group;
  joints: Record<JointName, THREE.Group>;
  restPositions: Record<JointName, THREE.Vector3>;
  skeletonOverlay: THREE.Group;
  boundPartsCount: number;
  jointCount: number;
  setSkeletonVisible: (visible: boolean) => void;
  updateSkeletonOverlay: () => void;
  resetPose: () => void;
  applyAction: (action: ActionName, timeSec: number) => void;
}

/**
 * Build a 15-joint hierarchical AutoRig around a loaded Sculta GLB scene.
 *
 * Uses `joint.attach(part)` to preserve world transforms while reparenting each
 * Sculta part cleanly onto its anatomical rotation pivot.
 */
export function buildAutoRig(
  modelScene: THREE.Object3D,
  rigConfig?: ModelRigConfig | null,
): AutoRigInstance {
  const root = new THREE.Group();
  root.name = "nuwa_autorig_root";

  // Resolve joint world positions in Three.js Y-up space
  const worldPos = {} as Record<JointName, THREE.Vector3>;
  for (const jointName of Object.keys(JOINT_PARENTS) as JointName[]) {
    const fromConfig = rigConfig?.joints?.[jointName];
    if (fromConfig?.three) {
      worldPos[jointName] = new THREE.Vector3(...fromConfig.three);
    } else if (fromConfig?.sculta) {
      worldPos[jointName] = scultaToThree(...fromConfig.sculta);
    } else {
      worldPos[jointName] = scultaToThree(...DEFAULT_SCULTA_JOINTS[jointName]);
    }
  }

  // Construct nested Group hierarchy with local offsets relative to parent joint
  const joints = {} as Record<JointName, THREE.Group>;
  const restPositions = {} as Record<JointName, THREE.Vector3>;

  const orderedJoints: JointName[] = [
    "hips",
    "chest",
    "head",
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
  ];

  for (const name of orderedJoints) {
    const group = new THREE.Group();
    group.name = `joint_${name}`;
    const parentName = JOINT_PARENTS[name];
    if (!parentName) {
      group.position.copy(worldPos[name]);
      root.add(group);
    } else {
      const localOffset = worldPos[name].clone().sub(worldPos[parentName]);
      group.position.copy(localOffset);
      joints[parentName].add(group);
    }
    joints[name] = group;
    restPositions[name] = group.position.clone();
  }

  // Ensure both modelScene and joint hierarchy have current world matrices before attach()
  modelScene.updateMatrixWorld(true);
  root.updateMatrixWorld(true);

  let boundPartsCount = 0;

  // Prefer attaching `char/<part>` group containers directly so sub-meshes stay together
  const charRoot = modelScene.getObjectByName("char") || modelScene;
  const candidateNodes = [...charRoot.children];

  for (const node of candidateNodes) {
    const directJoint = DEFAULT_GROUP_TO_JOINT[node.name];
    const mappedJoint = rigConfig?.partToJoint?.[node.name];
    const targetJointName = directJoint || mappedJoint;
    if (targetJointName && joints[targetJointName]) {
      joints[targetJointName].attach(node);
      boundPartsCount++;
    }
  }

  // Fallback for flat GLB exports without `char/` parent groups
  if (boundPartsCount === 0 && rigConfig?.partToJoint) {
    for (const [partName, jointName] of Object.entries(rigConfig.partToJoint)) {
      const node = modelScene.getObjectByName(partName);
      if (node && joints[jointName]) {
        joints[jointName].attach(node);
        boundPartsCount++;
      }
    }
  }

  // If any stray geometry remained unbound, keep it attached to hips so nothing vanishes
  if (modelScene.children.length > 0) {
    const leftovers = [...modelScene.children].filter((child) => {
      let hasMesh = false;
      child.traverse((o) => {
        if (o instanceof THREE.Mesh) hasMesh = true;
      });
      return hasMesh;
    });
    for (const leftover of leftovers) {
      joints.hips.attach(leftover);
    }
  }

  // Build X-ray skeleton debug overlay (depthTest: false so it renders cleanly over plush mesh)
  const skeletonOverlay = new THREE.Group();
  skeletonOverlay.name = "skeleton_xray_overlay";
  skeletonOverlay.visible = false;
  root.add(skeletonOverlay);

  const jointSphereGeo = new THREE.SphereGeometry(0.022, 16, 12);
  const jointMat = new THREE.MeshBasicMaterial({
    color: 0xffd166,
    depthTest: false,
    transparent: true,
    opacity: 0.95,
  });
  const rootJointMat = new THREE.MeshBasicMaterial({
    color: 0xff5c8a,
    depthTest: false,
    transparent: true,
    opacity: 0.98,
  });

  const jointMarkers = {} as Record<JointName, THREE.Mesh>;
  for (const name of orderedJoints) {
    const marker = new THREE.Mesh(jointSphereGeo, name === "hips" ? rootJointMat : jointMat);
    marker.renderOrder = 999;
    marker.userData.__isRigHelper = true;
    skeletonOverlay.add(marker);
    jointMarkers[name] = marker;
  }

  const bonePairs: [JointName, JointName][] = [];
  for (const name of orderedJoints) {
    const parent = JOINT_PARENTS[name];
    if (parent) bonePairs.push([parent, name]);
  }

  const bonePositions = new Float32Array(bonePairs.length * 2 * 3);
  const boneGeo = new THREE.BufferGeometry();
  boneGeo.setAttribute("position", new THREE.BufferAttribute(bonePositions, 3));
  const boneMat = new THREE.LineBasicMaterial({
    color: 0x38e8ff,
    depthTest: false,
    transparent: true,
    opacity: 0.95,
  });
  const boneLines = new THREE.LineSegments(boneGeo, boneMat);
  boneLines.renderOrder = 998;
  boneLines.userData.__isRigHelper = true;
  skeletonOverlay.add(boneLines);

  const tmpPosA = new THREE.Vector3();
  const tmpPosB = new THREE.Vector3();

  const updateSkeletonOverlay = () => {
    root.updateMatrixWorld(true);
    const invRoot = root.matrixWorld.clone().invert();

    for (const name of orderedJoints) {
      joints[name].getWorldPosition(tmpPosA).applyMatrix4(invRoot);
      jointMarkers[name].position.copy(tmpPosA);
    }

    const posAttr = boneGeo.getAttribute("position") as THREE.BufferAttribute;
    let idx = 0;
    for (const [parent, child] of bonePairs) {
      tmpPosA.copy(jointMarkers[parent].position);
      tmpPosB.copy(jointMarkers[child].position);
      posAttr.setXYZ(idx++, tmpPosA.x, tmpPosA.y, tmpPosA.z);
      posAttr.setXYZ(idx++, tmpPosB.x, tmpPosB.y, tmpPosB.z);
    }
    posAttr.needsUpdate = true;
  };

  const resetPose = () => {
    for (const name of orderedJoints) {
      joints[name].rotation.set(0, 0, 0);
      joints[name].position.copy(restPositions[name]);
    }
  };

  /**
   * Deterministic procedural animation clips driven strictly by `timeSec`
   * (shared between real-time Vite viewer and deterministic Remotion renders).
   *
   * Sign convention in Three.js Y-up (character facing +Z, left = -X, right = +X):
   * - Left arm raise outward/up:  rotation.z < 0
   * - Right arm raise outward/up: rotation.z > 0
   * - Forward pitch (nod/bow/arm forward): rotation.x > 0 for torso/head bow;
   *   arm swing forward: rotation.x < 0 (lifting arm forward toward +Z)
   */
  const applyAction = (action: ActionName, timeSec: number) => {
    resetPose();

    if (action === "apose") {
      updateSkeletonOverlay();
      return;
    }

    if (action === "idle") {
      const breathe = Math.sin(timeSec * 2.4);
      const sway = Math.sin(timeSec * 1.2);
      joints.hips.position.y = restPositions.hips.y + breathe * 0.008;
      joints.chest.rotation.x = breathe * 0.035;
      joints.chest.rotation.y = sway * 0.05;
      joints.head.rotation.y = Math.sin(timeSec * 1.2 - 0.5) * 0.12;
      joints.head.rotation.z = Math.sin(timeSec * 1.6) * 0.04;
      // Relaxed arms slight breathing sway (symmetric opposite signs on Z!)
      joints.left_shoulder.rotation.z = 0.08 + breathe * 0.04;
      joints.right_shoulder.rotation.z = -0.08 - breathe * 0.04;
      joints.left_elbow.rotation.x = -0.14;
      joints.right_elbow.rotation.x = -0.14;
    } else if (action === "wave") {
      // Friendly right-hand wave (+X arm raised up & forward, forearm waving side-to-side)
      const waveCycle = Math.sin(timeSec * 7.5);
      const subtleBob = Math.sin(timeSec * 3.75);

      joints.hips.position.y = restPositions.hips.y + Math.abs(subtleBob) * 0.012;
      joints.chest.rotation.z = -0.06;
      joints.chest.rotation.y = -0.08;
      joints.head.rotation.z = 0.1;
      joints.head.rotation.y = 0.08;
      joints.head.rotation.x = -0.04 + subtleBob * 0.03;

      // Right arm (+X): raise high via +Z rotation, slightly forward via -X
      joints.right_shoulder.rotation.z = 1.48;
      joints.right_shoulder.rotation.x = -0.22;
      joints.right_elbow.rotation.z = 0.55 + waveCycle * 0.42;
      joints.right_elbow.rotation.x = -0.18;
      joints.right_wrist.rotation.z = waveCycle * 0.25;

      // Left arm (-X): relaxed slightly inward-down
      joints.left_shoulder.rotation.z = 0.22;
      joints.left_elbow.rotation.z = -0.12;
      joints.left_elbow.rotation.x = -0.18;
    } else if (action === "jump") {
      const cycle = (timeSec * 1.4) % 1;
      const arc = Math.sin(cycle * Math.PI);
      const lift = Math.pow(Math.max(0, arc), 1.35) * 0.28;
      const squash = cycle < 0.15 ? -0.05 * Math.sin((cycle / 0.15) * Math.PI) : 0;

      joints.hips.position.y = restPositions.hips.y + lift + squash;
      joints.chest.rotation.x = -arc * 0.12;
      joints.head.rotation.x = -arc * 0.14;

      // Both arms celebrate upward (opposite Z signs: left < 0, right > 0)
      joints.left_shoulder.rotation.z = -1.25 * arc - 0.15;
      joints.right_shoulder.rotation.z = 1.25 * arc + 0.15;
      joints.left_elbow.rotation.x = -0.35 * arc;
      joints.right_elbow.rotation.x = -0.35 * arc;

      // Knees tuck forward (hip flexion -X, knee bend +X so shin folds backward naturally)
      joints.left_hip.rotation.x = -0.55 * arc;
      joints.right_hip.rotation.x = -0.55 * arc;
      joints.left_knee.rotation.x = 0.85 * arc;
      joints.right_knee.rotation.x = 0.85 * arc;
    } else if (action === "bow") {
      const t = 0.5 - 0.5 * Math.cos(timeSec * 2.2);
      joints.hips.position.y = restPositions.hips.y - 0.025 * t;
      joints.chest.rotation.x = 0.48 * t;
      joints.head.rotation.x = 0.28 * t;
      // Arms draw softly back/down while bowing
      joints.left_shoulder.rotation.z = 0.26 * t;
      joints.right_shoulder.rotation.z = -0.26 * t;
      joints.left_shoulder.rotation.x = 0.22 * t;
      joints.right_shoulder.rotation.x = 0.22 * t;
      joints.left_knee.rotation.x = 0.12 * t;
      joints.right_knee.rotation.x = 0.12 * t;
    }

    updateSkeletonOverlay();
  };

  updateSkeletonOverlay();

  return {
    root,
    joints,
    restPositions,
    skeletonOverlay,
    boundPartsCount,
    jointCount: orderedJoints.length,
    setSkeletonVisible: (visible: boolean) => {
      skeletonOverlay.visible = visible;
      if (visible) updateSkeletonOverlay();
    },
    updateSkeletonOverlay,
    resetPose,
    applyAction,
  };
}
