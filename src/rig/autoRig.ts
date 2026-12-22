import * as THREE from "three";

export type ModelArchetype = "biped" | "quadruped" | "avian" | "aquatic" | "prop" | "mecha";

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
  | "front_left_leg"
  | "front_right_leg"
  | "rear_left_leg"
  | "rear_right_leg"
  | "tail";

export type ActionName = "idle" | "wave" | "jump" | "bow" | "apose";

export interface RigJointEntry {
  sculta: [number, number, number];
  three: [number, number, number];
}

export interface ModelRigConfig {
  name?: string;
  archetype?: ModelArchetype;
  joints: Partial<Record<JointName, RigJointEntry>>;
  partToJoint?: Record<string, JointName>;
}

/**
 * Default fallback coordinates (Sculta Z-up -> Three.js Y-up).
 * Humanoid 15-joint defaults match `sculta/plush-doll.sculta`.
 */
export const DEFAULT_SCULTA_JOINTS: Record<JointName, [number, number, number]> = {
  hips: [0.0, 0.0, 0.44],
  chest: [0.0, 0.0, 0.62],
  head: [0.0, 0.0, 0.875],
  left_ear: [-0.08, -0.27, 0.62],
  right_ear: [0.08, -0.27, 0.62],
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
  front_left_leg: [-0.095, -0.175, 0.275],
  front_right_leg: [0.095, -0.175, 0.275],
  rear_left_leg: [-0.105, 0.175, 0.285],
  rear_right_leg: [0.105, 0.175, 0.285],
  tail: [0.0, 0.24, 0.34],
};

/**
 * Universal multi-archetype joint parent hierarchy (biped + quadruped + avian + aquatic).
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
  front_left_leg: "chest",
  front_right_leg: "chest",
  left_hip: "hips",
  left_knee: "left_hip",
  left_ankle: "left_knee",
  right_hip: "hips",
  right_knee: "right_hip",
  right_ankle: "right_knee",
  rear_left_leg: "hips",
  rear_right_leg: "hips",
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
  "front_left_leg",
  "front_right_leg",
  "left_hip",
  "left_knee",
  "left_ankle",
  "right_hip",
  "right_knee",
  "right_ankle",
  "rear_left_leg",
  "rear_right_leg",
  "tail",
];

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
  left_fin: "left_shoulder",
  left_forearm: "left_elbow",
  left_hand: "left_wrist",
  right_upper_arm: "right_shoulder",
  right_wing: "right_shoulder",
  wing_right: "right_shoulder",
  right_fin: "right_shoulder",
  right_forearm: "right_elbow",
  right_hand: "right_wrist",
  front_left_leg: "front_left_leg",
  front_right_leg: "front_right_leg",
  rear_left_leg: "rear_left_leg",
  rear_right_leg: "rear_right_leg",
  back_left_leg: "rear_left_leg",
  back_right_leg: "rear_right_leg",
  hind_left_leg: "rear_left_leg",
  hind_right_leg: "rear_right_leg",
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
 * metadata is missing (prevents eyes/beak/crown/ears/wings from detaching onto hips).
 */
