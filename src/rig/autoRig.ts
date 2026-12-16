import * as THREE from "three";

export type JointName =
  | "hips"
  | "chest"
  | "head"
  | "left_ear"
  | "right_ear"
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
  | "right_ankle"
  | "tail";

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
 * Default humanoid 15-joint coordinates (Sculta Z-up -> Three.js Y-up).
 * Matches `sculta/plush-doll.sculta` header contract.
 */
export const DEFAULT_SCULTA_JOINTS: Record<JointName, [number, number, number]> = {
  hips: [0.0, 0.0, 0.44],
  chest: [0.0, 0.0, 0.62],
  head: [0.0, 0.0, 0.875],
  left_ear: [-0.14, 0.0, 1.18],
  right_ear: [0.14, 0.0, 1.18],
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
  tail: [0.0, 0.14, 0.44],
};

/**
 * Universal 18-Joint parent hierarchy tree (15 humanoid + tail + left/right ears).
 */
export const JOINT_PARENTS: Record<JointName, JointName | null> = {
  hips: null,
  chest: "hips",
  head: "chest",
  left_ear: "head",
  right_ear: "head",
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
  tail: "hips",
};

const ORDERED_JOINTS: JointName[] = [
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
  "tail",
];

/**
 * Exact group node name -> AutoRig joint binding.
 */
const DEFAULT_GROUP_TO_JOINT: Record<string, JointName> = {
  hips: "hips",
  pelvis: "hips",
  torso: "chest",
  chest: "chest",
  body: "chest",
  breast: "chest",
  neck: "head",
  head: "head",
  left_ear: "left_ear",
  ear_left: "left_ear",
  right_ear: "right_ear",
  ear_right: "right_ear",
  left_upper_arm: "left_shoulder",
  left_wing: "left_shoulder",
  wing_left: "left_shoulder",
  left_forearm: "left_elbow",
  left_hand: "left_wrist",
  right_upper_arm: "right_shoulder",
  right_wing: "right_shoulder",
  wing_right: "right_shoulder",
  right_forearm: "right_elbow",
  right_hand: "right_wrist",
  left_thigh: "left_hip",
  left_leg: "left_hip",
  leg_left: "left_hip",
  left_shin: "left_knee",
  left_foot: "left_ankle",
  foot_left: "left_ankle",
  left_talon: "left_ankle",
  right_thigh: "right_hip",
  right_leg: "right_hip",
  leg_right: "right_hip",
  right_shin: "right_knee",
  right_foot: "right_ankle",
  foot_right: "right_ankle",
  right_talon: "right_ankle",
  tail: "tail",
};

/**
 * Convert Sculta Z-up (front = -Y) coordinates to Three.js Y-up (front = +Z).
 */
export function scultaToThree(x: number, y: number, z: number): THREE.Vector3 {
  return new THREE.Vector3(x, z, -y);
}

/**
 * Infer a sensible joint assignment from a part's semantic name when explicit `# @bind`
 * metadata is missing (prevents eyes/beak/crown/wings from detaching onto hips).
 */