function inferJointFromPartName(rawName: string): JointName | null {
  const n = rawName.toLowerCase().trim();
  if (!n) return null;

  if (DEFAULT_GROUP_TO_JOINT[n]) return DEFAULT_GROUP_TO_JOINT[n];

  const isLeft = /(^|_)left($|_)|^l_|_l$|left_/.test(n);
  const isRight = /(^|_)right($|_)|^r_|_r$|right_/.test(n);
  const isFront = /(front|fore)/.test(n);
  const isRear = /(rear|back|hind)/.test(n);

  // Quadruped explicit 4-leg detection
  if (/(leg|paw|hoof)/.test(n) && (isFront || isRear)) {
    if (isFront && isLeft) return "front_left_leg";
    if (isFront && isRight) return "front_right_leg";
    if (isRear && isLeft) return "rear_left_leg";
    if (isRear && isRight) return "rear_right_leg";
  }

  // Ears (separable left/right for bunnies, foxes, cats, dogs)
  if (n.includes("ear")) {
    if (isLeft) return "left_ear";
    if (isRight) return "right_ear";
    return "head";
  }

  // Head & all facial/cranial attachments MUST follow `head` so they never detach!
  if (
    /(head|neck|beak|bill|eye|pupil|snout|rostrum|muzzle|nose|mouth|blush|cheek|crown|crest|comb|hat|beret|helmet|hair|mane|horn|antler|face)/.test(
      n,
    )
  ) {
    return "head";
  }

  // Tail & tail plumes / flukes
  if (/(tail|plume|fluke)/.test(n)) {
    return "tail";
  }

  // Arms, wings, pectoral fins
  if (/(wrist|hand|paw|mitten)/.test(n)) {
    if (isLeft) return "left_wrist";
    if (isRight) return "right_wrist";
  }
  if (/(forearm|elbow|wing_tip|wingtip)/.test(n)) {
    if (isLeft) return "left_elbow";
    if (isRight) return "right_elbow";
  }
  if (/(shoulder|upper_arm|arm|wing|feather|sleeve|fin)/.test(n)) {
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

  // Grounded bases / perches stay on root hips
  if (/(base|perch|rock|pedestal|stand)/.test(n)) {
    return "hips";
  }

  // Torso / body / breast / accessories
  if (/(torso|chest|body|breast|belly|tummy|ruff|collar|scarf|cape|jacket|tunic|shell|btn|button|backpack|saddle|dorsal)/.test(n)) {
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
      return new THREE.Vector3(center.x, box.min.y + size.y * 0.14, center.z);
    case "left_ear":
    case "right_ear":
      return new THREE.Vector3(center.x, box.min.y + size.y * 0.08, center.z);
    case "left_shoulder":
      return new THREE.Vector3(box.max.x - size.x * 0.1, box.min.y + size.y * 0.55, center.z);
    case "right_shoulder":
      return new THREE.Vector3(box.min.x + size.x * 0.1, box.min.y + size.y * 0.55, center.z);
    case "left_elbow":
      return new THREE.Vector3(box.max.x - size.x * 0.15, box.max.y - size.y * 0.15, center.z);
    case "right_elbow":
      return new THREE.Vector3(box.min.x + size.x * 0.15, box.max.y - size.y * 0.15, center.z);
    case "left_wrist":
    case "right_wrist":
      return new THREE.Vector3(center.x, box.max.y - size.y * 0.2, center.z);
    case "front_left_leg":
    case "front_right_leg":
    case "rear_left_leg":
    case "rear_right_leg":
    case "left_hip":
    case "right_hip":
    case "left_knee":
    case "right_knee":
    case "left_ankle":
    case "right_ankle":
      return new THREE.Vector3(center.x, box.max.y - size.y * 0.12, center.z);
    case "tail":
      return new THREE.Vector3(center.x, box.min.y + size.y * 0.25, box.max.z - size.z * 0.12);
    case "chest":
      return new THREE.Vector3(center.x, box.min.y + size.y * 0.42, center.z);
    case "hips":
    default: {
      const mCenter = new THREE.Vector3();
      const mSize = new THREE.Vector3();
      wholeModelBox.getCenter(mCenter);
      wholeModelBox.getSize(mSize);
      return new THREE.Vector3(mCenter.x, wholeModelBox.min.y + mSize.y * 0.34, mCenter.z);
    }
  }
}

function detectArchetype(
  explicit: ModelArchetype | undefined,
  activeJoints: Set<JointName>,
  nodeNames: string[],
): ModelArchetype {
  if (explicit === "biped" || explicit === "quadruped" || explicit === "avian" || explicit === "aquatic") {
    return explicit;
  }

  if (
    activeJoints.has("front_left_leg") ||
    activeJoints.has("front_right_leg") ||
    activeJoints.has("rear_left_leg") ||
    activeJoints.has("rear_right_leg")
  ) {
    return "quadruped";
  }

  const joined = nodeNames.join(" ").toLowerCase();
  if (/(wing|beak|talon|crest|feather|plume)/.test(joined)) return "avian";
  if (/(fluke|dorsal|rostrum|fin)/.test(joined)) return "aquatic";
  return "biped";
}

export interface AutoRigInstance {
  root: THREE.Group;
  archetype: ModelArchetype;
  joints: Record<JointName, THREE.Group>;
  activeJointNames: JointName[];
  restPositions: Record<JointName, THREE.Vector3>;
  skeletonOverlay: THREE.Group;
  boundPartsCount: number;
  jointCount: number;
  setSkeletonVisible: (visible: boolean) => void;
  updateSkeletonOverlay: () => void;
  resetPose: () => void;
  applyAction: (action: ActionName, timeSec: number) => void;
  rebindPart: (obj: THREE.Object3D, targetJoint: JointName) => boolean;
}

/**
 * Build an archetype-aware hierarchical AutoRig around a loaded Sculta GLB scene.
 *
 * Supports `biped` (15-joint humanoid), `quadruped` (4-legged horizontal spine + ears + tail),
 * `avian` (wings + neck/head + tail + perched legs), and `aquatic` (fins + tail fluke).
 */
export function buildAutoRig(
  modelScene: THREE.Object3D,
  rigConfig?: ModelRigConfig | null,
): AutoRigInstance {
  const root = new THREE.Group();
  root.name = "nuwa_autorig_root";

  modelScene.updateMatrixWorld(true);
  const wholeModelBox = new THREE.Box3().setFromObject(modelScene);

  const assignments = new Map<JointName, THREE.Object3D[]>();
  const assignNode = (joint: JointName, node: THREE.Object3D) => {
    const list = assignments.get(joint) || [];
    list.push(node);
    assignments.set(joint, list);
  };

  const assignedSet = new Set<THREE.Object3D>();
  const seenNames: string[] = [];
  let boundPartsCount = 0;

  const charRoot = modelScene.getObjectByName("char") || modelScene;
  const candidateNodes = [...charRoot.children];

  for (const node of candidateNodes) {
    if (!nodeHasMesh(node)) continue;
    seenNames.push(node.name);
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

  if (rigConfig?.partToJoint) {
    for (const [partName, jointName] of Object.entries(rigConfig.partToJoint)) {
      const node = modelScene.getObjectByName(partName);
      if (!node || assignedSet.has(node) || JOINT_PARENTS[jointName] === undefined) continue;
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
        seenNames.push(partName);
        assignNode(jointName, node);
        assignedSet.add(node);
        boundPartsCount++;
      }
    }
  }

  const leftovers: THREE.Object3D[] = [];
  for (const child of [...charRoot.children]) {
    if (!assignedSet.has(child) && nodeHasMesh(child)) leftovers.push(child);
  }
  if (charRoot !== modelScene) {
    for (const child of [...modelScene.children]) {
      if (child !== charRoot && !assignedSet.has(child) && nodeHasMesh(child)) leftovers.push(child);
    }
  }

  const fallbackTarget: JointName = assignments.has("chest") ? "chest" : "hips";
  for (const leftover of leftovers) {
    assignNode(fallbackTarget, leftover);
    assignedSet.add(leftover);
  }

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

  const archetype = detectArchetype(rigConfig?.archetype, activeJoints, seenNames);

  // Resolve joint world positions (explicit `rig.json` > geometric bbox inference > scaled default)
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

  root.updateMatrixWorld(true);
  for (const [jointName, nodes] of assignments.entries()) {
    for (const node of nodes) {
      joints[jointName].attach(node);
    }
  }

  // X-ray skeleton debug overlay (only active joints & bones!)
  const activeOrderedJoints = ORDERED_JOINTS.filter((j) => activeJoints.has(j));
  const skeletonOverlay = new THREE.Group();
  skeletonOverlay.name = "skeleton_xray_overlay";
  skeletonOverlay.visible = false;
  root.add(skeletonOverlay);

  const jointSphereGeo = new THREE.SphereGeometry(0.02, 16, 12);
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

  const applyQuadrupedAction = (action: ActionName, timeSec: number) => {
    if (action === "idle") {
      const breathe = Math.sin(timeSec * 2.4);
      const sway = Math.sin(timeSec * 1.5);
      joints.chest.rotation.x = breathe * 0.03;
      joints.head.rotation.y = Math.sin(timeSec * 1.1) * 0.16;
      joints.head.rotation.z = Math.sin(timeSec * 1.6) * 0.05;
      joints.left_ear.rotation.x = Math.sin(timeSec * 2.4) * 0.1;
      joints.right_ear.rotation.x = Math.sin(timeSec * 2.4 + 0.5) * 0.1;
      joints.tail.rotation.y = sway * 0.28;
      joints.tail.rotation.x = breathe * 0.08;
    } else if (action === "wave") {
      // Quadruped "Perk & Wag": alert perked ears + playful head tilt + excited tail wag + cute front paw lift
      const wag = Math.sin(timeSec * 8.5);
      const perk = 0.5 + 0.5 * Math.sin(timeSec * 3.0);
      joints.head.rotation.z = 0.18 * Math.sin(timeSec * 2.2);
      joints.head.rotation.x = -0.14 * perk;
      joints.left_ear.rotation.x = -0.22 * perk;
      joints.right_ear.rotation.x = -0.22 * perk;
      joints.left_ear.rotation.z = -0.1 * perk;
      joints.right_ear.rotation.z = 0.1 * perk;
      joints.front_right_leg.rotation.x = -0.55 * perk;
      joints.tail.rotation.y = wag * 0.45;
      joints.tail.rotation.x = 0.18;
    } else if (action === "jump") {
      // Authentic quadruped hop / bunny leap!
      const cycle = (timeSec * 1.45) % 1;
      const arc = Math.sin(cycle * Math.PI);
      const lift = Math.pow(Math.max(0, arc), 1.3) * 0.26;
      joints.hips.position.y = restPositions.hips.y + lift;
      joints.hips.rotation.x = -0.22 * Math.cos(cycle * Math.PI) * arc;
      joints.head.rotation.x = -0.14 * arc;
      // Ears perk eagerly upright on takeoff
      joints.left_ear.rotation.x = -0.28 * arc;
      joints.right_ear.rotation.x = -0.28 * arc;
      // Front legs reach forward (-X), rear legs kick backward (+X)
      joints.front_left_leg.rotation.x = -0.68 * arc;
      joints.front_right_leg.rotation.x = -0.68 * arc;
      joints.rear_left_leg.rotation.x = 0.72 * arc;
      joints.rear_right_leg.rotation.x = 0.72 * arc;
      joints.tail.rotation.x = -0.35 * arc;
    } else if (action === "bow") {
      // Playful quadruped play-bow (front chest lowers forward, tail wags high)
      const t = 0.5 - 0.5 * Math.cos(timeSec * 2.2);
      const wag = Math.sin(timeSec * 7.5);
      joints.chest.rotation.x = 0.34 * t;
      joints.head.rotation.x = -0.22 * t;
      joints.front_left_leg.rotation.x = -0.58 * t;
      joints.front_right_leg.rotation.x = -0.58 * t;
      joints.left_ear.rotation.x = -0.18 * t;
      joints.right_ear.rotation.x = -0.18 * t;
      joints.tail.rotation.x = 0.32 * t;
      joints.tail.rotation.y = wag * 0.35 * t;
    }
  };

  const applyAvianAction = (action: ActionName, timeSec: number) => {
    const hasWings = activeJoints.has("left_shoulder") && activeJoints.has("right_shoulder");
    if (action === "idle") {
      const breathe = Math.sin(timeSec * 2.2);
      joints.chest.rotation.x = breathe * 0.04;
      joints.head.rotation.y = Math.sin(timeSec * 1.1) * 0.18;
      joints.head.rotation.x = breathe * 0.05;
      if (hasWings) {
        joints.left_shoulder.rotation.z = -0.06 + breathe * 0.06;
        joints.right_shoulder.rotation.z = 0.06 - breathe * 0.06;
      }
      joints.tail.rotation.x = breathe * 0.09;
    } else if (action === "wave") {
      // Majestic symmetric wing flap + proud crest bob + flowing tail fan
      const flap = Math.sin(timeSec * 5.6);
      joints.chest.rotation.x = -0.08 + flap * 0.07;
      joints.head.rotation.x = -0.08 - flap * 0.06;
      joints.head.rotation.y = Math.sin(timeSec * 1.8) * 0.14;
      if (hasWings) {
        joints.left_shoulder.rotation.z = -0.48 * flap - 0.14;
        joints.right_shoulder.rotation.z = 0.48 * flap + 0.14;
        joints.left_shoulder.rotation.y = 0.15 * flap;
        joints.right_shoulder.rotation.y = -0.15 * flap;
      }
      joints.tail.rotation.x = -0.16 - 0.18 * flap;
    } else if (action === "jump") {
      // Soar takeoff leap with deep wing downstroke
      const cycle = (timeSec * 1.35) % 1;
      const arc = Math.sin(cycle * Math.PI);
      const wingStroke = Math.sin(timeSec * 8.0);
      joints.hips.position.y = restPositions.hips.y + Math.pow(Math.max(0, arc), 1.25) * 0.3;
      joints.chest.rotation.x = 0.14 * arc;
      joints.head.rotation.x = -0.14 * arc;
      if (hasWings) {
        joints.left_shoulder.rotation.z = -0.58 * wingStroke - 0.18 * arc;
        joints.right_shoulder.rotation.z = 0.58 * wingStroke + 0.18 * arc;
      }
      joints.left_hip.rotation.x = 0.45 * arc;
      joints.right_hip.rotation.x = 0.45 * arc;
      joints.tail.rotation.x = -0.28 * arc;
    } else if (action === "bow") {
      // Noble avian salute bow
      const t = 0.5 - 0.5 * Math.cos(timeSec * 2.0);
      joints.chest.rotation.x = 0.38 * t;
      joints.head.rotation.x = 0.28 * t;
      if (hasWings) {
        joints.left_shoulder.rotation.z = 0.24 * t;
        joints.right_shoulder.rotation.z = -0.24 * t;
        joints.left_shoulder.rotation.y = -0.28 * t;
        joints.right_shoulder.rotation.y = 0.28 * t;
      }
      joints.tail.rotation.x = 0.24 * t;
    }
  };

  const applyAquaticAction = (action: ActionName, timeSec: number) => {
    const swim = Math.sin(timeSec * 4.2);
    if (action === "idle") {
      joints.chest.rotation.x = Math.sin(timeSec * 2.0) * 0.04;
      joints.tail.rotation.x = Math.sin(timeSec * 3.0) * 0.18;
      joints.left_shoulder.rotation.z = Math.sin(timeSec * 2.6) * 0.14;
      joints.right_shoulder.rotation.z = -Math.sin(timeSec * 2.6) * 0.14;
    } else if (action === "wave") {
      joints.chest.rotation.y = swim * 0.14;
      joints.tail.rotation.x = Math.sin(timeSec * 6.0) * 0.38;
      joints.left_shoulder.rotation.z = -0.25 + swim * 0.28;
      joints.right_shoulder.rotation.z = 0.25 - swim * 0.28;
    } else if (action === "jump") {
      const cycle = (timeSec * 1.2) % 1;
      const arc = Math.sin(cycle * Math.PI);
      joints.hips.position.y = restPositions.hips.y + arc * 0.28;
      joints.chest.rotation.x = -0.35 * Math.cos(cycle * Math.PI) * arc;
      joints.tail.rotation.x = Math.sin(timeSec * 8.0) * 0.42;
    } else if (action === "bow") {
      const t = 0.5 - 0.5 * Math.cos(timeSec * 2.2);
      joints.chest.rotation.x = 0.28 * t;
      joints.tail.rotation.x = -0.3 * t;
    }
  };

  const applyBipedAction = (action: ActionName, timeSec: number) => {
    if (action === "idle") {
      const breathe = Math.sin(timeSec * 2.4);
      const sway = Math.sin(timeSec * 1.2);
      joints.hips.position.y = restPositions.hips.y + breathe * 0.008;
      joints.chest.rotation.x = breathe * 0.035;
      joints.chest.rotation.y = sway * 0.05;
      joints.head.rotation.y = Math.sin(timeSec * 1.2 - 0.5) * 0.12;
      joints.head.rotation.z = Math.sin(timeSec * 1.6) * 0.04;
      joints.left_ear.rotation.x = Math.sin(timeSec * 2.1) * 0.08;
      joints.right_ear.rotation.x = Math.sin(timeSec * 2.1 + 0.4) * 0.08;
      joints.tail.rotation.y = sway * 0.16;
      joints.left_shoulder.rotation.z = 0.08 + breathe * 0.04;
      joints.right_shoulder.rotation.z = -0.08 - breathe * 0.04;
      joints.left_elbow.rotation.x = -0.14;
      joints.right_elbow.rotation.x = -0.14;
    } else if (action === "wave") {
      const waveCycle = Math.sin(timeSec * 7.5);
      const subtleBob = Math.sin(timeSec * 3.75);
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
    } else if (action === "jump") {
      const cycle = (timeSec * 1.4) % 1;
      const arc = Math.sin(cycle * Math.PI);
      const lift = Math.pow(Math.max(0, arc), 1.35) * 0.28;
      const squash = cycle < 0.15 ? -0.05 * Math.sin((cycle / 0.15) * Math.PI) : 0;

      joints.hips.position.y = restPositions.hips.y + lift + squash;
      joints.chest.rotation.x = -arc * 0.12;
      joints.head.rotation.x = -arc * 0.14;
      joints.left_ear.rotation.x = -0.25 * arc;
      joints.right_ear.rotation.x = -0.25 * arc;

      joints.left_shoulder.rotation.z = -1.25 * arc - 0.15;
      joints.right_shoulder.rotation.z = 1.25 * arc + 0.15;
      joints.left_elbow.rotation.x = -0.35 * arc;
      joints.right_elbow.rotation.x = -0.35 * arc;

      joints.left_hip.rotation.x = -0.55 * arc;
      joints.right_hip.rotation.x = -0.55 * arc;
      joints.left_knee.rotation.x = 0.85 * arc;
      joints.right_knee.rotation.x = 0.85 * arc;
    } else if (action === "bow") {
      const t = 0.5 - 0.5 * Math.cos(timeSec * 2.2);
      joints.hips.position.y = restPositions.hips.y - 0.025 * t;
      joints.chest.rotation.x = 0.48 * t;
      joints.head.rotation.x = 0.28 * t;
      joints.left_shoulder.rotation.z = 0.26 * t;
      joints.right_shoulder.rotation.z = -0.26 * t;
      joints.left_shoulder.rotation.x = 0.22 * t;
      joints.right_shoulder.rotation.x = 0.22 * t;
      joints.left_knee.rotation.x = 0.12 * t;
      joints.right_knee.rotation.x = 0.12 * t;
    }
  };

  const applyPropAction = (action: ActionName, timeSec: number) => {
    if (action === "idle") {
      // Smooth studio turntable showcase rotation + subtle floating shimmer on upper body
      joints.hips.rotation.y = timeSec * 0.55;
      joints.chest.position.y = restPositions.chest.y + Math.sin(timeSec * 2.0) * 0.004;
    } else if (action === "wave") {
      // Showcase 360 display spin with gentle inspection tilt
      joints.hips.rotation.y = timeSec * 1.15;
      joints.chest.rotation.z = Math.sin(timeSec * 2.4) * 0.08;
    } else if (action === "jump") {
      // Levitate & inspect hover bounce
      const cycle = (timeSec * 1.1) % 1;
      const arc = Math.sin(cycle * Math.PI);
      joints.hips.position.y = restPositions.hips.y + Math.pow(Math.max(0, arc), 1.2) * 0.14;
      joints.hips.rotation.y = timeSec * 0.85;
    } else if (action === "bow") {
      // Gentle forward presentation tilt toward camera
      const t = 0.5 - 0.5 * Math.cos(timeSec * 2.0);
      joints.chest.rotation.x = 0.24 * t;
      joints.hips.rotation.y = Math.sin(timeSec * 1.1) * 0.28;
    }
  };

  const applyMechaAction = (action: ActionName, timeSec: number) => {
    // Crisp servo-driven articulated mecha choreography (reuses 15-joint hierarchy with mechanical poise)
    if (action === "idle") {
      const pulse = Math.sin(timeSec * 2.0);
      joints.hips.position.y = restPositions.hips.y + pulse * 0.006;
      joints.chest.rotation.x = pulse * 0.025;
      joints.head.rotation.y = Math.sin(timeSec * 0.9) * 0.18;
      joints.left_shoulder.rotation.z = 0.06;
      joints.right_shoulder.rotation.z = -0.06;
      joints.left_elbow.rotation.x = -0.22;
      joints.right_elbow.rotation.x = -0.22;
    } else if (action === "wave") {
      // Crisp mecha salute + arm sweep
      const servo = Math.sin(timeSec * 6.0);
      joints.chest.rotation.y = -0.10;
      joints.head.rotation.y = 0.10;
      joints.right_shoulder.rotation.z = 1.42;
      joints.right_shoulder.rotation.x = -0.18;
      joints.right_elbow.rotation.z = 0.52 + servo * 0.30;
      joints.right_wrist.rotation.z = servo * 0.18;
      joints.left_shoulder.rotation.z = 0.16;
      joints.left_elbow.rotation.x = -0.26;
    } else if (action === "jump") {
      // Thruster boost hover launch
      const cycle = (timeSec * 1.25) % 1;
      const arc = Math.sin(cycle * Math.PI);
      joints.hips.position.y = restPositions.hips.y + Math.pow(Math.max(0, arc), 1.15) * 0.32;
      joints.chest.rotation.x = 0.10 * arc;
      joints.left_shoulder.rotation.z = -0.65 * arc - 0.12;
      joints.right_shoulder.rotation.z = 0.65 * arc + 0.12;
      joints.left_hip.rotation.x = -0.28 * arc;
      joints.right_hip.rotation.x = -0.28 * arc;
      joints.left_knee.rotation.x = 0.48 * arc;
      joints.right_knee.rotation.x = 0.48 * arc;
    } else if (action === "bow") {
      // Formal armored salute bow
      const t = 0.5 - 0.5 * Math.cos(timeSec * 2.0);
      joints.chest.rotation.x = 0.36 * t;
      joints.head.rotation.x = 0.22 * t;
      joints.left_shoulder.rotation.z = 0.18 * t;
      joints.right_shoulder.rotation.z = -0.18 * t;
    }
  };

  const applyAction = (action: ActionName, timeSec: number) => {
    resetPose();
    if (action === "apose") {
      updateSkeletonOverlay();
      return;
    }
    if (archetype === "quadruped") {
      applyQuadrupedAction(action, timeSec);
    } else if (archetype === "avian") {
      applyAvianAction(action, timeSec);
    } else if (archetype === "aquatic") {
      applyAquaticAction(action, timeSec);
    } else if (archetype === "prop") {
      applyPropAction(action, timeSec);
    } else if (archetype === "mecha") {
      applyMechaAction(action, timeSec);
    } else {
      applyBipedAction(action, timeSec);
    }
    updateSkeletonOverlay();
  };

  updateSkeletonOverlay();

  const rebindPart = (obj: THREE.Object3D, targetJoint: JointName): boolean => {
    const targetGroup = joints[targetJoint];
    if (!targetGroup || !obj) return false;
    resetPose();
    root.updateMatrixWorld(true);
    targetGroup.attach(obj);
    updateSkeletonOverlay();
    return true;
  };

  return {
    root,
    archetype,
    joints,
    activeJointNames: [...activeOrderedJoints],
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
    rebindPart,
  };
}