function inferJointFromPartName(rawName: string): JointName | null {
  const n = rawName.toLowerCase().trim();
  if (!n) return null;

  if (DEFAULT_GROUP_TO_JOINT[n]) return DEFAULT_GROUP_TO_JOINT[n];

  const isLeft = /(^|_)left($|_)|^l_|_l$/.test(n);
  const isRight = /(^|_)right($|_)|^r_|_r$/.test(n);

  // Ears (separable left/right for bunnies, foxes, bears)
  if (n.includes("ear")) {
    if (isLeft) return "left_ear";
    if (isRight) return "right_ear";
    return "head";
  }

  // Head & all facial/cranial attachments MUST follow `head` so they never detach!
  if (
    /(head|neck|beak|bill|eye|pupil|snout|muzzle|nose|mouth|blush|cheek|crown|crest|comb|hat|beret|helmet|hair|mane|horn|antler|face)/.test(
      n,
    )
  ) {
    return "head";
  }

  // Tail & tail plumes
  if (/(tail|plume)/.test(n)) {
    return "tail";
  }

  // Arms & wings (separable left/right -> shoulders/elbows/wrists; merged dual wings -> chest)
  if (/(wrist|hand|paw|mitten|claw_front)/.test(n)) {
    if (isLeft) return "left_wrist";
    if (isRight) return "right_wrist";
  }
  if (/(forearm|elbow|wing_tip|wingtip)/.test(n)) {
    if (isLeft) return "left_elbow";
    if (isRight) return "right_elbow";
  }
  if (/(shoulder|upper_arm|arm|wing|feather|sleeve)/.test(n)) {
    if (isLeft) return "left_shoulder";
    if (isRight) return "right_shoulder";
    return "chest";
  }

  // Legs, feet, boots, talons
  if (/(foot|feet|boot|ankle|talon|claw|shoe|hoof)/.test(n)) {
    if (isLeft) return "left_ankle";
    if (isRight) return "right_ankle";
    return "hips";
  }
  if (/(shin|knee|calf)/.test(n)) {
    if (isLeft) return "left_knee";
    if (isRight) return "right_knee";
    return "hips";
  }
  if (/(thigh|leg|hip)/.test(n)) {
    if (isLeft) return "left_hip";
    if (isRight) return "right_hip";
    return "hips";
  }

  // Torso / body / breast / accessories
  if (/(torso|chest|body|breast|belly|tummy|collar|scarf|cape|jacket|tunic|shell|btn|button|backpack|saddle)/.test(n)) {
    return "chest";
  }

  return null;
}

function nodeHasMesh(node: THREE.Object3D): boolean {
  let found = false;
  node.traverse((o) => {
    if (o instanceof THREE.Mesh) found = true;
  });
  return found;
}

function computeCombinedBox(nodes: THREE.Object3D[]): THREE.Box3 | null {
  const box = new THREE.Box3();
  let hasAny = false;
  for (const node of nodes) {
    const b = new THREE.Box3().setFromObject(node);
    if (!b.isEmpty()) {
      box.union(b);
      hasAny = true;
    }
  }
  return hasAny ? box : null;
}

/**
 * Compute an anatomically sensible pivot position in Three.js Y-up space from the
 * actual world bounding box of parts bound to a joint (used when `# @joint` is absent).
 */
function inferPivotFromBox(
  joint: JointName,
  box: THREE.Box3,
  wholeModelBox: THREE.Box3,
): THREE.Vector3 {
  const center = new THREE.Vector3();
  const size = new THREE.Vector3();
  box.getCenter(center);
  box.getSize(size);

  switch (joint) {
    case "head":
      // Pivot at bottom-center of head/neck assembly
      return new THREE.Vector3(center.x, box.min.y + size.y * 0.12, center.z);
    case "left_ear":
    case "right_ear":
      // Pivot at base of ear on skull
      return new THREE.Vector3(center.x, box.min.y + size.y * 0.1, center.z);
    case "left_shoulder":
      // Pivot at inner (+X, closer to torso) upper edge of left arm/wing
      return new THREE.Vector3(box.max.x - size.x * 0.1, box.min.y + size.y * 0.55, center.z);
    case "right_shoulder":
      // Pivot at inner (-X, closer to torso) upper edge of right arm/wing
      return new THREE.Vector3(box.min.x + size.x * 0.1, box.min.y + size.y * 0.55, center.z);
    case "left_elbow":
      return new THREE.Vector3(box.max.x - size.x * 0.15, box.max.y - size.y * 0.15, center.z);
    case "right_elbow":
      return new THREE.Vector3(box.min.x + size.x * 0.15, box.max.y - size.y * 0.15, center.z);
    case "left_wrist":
    case "right_wrist":
      return new THREE.Vector3(center.x, box.max.y - size.y * 0.2, center.z);
    case "left_hip":
    case "right_hip":
    case "left_knee":
    case "right_knee":
    case "left_ankle":
    case "right_ankle":
      // Leg segments pivot from their top joint
      return new THREE.Vector3(center.x, box.max.y - size.y * 0.12, center.z);
    case "tail":
      // Tail pivots at its front-most (+Z in Three.js) root where it joins the body
      return new THREE.Vector3(center.x, box.max.y - size.y * 0.15, box.max.z - size.z * 0.1);
    case "chest":
      return new THREE.Vector3(center.x, box.min.y + size.y * 0.35, center.z);
    case "hips":
    default: {
      const mCenter = new THREE.Vector3();
      const mSize = new THREE.Vector3();
      wholeModelBox.getCenter(mCenter);
      wholeModelBox.getSize(mSize);
      return new THREE.Vector3(mCenter.x, wholeModelBox.min.y + mSize.y * 0.32, mCenter.z);
    }
  }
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
 * Build an adaptive hierarchical AutoRig around a loaded Sculta GLB scene.
 *
 * - Respects explicit `# @joint` & `# @bind` contracts from `rig.json` whenever present.
 * - Automatically binds semantic parts (`head/beak/eyes/crown`, `left_wing/right_wing`,
 *   `left_ear/right_ear`, `tail`, `body/breast`, `legs/talons`) and computes exact geometric
 *   bounding-box pivots when `# @joint` is omitted—preventing detached facial features or
 *   misaligned humanoid joints on creatures and custom assets.
 * - Uses `joint.attach(part)` to preserve world transforms while reparenting parts onto pivots.
 */
export function buildAutoRig(
  modelScene: THREE.Object3D,
  rigConfig?: ModelRigConfig | null,
): AutoRigInstance {
  const root = new THREE.Group();
  root.name = "nuwa_autorig_root";

  modelScene.updateMatrixWorld(true);
  const wholeModelBox = new THREE.Box3().setFromObject(modelScene);

  // Step 1: Collect candidate bindable nodes & assign each to a target joint BEFORE building pivots
  const assignments = new Map<JointName, THREE.Object3D[]>();
  const assignNode = (joint: JointName, node: THREE.Object3D) => {
    const list = assignments.get(joint) || [];
    list.push(node);
    assignments.set(joint, list);
  };

  const assignedSet = new Set<THREE.Object3D>();
  let boundPartsCount = 0;

  const charRoot = modelScene.getObjectByName("char") || modelScene;
  const candidateNodes = [...charRoot.children];

  for (const node of candidateNodes) {
    if (!nodeHasMesh(node)) continue;
    const explicitJoint = rigConfig?.partToJoint?.[node.name];
    const groupJoint = DEFAULT_GROUP_TO_JOINT[node.name];
    const semanticJoint = inferJointFromPartName(node.name);
    const targetJoint = explicitJoint || groupJoint || semanticJoint;

    if (targetJoint && JOINT_PARENTS[targetJoint] !== undefined) {
      assignNode(targetJoint, node);
      assignedSet.add(node);
      boundPartsCount++;
    }
  }

  // Fallback for explicit `partToJoint` entries nested deeper inside groups
  if (rigConfig?.partToJoint) {
    for (const [partName, jointName] of Object.entries(rigConfig.partToJoint)) {
      const node = modelScene.getObjectByName(partName);
      if (!node || assignedSet.has(node) || !JOINT_PARENTS[jointName]) continue;
      // Skip if an ancestor is already assigned
      let ancestorAssigned = false;
      let cur = node.parent;
      while (cur) {
        if (assignedSet.has(cur)) {
          ancestorAssigned = true;
          break;
        }
        cur = cur.parent;
      }
      if (!ancestorAssigned) {
        assignNode(jointName, node);
        assignedSet.add(node);
        boundPartsCount++;
      }
    }
  }

  // Any remaining unassigned mesh-bearing top-level children attach to `chest` (if chest exists) or `hips`
  const leftovers: THREE.Object3D[] = [];
  for (const child of [...charRoot.children]) {
    if (!assignedSet.has(child) && nodeHasMesh(child)) {
      leftovers.push(child);
    }
  }
  if (charRoot !== modelScene) {
    for (const child of [...modelScene.children]) {
      if (child !== charRoot && !assignedSet.has(child) && nodeHasMesh(child)) {
        leftovers.push(child);
      }
    }
  }

  const fallbackTarget: JointName = assignments.has("chest") ? "chest" : "hips";
  for (const leftover of leftovers) {
    assignNode(fallbackTarget, leftover);
    assignedSet.add(leftover);
  }

  // Step 2: Determine active joints (explicitly configured joints + joints with parts + their ancestors)
  const hasExplicitRig = Boolean(rigConfig?.joints && Object.keys(rigConfig.joints).length > 0);
  const activeJoints = new Set<JointName>(["hips"]);

  const activateWithAncestors = (j: JointName) => {
    let cur: JointName | null = j;
    while (cur) {
      activeJoints.add(cur);
      cur = JOINT_PARENTS[cur];
    }
  };

  if (hasExplicitRig && rigConfig?.joints) {
    for (const j of Object.keys(rigConfig.joints) as JointName[]) {
      if (JOINT_PARENTS[j] !== undefined) activateWithAncestors(j);
    }
  }
  for (const j of assignments.keys()) {
    activateWithAncestors(j);
  }

  // Step 3: Resolve joint world positions (explicit `rig.json` > geometric bbox inference > default)
  const worldPos = {} as Record<JointName, THREE.Vector3>;
  for (const jointName of ORDERED_JOINTS) {
    const fromConfig = rigConfig?.joints?.[jointName];
    if (fromConfig?.three) {
      worldPos[jointName] = new THREE.Vector3(...fromConfig.three);
      continue;
    }
    if (fromConfig?.sculta) {
      worldPos[jointName] = scultaToThree(...fromConfig.sculta);
      continue;
    }

    const boundNodes = assignments.get(jointName);
    if (boundNodes && boundNodes.length > 0 && !wholeModelBox.isEmpty()) {
      const box = computeCombinedBox(boundNodes);
      if (box) {
        worldPos[jointName] = inferPivotFromBox(jointName, box, wholeModelBox);
        continue;
      }
    }

    if (!hasExplicitRig && !wholeModelBox.isEmpty()) {
      // Scale fallback joint linearly to the loaded model's height so unconfigured joints never float far away
      const mCenter = new THREE.Vector3();
      const mSize = new THREE.Vector3();
      wholeModelBox.getCenter(mCenter);
      wholeModelBox.getSize(mSize);
      const scaleY = mSize.y > 0.05 ? mSize.y / 1.35 : 1.0;
      const def = scultaToThree(...DEFAULT_SCULTA_JOINTS[jointName]);
      worldPos[jointName] = new THREE.Vector3(
        mCenter.x + def.x * scaleY,
        wholeModelBox.min.y + def.y * scaleY,
        mCenter.z + def.z * scaleY,
      );
    } else {
      worldPos[jointName] = scultaToThree(...DEFAULT_SCULTA_JOINTS[jointName]);
    }
  }

  // Step 4: Construct nested Group hierarchy with local offsets relative to parent joint
  const joints = {} as Record<JointName, THREE.Group>;
  const restPositions = {} as Record<JointName, THREE.Vector3>;

  for (const name of ORDERED_JOINTS) {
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

  // Step 5: Reparent assigned parts cleanly onto their joints using `joint.attach(node)`
  root.updateMatrixWorld(true);
  for (const [jointName, nodes] of assignments.entries()) {
    for (const node of nodes) {
      joints[jointName].attach(node);
    }
  }

  // Step 6: Build X-ray skeleton debug overlay (only active joints & bones!)
  const activeOrderedJoints = ORDERED_JOINTS.filter((j) => activeJoints.has(j));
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

  const jointMarkers = {} as Partial<Record<JointName, THREE.Mesh>>;
  for (const name of activeOrderedJoints) {
    const marker = new THREE.Mesh(jointSphereGeo, name === "hips" ? rootJointMat : jointMat);
    marker.renderOrder = 999;
    marker.userData.__isRigHelper = true;
    skeletonOverlay.add(marker);
    jointMarkers[name] = marker;
  }

  const bonePairs: [JointName, JointName][] = [];
  for (const name of activeOrderedJoints) {
    const parent = JOINT_PARENTS[name];
    if (parent && activeJoints.has(parent)) bonePairs.push([parent, name]);
  }

  const bonePositions = new Float32Array(Math.max(1, bonePairs.length) * 2 * 3);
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

    for (const name of activeOrderedJoints) {
      const marker = jointMarkers[name];
      if (!marker) continue;
      joints[name].getWorldPosition(tmpPosA).applyMatrix4(invRoot);
      marker.position.copy(tmpPosA);
    }

    const posAttr = boneGeo.getAttribute("position") as THREE.BufferAttribute;
    let idx = 0;
    for (const [parent, child] of bonePairs) {
      const mA = jointMarkers[parent];
      const mB = jointMarkers[child];
      if (!mA || !mB) continue;
      tmpPosA.copy(mA.position);
      tmpPosB.copy(mB.position);
      posAttr.setXYZ(idx++, tmpPosA.x, tmpPosA.y, tmpPosA.z);
      posAttr.setXYZ(idx++, tmpPosB.x, tmpPosB.y, tmpPosB.z);
    }
    posAttr.needsUpdate = true;
  };

  const resetPose = () => {
    for (const name of ORDERED_JOINTS) {
      joints[name].rotation.set(0, 0, 0);
      joints[name].position.copy(restPositions[name]);
    }
  };

  // Detect whether this rig is a humanoid with separable right arm/wrist or a winged/creature model
  const hasRightArmRig = activeJoints.has("right_elbow") || activeJoints.has("right_wrist");
  const hasSeparateShoulders = activeJoints.has("left_shoulder") && activeJoints.has("right_shoulder");

  /**
   * Deterministic procedural animation clips driven strictly by `timeSec`
   * (shared between real-time Vite viewer and deterministic Remotion renders).
   *
   * Sign convention in Three.js Y-up (character facing +Z, left = -X, right = +X):
   * - Left arm/wing raise outward/up:  rotation.z < 0
   * - Right arm/wing raise outward/up: rotation.z > 0
   * - Forward pitch (nod/bow): rotation.x > 0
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

      // Subtle ear twitch (bunnies / animals)
      joints.left_ear.rotation.x = Math.sin(timeSec * 2.1) * 0.08;
      joints.right_ear.rotation.x = Math.sin(timeSec * 2.1 + 0.4) * 0.08;

      // Graceful tail sway (phoenix / animals)
      joints.tail.rotation.x = breathe * 0.09;
      joints.tail.rotation.y = sway * 0.14;

      // Relaxed arms/wings breathing sway (symmetric opposite signs on Z!)
      joints.left_shoulder.rotation.z = 0.08 + breathe * 0.05;
      joints.right_shoulder.rotation.z = -0.08 - breathe * 0.05;
      joints.left_elbow.rotation.x = -0.14;
      joints.right_elbow.rotation.x = -0.14;
    } else if (action === "wave") {
      const waveCycle = Math.sin(timeSec * 7.5);
      const subtleBob = Math.sin(timeSec * 3.75);

      if (hasRightArmRig) {
        // Humanoid friendly right-hand wave (+X arm raised up & forward)
        joints.hips.position.y = restPositions.hips.y + Math.abs(subtleBob) * 0.012;
        joints.chest.rotation.z = -0.06;
        joints.chest.rotation.y = -0.08;
        joints.head.rotation.z = 0.1;
        joints.head.rotation.y = 0.08;
        joints.head.rotation.x = -0.04 + subtleBob * 0.03;

        joints.right_shoulder.rotation.z = 1.48;
        joints.right_shoulder.rotation.x = -0.22;
        joints.right_elbow.rotation.z = 0.55 + waveCycle * 0.42;
        joints.right_elbow.rotation.x = -0.18;
        joints.right_wrist.rotation.z = waveCycle * 0.25;

        joints.left_shoulder.rotation.z = 0.22;
        joints.left_elbow.rotation.z = -0.12;
        joints.left_elbow.rotation.x = -0.18;
      } else {
        // Winged / creature greeting: majestic wing flap + cheerful head nod + tail fan + perked ears
        const flap = Math.sin(timeSec * 5.2);
        joints.hips.position.y = restPositions.hips.y + (0.5 + 0.5 * flap) * 0.035;
        joints.chest.rotation.x = -0.08 + flap * 0.06;
        joints.head.rotation.x = -0.1 + subtleBob * 0.08;
        joints.head.rotation.y = Math.sin(timeSec * 2.2) * 0.14;
        if (hasSeparateShoulders) {
          joints.left_shoulder.rotation.z = -0.35 * flap - 0.18;
          joints.right_shoulder.rotation.z = 0.35 * flap + 0.18;
        }
        joints.left_ear.rotation.z = -0.16 - 0.12 * flap;
        joints.right_ear.rotation.z = 0.16 + 0.12 * flap;
        joints.tail.rotation.x = -0.18 - 0.16 * flap;
      }
    } else if (action === "jump") {
      const cycle = (timeSec * 1.4) % 1;
      const arc = Math.sin(cycle * Math.PI);
      const lift = Math.pow(Math.max(0, arc), 1.35) * 0.28;
      const squash = cycle < 0.15 ? -0.05 * Math.sin((cycle / 0.15) * Math.PI) : 0;

      joints.hips.position.y = restPositions.hips.y + lift + squash;
      joints.chest.rotation.x = -arc * 0.12;
      joints.head.rotation.x = -arc * 0.14;

      // Ears perk eagerly upward on jump (great for bunnies!)
      joints.left_ear.rotation.x = -0.28 * arc;
      joints.right_ear.rotation.x = -0.28 * arc;
      joints.left_ear.rotation.z = -0.12 * arc;
      joints.right_ear.rotation.z = 0.12 * arc;

      // Tail trails gracefully downward during ascent
      joints.tail.rotation.x = -0.32 * arc;

      // Arms / wings celebrate or flap upward (opposite Z signs: left < 0, right > 0)
      const shoulderLift = hasRightArmRig ? 1.25 : 0.65;
      joints.left_shoulder.rotation.z = -shoulderLift * arc - 0.15;
      joints.right_shoulder.rotation.z = shoulderLift * arc + 0.15;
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
      joints.chest.rotation.x = 0.45 * t;
      joints.head.rotation.x = 0.25 * t;
      joints.left_ear.rotation.x = 0.18 * t;
      joints.right_ear.rotation.x = 0.18 * t;
      joints.tail.rotation.x = 0.28 * t;

      // Arms / wings sweep gently back while bowing
      joints.left_shoulder.rotation.z = 0.24 * t;
      joints.right_shoulder.rotation.z = -0.24 * t;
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
    jointCount: activeOrderedJoints.length,
    setSkeletonVisible: (visible: boolean) => {
      skeletonOverlay.visible = visible;
      if (visible) updateSkeletonOverlay();
    },
    updateSkeletonOverlay,
    resetPose,
    applyAction,
  };
}
