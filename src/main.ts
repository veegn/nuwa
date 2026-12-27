import "./style.css";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { TransformControls } from "three/examples/jsm/controls/TransformControls.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import {
  buildAutoRig,
  type ActionName,
  type AutoRigInstance,
  type JointName,
  type ModelArchetype,
  type ModelRigConfig,
} from "./rig/autoRig";
import {
  applyMaterialPreset,
  type MaterialPresetId,
  type PartMaterialOverridesMap,
} from "./materials/presets";
import { createTheatreCameraRig, type TheatreCameraRig } from "./camera/theatreRig";
import { LiveScultaDraftRenderer } from "./viewer/liveScultaDraft";
import { runWebglRigSelfCheck, type WebglRigSelfCheckReport } from "./rig/rigSelfCheck";
import {
  createAssistantTurnView,
  createUserBubbleElement,
  type AgentArtifactAction,
  type AgentTurnView,
} from "./chat/agentChatUi";

type CameraViewMode = "front" | "iso" | "side" | "top" | "theatre";

interface CcReferenceDto {
  id: string;
  provider: "image-llm" | "sketchfab" | "polyhaven" | "polypizza" | "custom-url";
  title: string;
  author: string;
  license: "CC0" | "CC-BY" | "VISUAL-REF";
  licenseLabel: string;
  attribution: string;
  sourceUrl: string;
  thumbnailUrl: string;
  imageUrl?: string;
  downloadGlbUrl?: string;
  faceCount?: number;
  tags: string[];
  supportsKitbash: boolean;
}

interface JobEventDto {
  ts: string;
  stage: string;
  message: string;
  data?: Record<string, unknown>;
}

interface JobStreamDto {
  ts: string;
  kind: "code" | "thought" | "status";
  content: string;
  parts?: string[];
  fullCode?: string;
}

interface ReferenceConsistencyDto {
  hasReference: boolean;
  referenceKind?: "turnaround-4view" | "single-view";
  hasBackView?: boolean;
  consistencyScore: number;
  frontMatch: "high" | "medium" | "low" | "na";
  sideMatch: "high" | "medium" | "low" | "na";
  backMatch: "high" | "medium" | "low" | "na";
  matchedFeatures: string[];
  mismatchedFeatures: string[];
}

interface VisualCritiqueDto {
  mode: "vlm" | "deterministic_fallback" | "deterministic";
  verificationStatus?: "verified" | "unverified";
  unverifiedReason?: string;
  referenceKind?: "turnaround-4view" | "single-view";
  hasBackView?: boolean;
  model?: string;
  pass: boolean;
  threshold: number;
  scores: {
    silhouette: number;
    proportion: number;
    partSeparation: number;
    grounding: number;
    palette: number;
    referenceConsistency?: number;
    overall: number;
  };
  referenceComparison?: ReferenceConsistencyDto;
  summary: string;
  issues: string[];
  elapsedMs: number;
}

interface HitlCheckpointDto {
  kind: "plan_confirm" | "visual_qa";
  title: string;
  message: string;
  createdAt: string;
  plan?: {
    archetype: ModelArchetype;
    templateLabel: string;
    checklist: string[];
    prompt: string;
    candidates: CcReferenceDto[];
    selectedReferenceId: string | null;
    remixMode: "rebuild" | "kitbash";
  };
  visualQa?: {
    iteration: number;
    previewUrl: string;
    modelUrl: string;
    rigUrl?: string;
    referenceThumbUrl?: string;
    checkedParts: number;
    jointCount: number;
    warnings: string[];
    visualCritique?: VisualCritiqueDto;
    bestSnapshotRestored?: { iteration: number; compositeScore: number };
    versionComparison?: VersionComparisonDto;
  };
}

interface AddonsTransformDto {
  position: [number, number, number];
  rotation: [number, number, number];
  scale: [number, number, number];
}

interface VersionComparisonDto {
  parentJobId: string;
  parentVersion: number;
  parentOverall?: number;
  currentOverall?: number;
  overallDelta?: number;
  parentReferenceConsistency?: number;
  currentReferenceConsistency?: number;
  referenceConsistencyDelta?: number;
  parentRigScore?: number;
  currentRigScore?: number;
  rigScoreDelta?: number;
  regressed: boolean;
  regressionReasons: string[];
  bestLineageJobId: string;
  bestLineageVersion: number;
  bestLineageOverall?: number;
  bestLineageReferenceConsistency?: number;
}

interface SaasJobDto {
  id: string;
  name: string;
  mode: string;
  status: "queued" | "running" | "waiting_for_input" | "succeeded" | "failed" | "cancelled";
  videoStatus?: string;
  preset?: string;
  prompt?: string;
  parentJobId?: string;
  rootJobId?: string;
  version?: number;
  editInstruction?: string;
  interactive?: boolean;
  checkpoint?: HitlCheckpointDto | null;
  addonsTransform?: AddonsTransformDto;
  createdAt: string;
  elapsedMs?: number;
  summary?: string;
  error?: string;
  referenceAsset?: CcReferenceDto;
  effectiveRemixMode?: "rebuild" | "kitbash";
  referenceConsistencyThreshold?: number;
  autoConsistencyRetryCount?: number;
  autoTriggeredByConsistency?: boolean;
  autoFollowUpJobId?: string;
  telemetry?: {
    watertight: boolean;
    checkedParts: number;
    jointCount: number;
    rigQa?: {
      ok: boolean;
      score: number;
      unboundCount: number;
    };
    visualCritique?: VisualCritiqueDto;
    bestSnapshotRestored?: { iteration: number; compositeScore: number };
    versionComparison?: VersionComparisonDto;
  };
  artifacts: Record<string, string>;
  events?: JobEventDto[];
}

interface NuwaQaHandle {
  ready: boolean;
  jointCount: number;
  boundPartsCount: number;
  meshCount: number;
  getState: () => {
    action: ActionName;
    preset: MaterialPresetId;
    cameraMode: CameraViewMode;
    skeletonVisible: boolean;
  };
  setAction: (action: ActionName, freezeAtSec?: number) => void;
  setPreset: (preset: MaterialPresetId) => void;
  setSkeletonVisible: (visible: boolean) => void;
  setCameraView: (mode: CameraViewMode) => void;
  loadAsset: (modelUrl: string, rigUrl?: string) => Promise<void>;
  previewLiveDraftCode: (code: string) => { partCount: number; newestPart: string | null };
  clearLiveDraft: () => void;
  runRigSelfCheck: () => WebglRigSelfCheckReport | null;
}

declare global {
  interface Window {
    __NUWA_QA__?: NuwaQaHandle;
  }
}

const CAMERA_VIEWS: Record<
  Exclude<CameraViewMode, "theatre">,
  { pos: [number, number, number]; target: [number, number, number] }
> = {
  front: { pos: [0, 0.92, 2.55], target: [0, 0.68, 0] },
  iso: { pos: [1.85, 1.48, 2.35], target: [0, 0.76, 0] },
  side: { pos: [2.45, 0.92, 0.05], target: [0, 0.68, 0] },
  top: { pos: [0, 3.15, 0.08], target: [0, 0.55, 0] },
};

async function initStudio() {
  const appShellEl = document.getElementById("app") as HTMLElement;
  const canvas = document.getElementById("studio-canvas") as HTMLCanvasElement;
  const viewportStage = document.getElementById("viewport-stage") as HTMLElement;
  const telemetryEl = document.getElementById("telemetry") as HTMLDivElement;
  const webglFallbackEl = document.getElementById("webgl-fallback") as HTMLElement;
  const webglFallbackMsgEl = document.getElementById("webgl-fallback-msg") as HTMLElement;
  const webglRetryBtn = document.getElementById("btn-webgl-retry") as HTMLButtonElement;
  const webglOpenSettingsBtn = document.getElementById("btn-webgl-open-settings") as HTMLButtonElement;
  const axisGizmoEl = document.getElementById("axis-gizmo") as HTMLElement;

  const getStageSize = () => ({
    width: Math.max(1, viewportStage?.clientWidth || window.innerWidth),
    height: Math.max(1, viewportStage?.clientHeight || window.innerHeight),
  });

  // Safe CPU-only Three.js containers (never require a WebGL context until initWebglRenderer runs!)
  const scene = new THREE.Scene();
  const initSize = getStageSize();
  const camera = new THREE.PerspectiveCamera(36, initSize.width / initSize.height, 0.05, 50);
  camera.position.set(...CAMERA_VIEWS.front.pos);

  let renderer: THREE.WebGLRenderer | null = null;
  let controls: OrbitControls | null = null;
  let webglAvailable = false;
  let animateLoopStarted = false;

  // Soft 3-point studio lighting tailored for plush sheen & clearcoat eye highlights
  const hemiLight = new THREE.HemisphereLight(0xfffaf0, 0x7b8196, 1.15);
  scene.add(hemiLight);

  const keyLight = new THREE.DirectionalLight(0xfff5e4, 2.1);
  keyLight.position.set(2.4, 4.2, 3.2);
  keyLight.castShadow = true;
  keyLight.shadow.mapSize.set(2048, 2048);
  keyLight.shadow.camera.near = 0.5;
  keyLight.shadow.camera.far = 14;
  keyLight.shadow.camera.left = -2;
  keyLight.shadow.camera.right = 2;
  keyLight.shadow.camera.top = 2.5;
  keyLight.shadow.camera.bottom = -1.5;
  keyLight.shadow.bias = -0.0005;
  scene.add(keyLight);

  const fillLight = new THREE.DirectionalLight(0xcde2ff, 0.85);
  fillLight.position.set(-3.0, 2.0, 1.8);
  scene.add(fillLight);

  const rimLight = new THREE.DirectionalLight(0xffd8b4, 0.95);
  rimLight.position.set(-1.2, 2.6, -2.8);
  scene.add(rimLight);

  // Studio pedestal & shadow catcher floor strictly at y = 0
  const floorGeo = new THREE.CircleGeometry(4.5, 64);
  const floorMat = new THREE.ShadowMaterial({ opacity: 0.22 });
  const shadowFloor = new THREE.Mesh(floorGeo, floorMat);
  shadowFloor.rotation.x = -Math.PI / 2;
  shadowFloor.position.y = 0;
  shadowFloor.receiveShadow = true;
  scene.add(shadowFloor);

  const ringGeo = new THREE.RingGeometry(0.56, 0.585, 64);
  const ringMat = new THREE.MeshBasicMaterial({
    color: 0x3d405b,
    transparent: true,
    opacity: 0.18,
    side: THREE.DoubleSide,
  });
  const studioRing = new THREE.Mesh(ringGeo, ringMat);
  studioRing.rotation.x = -Math.PI / 2;
  studioRing.position.y = 0.001;
  scene.add(studioRing);

  // Subtle DCC ground reference grid (toggleable via Topbar or 'G' hotkey)
  const studioGrid = new THREE.GridHelper(4.8, 24, 0x6f7488, 0xa8a39a);
  studioGrid.position.y = 0.0005;
  const gridMats = Array.isArray(studioGrid.material) ? studioGrid.material : [studioGrid.material];
  for (const gm of gridMats) {
    gm.transparent = true;
    gm.opacity = 0.24;
  }
  scene.add(studioGrid);

  // Parse URL params for deep-linking / automated QA
  const params = new URLSearchParams(window.location.search);
  const initialModelUrl = params.get("model") || "/nuwa-mascot.glb";
  const initialRigUrl = params.get("rig") || "/nuwa-rig.json";
  const deepLinkJobId = params.get("job")?.trim() || null;
  const hasDeepLinkParams =
    params.has("model") ||
    params.has("job") ||
    params.has("action") ||
    params.has("preset") ||
    params.has("cam") ||
    params.has("skeleton") ||
    params.has("t") ||
    params.get("drawer") === "1" ||
    params.get("inspector") === "1" ||
    params.get("home") === "0";
  // Landing on `/` opens the Start Hub (Open Existing Asset / Create New) instead of displaying the default mascot!
  // Standalone Vite :5173 (browser QA) & explicit deep-links keep direct viewport boot cleanly.
  const shouldShowHomeLauncherOnBoot =
    params.get("home") === "1" || (window.location.port !== "5173" && !hasDeepLinkParams);
  let hasLoadedAnyModel = false;

  let currentAction: ActionName = (params.get("action") as ActionName) || "idle";
  let currentPreset: MaterialPresetId = (params.get("preset") as MaterialPresetId) || "plush";
  let currentCamMode: CameraViewMode = (params.get("cam") as CameraViewMode) || "front";
  let skeletonVisible = params.get("skeleton") === "1";
  let frozenTimeSec: number | null = params.has("t") ? Number(params.get("t")) : null;

  let theatreRig: TheatreCameraRig | null = null;

  const loader = new GLTFLoader();
  let autoRig: AutoRigInstance | null = null;
  let meshCount = 0;

  // Live streaming 3D draft renderer (draws Sculta parts onto the 3D stage as Pi writes code!)
  const liveDraft = new LiveScultaDraftRenderer();
  scene.add(liveDraft.root);
  const draftSculptBadge = document.getElementById("draft-sculpt-badge") as HTMLElement;
  const draftSculptText = document.getElementById("draft-sculpt-text") as HTMLElement;
  let isKitbashAlignActive = false;

  const clearLiveDraftStage = () => {
    liveDraft.clear();
    draftSculptBadge.classList.add("hidden");
    if (autoRig && !isKitbashAlignActive) {
      autoRig.root.visible = true;
    }
  };

  const applyLiveDraftCode = (fullCode: string, keepBaseVisible = false) => {
    const res = liveDraft.updateFromCode(fullCode, clock.getElapsedTime());
    if (res.partCount > 0) {
      viewportEmptyStateEl?.classList.add("hidden");
      if (autoRig && !keepBaseVisible) {
        autoRig.root.visible = false;
      }
      draftSculptBadge.classList.remove("hidden");
      const tailLabel = res.newestPart ? ` · 最新：${res.newestPart}` : "";
      draftSculptText.textContent = `实时 3D 雕塑预览中 · 已绘制 ${res.partCount} 个部件${tailLabel}`;
    }
    return res;
  };

  // Progressive 3D Build-Up Animation state (staggered bottom-to-top scale-in on live job loads)
  interface BuildUpEntry {
    mesh: THREE.Mesh;
    targetScale: THREE.Vector3;
    delaySec: number;
    durationSec: number;
  }
  let buildUpEntries: BuildUpEntry[] = [];
  let buildUpStartSec = 0;
  let buildUpActive = false;
  let liveTurntableActive = false;
  let manualTurntableActive = false;
  let wireframeEnabled = false;
  let gridVisible = true;
  let darkStageEnabled = false;
  let animationPaused = false;
  let pausedAtElapsedSec = 0;

  // Interactive 3D Part Selection & Outliner state
  interface PartEntry {
    name: string;
    mesh: THREE.Mesh;
    jointName: string;
    triangles: number;
  }
  let sceneParts: PartEntry[] = [];
  let selectedMesh: THREE.Mesh | null = null;
  let savedEmissive: { mesh: THREE.Mesh; color: THREE.Color; intensity: number } | null = null;

  const setMeshWireframe = (rootObj: THREE.Object3D | null, enabled: boolean) => {
    if (!rootObj) return;
    rootObj.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh) || obj.userData.__isRigHelper) return;
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const m of mats) {
        if ("wireframe" in m) {
          (m as THREE.MeshStandardMaterial).wireframe = enabled;
        }
      }
    });
  };

  const clearSelectionHighlight = () => {
    if (savedEmissive) {
      const m = Array.isArray(savedEmissive.mesh.material)
        ? savedEmissive.mesh.material[0]
        : savedEmissive.mesh.material;
      if (m && "emissive" in m) {
        (m as THREE.MeshStandardMaterial).emissive.copy(savedEmissive.color);
        (m as THREE.MeshStandardMaterial).emissiveIntensity = savedEmissive.intensity;
      }
      savedEmissive = null;
    }
  };

  const applySelectionHighlight = (mesh: THREE.Mesh | null) => {
    clearSelectionHighlight();
    if (!mesh) return;
    const mat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
    if (mat && "emissive" in mat) {
      const std = mat as THREE.MeshStandardMaterial;
      savedEmissive = {
        mesh,
        color: std.emissive.clone(),
        intensity: std.emissiveIntensity ?? 1,
      };
      std.emissive.setHex(0xe07a5f);
      std.emissiveIntensity = 0.42;
    }
  };

  const inferJointForObject = (obj: THREE.Object3D): string => {
    let cur: THREE.Object3D | null = obj.parent;
    while (cur) {
      if (cur.name && cur.name.startsWith("joint_")) {
        return cur.name.replace(/^joint_/, "");
      }
      cur = cur.parent;
    }
    return "root";
  };

  const computeMeshTriangles = (mesh: THREE.Mesh): number => {
    const geom = mesh.geometry;
    if (!geom) return 0;
    if (geom.index) return Math.round(geom.index.count / 3);
    const pos = geom.getAttribute("position");
    return pos ? Math.round(pos.count / 3) : 0;
  };

  const focusCameraOnObject = (targetObj: THREE.Object3D | null) => {
    if (!webglAvailable || !controls) return;
    if (!targetObj) {
      setCameraView("front");
      return;
    }
    const box = new THREE.Box3().setFromObject(targetObj);
    if (box.isEmpty()) return;
    const center = new THREE.Vector3();
    const size = new THREE.Vector3();
    box.getCenter(center);
    box.getSize(size);
    const maxDim = Math.max(size.x, size.y, size.z, 0.25);
    const dist = Math.max(0.95, maxDim * 2.35);
    const dir = camera.position.clone().sub(controls.target);
    if (dir.lengthSq() < 0.0001) dir.set(0.3, 0.35, 1);
    dir.normalize();
    currentCamMode = "front";
    controls.target.copy(center);
    camera.position.copy(center).addScaledVector(dir, dist);
    controls.update();
  };

  const easeOutBack = (x: number): number => {
    const c1 = 1.70158;
    const c3 = c1 + 1;
    return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2);
  };

  const triggerBuildUpAnimation = (rootObj: THREE.Object3D, nowSec: number) => {
    rootObj.updateMatrixWorld(true);
    const meshes: Array<{ mesh: THREE.Mesh; centerY: number }> = [];
    const tmpBox = new THREE.Box3();
    const tmpCenter = new THREE.Vector3();

    rootObj.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh) || obj.userData.__isRigHelper) return;
      tmpBox.setFromObject(obj);
      tmpBox.getCenter(tmpCenter);
      meshes.push({ mesh: obj, centerY: Number.isFinite(tmpCenter.y) ? tmpCenter.y : 0 });
    });

    // Sort bottom-to-top so base -> legs -> torso -> head -> ears/wings/hat grow upward cleanly
    meshes.sort((a, b) => a.centerY - b.centerY);
    const count = Math.max(1, meshes.length);
    buildUpEntries = meshes.map(({ mesh }, idx) => {
      const targetScale = mesh.scale.clone();
      mesh.scale.set(0.001, 0.001, 0.001);
      return {
        mesh,
        targetScale,
        delaySec: (idx / count) * 0.65,
        durationSec: 0.42,
      };
    });
    buildUpStartSec = nowSec;
    buildUpActive = buildUpEntries.length > 0;
  };

  const setActiveButton = (selector: string, matchAttr: string, value: string) => {
    document.querySelectorAll<HTMLButtonElement>(selector).forEach((btn) => {
      btn.classList.toggle("active", btn.dataset[matchAttr] === value);
    });
  };

  const skeletonBtn = document.getElementById("btn-skeleton") as HTMLButtonElement;
  const rigSelfCheckBtn = document.getElementById("btn-rig-selfcheck") as HTMLButtonElement;
  const rigQaReportEl = document.getElementById("rig-qa-report") as HTMLElement;
  const rigQaScoreEl = document.getElementById("rig-qa-score") as HTMLElement;
  const rigQaListEl = document.getElementById("rig-qa-list") as HTMLUListElement;
  const rigAiFixBtn = document.getElementById("btn-rig-ai-fix") as HTMLButtonElement;
  let lastWebglRigReport: WebglRigSelfCheckReport | null = null;

  const setSkeletonVisible = (visible: boolean) => {
    skeletonVisible = visible;
    autoRig?.setSkeletonVisible(visible);
    skeletonBtn.textContent = `Skeleton X-Ray: ${visible ? "ON" : "OFF"}`;
    skeletonBtn.classList.toggle("active", visible);
  };

  let currentPartMaterials: PartMaterialOverridesMap | null = null;
  let activeConversationId: string | undefined = undefined;

  const setPreset = (preset: MaterialPresetId) => {
    currentPreset = preset;
    clearSelectionHighlight();
    if (autoRig) {
      applyMaterialPreset(autoRig.root, preset, currentPartMaterials);
      if (wireframeEnabled) setMeshWireframe(autoRig.root, true);
    }
    if (selectedMesh) applySelectionHighlight(selectedMesh);
    setActiveButton("[data-preset]", "preset", preset);
    if (preset === "blueprint") {
      viewportStage.style.background = "radial-gradient(circle at 50% 35%, #102542 0%, #081326 100%)";
      viewportStage.classList.add("dark-stage");
    } else if (preset === "cyber-metal") {
      viewportStage.style.background = "radial-gradient(circle at 50% 35%, #1f2738 0%, #0e131e 100%)";
      viewportStage.classList.add("dark-stage");
    } else {
      viewportStage.style.background = "";
      viewportStage.classList.toggle("dark-stage", darkStageEnabled);
    }
  };

  const setAction = (action: ActionName, freezeAt?: number) => {
    currentAction = action;
    frozenTimeSec = typeof freezeAt === "number" ? freezeAt : null;
    setActiveButton("[data-action]", "action", action);
    if (autoRig && frozenTimeSec !== null) {
      autoRig.applyAction(currentAction, frozenTimeSec);
      if (renderer) renderer.render(scene, camera);
    }
  };

  const setCameraView = (mode: CameraViewMode) => {
    currentCamMode = mode;
    setActiveButton("[data-cam]", "cam", mode);
    if (mode !== "theatre" && controls) {
      const cfg = CAMERA_VIEWS[mode];
      camera.position.set(...cfg.pos);
      controls.target.set(...cfg.target);
      controls.update();
    }
  };

  const ACTION_LABELS: Record<ModelArchetype, Record<ActionName, string>> = {
    biped: {
      idle: "Idle 待机",
      wave: "Wave 挥手",
      jump: "Jump 跳跃",
      bow: "Bow 鞠躬",
      apose: "A-Pose 基准",
    },
    quadruped: {
      idle: "Idle 呼吸摇尾",
      wave: "Perk 竖耳摇尾",
      jump: "Hop 四足跳跃",
      bow: "Bow 俯身嬉戏",
      apose: "Rest 基准姿",
    },
    avian: {
      idle: "Idle 停栖呼吸",
      wave: "Flap 展翅扇动",
      jump: "Soar 腾空起飞",
      bow: "Bow 优雅颔首",
      apose: "Rest 基准姿",
    },
    aquatic: {
      idle: "Idle 悠游",
      wave: "Swim 摆鳍游动",
      jump: "Leap 跃出水面",
      bow: "Dive 俯冲",
      apose: "Rest 基准姿",
    },
    prop: {
      idle: "Turn 展台缓转",
      wave: "Spin 360° 展示",
      jump: "Hover 悬浮检视",
      bow: "Tilt 俯角特写",
      apose: "Rest 静态基准",
    },
    mecha: {
      idle: "Idle 机甲待机",
      wave: "Salute 敬礼挥臂",
      jump: "Boost 推进升空",
      bow: "Bow 装甲致礼",
      apose: "A-Pose 基准",
    },
  };

  const syncActionLabels = (archetype: ModelArchetype) => {
    const labels = ACTION_LABELS[archetype] || ACTION_LABELS.biped;
    document.querySelectorAll<HTMLButtonElement>("[data-action]").forEach((btn) => {
      const act = btn.dataset.action as ActionName | undefined;
      if (act && labels[act]) btn.textContent = labels[act];
    });
  };

  const clock = new THREE.Clock();

  // DCC Workbench Elements (Outliner, Inspector, Topbar, Gizmo, Selection)
  const openHomeLauncherBtn = document.getElementById("btn-open-home-launcher") as HTMLButtonElement;
  const viewportEmptyStateEl = document.getElementById("viewport-empty-state") as HTMLElement;
  const emptyOpenHomeBtn = document.getElementById("btn-empty-open-home") as HTMLButtonElement;
  const emptyLoadDemoBtn = document.getElementById("btn-empty-load-demo") as HTMLButtonElement;

  // Home Start Hub Modal (Choose: Open Existing Asset or Create New)
  const homeLauncherModal = document.getElementById("home-launcher-modal") as HTMLElement;
  const closeHomeLauncherBtn = document.getElementById("btn-close-home-launcher") as HTMLButtonElement;
  const launcherLoadDemoBtn = document.getElementById("btn-launcher-load-demo") as HTMLButtonElement;
  const launcherApiSettingsBtn = document.getElementById("btn-launcher-api-settings") as HTMLButtonElement;
  const launcherPromptInput = document.getElementById("launcher-prompt-input") as HTMLTextAreaElement;
  const launcherAutoRefChk = document.getElementById("launcher-auto-ref") as HTMLInputElement;
  const launcherStartCreateBtn = document.getElementById("btn-launcher-start-create") as HTMLButtonElement;
  const launcherNewChatBtn = document.getElementById("btn-launcher-new-chat") as HTMLButtonElement;
  const launcherNewScultaBtn = document.getElementById("btn-launcher-new-sculta") as HTMLButtonElement;
  const launcherRefreshBtn = document.getElementById("btn-launcher-refresh") as HTMLButtonElement;
  const launcherSearchInput = document.getElementById("launcher-search-input") as HTMLInputElement;
  const launcherAssetsGrid = document.getElementById("launcher-assets-grid") as HTMLElement;
  const launcherAssetsCount = document.getElementById("launcher-assets-count") as HTMLElement;
  let latestJobsList: SaasJobDto[] = [];
  let jobsFetchState: "loading" | "ready" | "auth_needed" | "offline" = "loading";

  const topbarAssetName = document.getElementById("topbar-asset-name") as HTMLElement;
  const topbarAssetVer = document.getElementById("topbar-asset-ver") as HTMLElement;
  const topbarJobId = document.getElementById("topbar-job-id") as HTMLButtonElement;

  const copyJobIdWithFeedback = (btn: HTMLElement, jobId: string) => {
    if (!jobId) return;
    void navigator.clipboard?.writeText(jobId).catch(() => undefined);
    btn.classList.add("copied");
    btn.textContent = `✓ 已复制 ${jobId}`;
    window.setTimeout(() => {
      btn.classList.remove("copied");
      btn.textContent = jobId;
    }, 1200);
  };

  topbarJobId.addEventListener("click", () => {
    const id = topbarJobId.dataset.jobId || "";
    if (id) copyJobIdWithFeedback(topbarJobId, id);
  });
  const leftPanelTitle = document.getElementById("left-panel-title") as HTMLElement;
  const outlinerFilterInput = document.getElementById("input-outliner-filter") as HTMLInputElement;
  const showAllPartsBtn = document.getElementById("btn-show-all-parts") as HTMLButtonElement;
  const outlinerSummaryEl = document.getElementById("outliner-summary") as HTMLElement;
  const outlinerTreeEl = document.getElementById("outliner-tree") as HTMLUListElement;
  const jobsListFullEl = document.getElementById("jobs-list-full") as HTMLUListElement;
  const refreshJobsHistoryBtn = document.getElementById("btn-refresh-jobs-history") as HTMLButtonElement;
  const viewportSelPill = document.getElementById("viewport-selection-pill") as HTMLElement;
  const viewportSelName = document.getElementById("viewport-sel-name") as HTMLElement;
  const selAiEditBtn = document.getElementById("btn-sel-ai-edit") as HTMLButtonElement;
  const selClearBtn = document.getElementById("btn-sel-clear") as HTMLButtonElement;
  const inspectorSelBadge = document.getElementById("inspector-sel-badge") as HTMLElement;
  const inspectorEmptyHint = document.getElementById("inspector-empty-hint") as HTMLElement;
  const inspectorPartCard = document.getElementById("inspector-part-card") as HTMLElement;
  const propPartName = document.getElementById("prop-part-name") as HTMLElement;
  const selectPartJoint = document.getElementById("select-part-joint") as HTMLSelectElement;
  const propRebindStatus = document.getElementById("prop-rebind-status") as HTMLElement;
  const propPartTris = document.getElementById("prop-part-tris") as HTMLElement;
  const partFocusBtn = document.getElementById("btn-part-focus") as HTMLButtonElement;
  const partVisibilityBtn = document.getElementById("btn-part-visibility") as HTMLButtonElement;
  const partAiEditBtn = document.getElementById("btn-part-ai-edit") as HTMLButtonElement;
  const hitlModeChk = document.getElementById("chk-hitl-mode") as HTMLInputElement;
  const kitbashAlignBar = document.getElementById("kitbash-align-bar") as HTMLElement;
  const alignResetBtn = document.getElementById("btn-align-reset") as HTMLButtonElement;
  const alignApplyBtn = document.getElementById("btn-align-apply") as HTMLButtonElement;
  const alignExitBtn = document.getElementById("btn-align-exit") as HTMLButtonElement;
  const shadeSolidBtn = document.getElementById("btn-shade-solid") as HTMLButtonElement;
  const shadeWireBtn = document.getElementById("btn-shade-wire") as HTMLButtonElement;
  const toggleGridBtn = document.getElementById("btn-toggle-grid") as HTMLButtonElement;
  const toggleTurntableBtn = document.getElementById("btn-toggle-turntable") as HTMLButtonElement;
  const toggleStageThemeBtn = document.getElementById("btn-toggle-stage-theme") as HTMLButtonElement;
  const focusModelBtn = document.getElementById("btn-focus-model") as HTMLButtonElement;
  const playPauseBtn = document.getElementById("btn-play-pause") as HTMLButtonElement;
  const gizmoLineX = document.getElementById("gizmo-line-x") as SVGLineElement | null;
  const gizmoLineY = document.getElementById("gizmo-line-y") as SVGLineElement | null;
  const gizmoLineZ = document.getElementById("gizmo-line-z") as SVGLineElement | null;
  const gizmoDotX = document.getElementById("gizmo-dot-x") as HTMLButtonElement | null;
  const gizmoDotY = document.getElementById("gizmo-dot-y") as HTMLButtonElement | null;
  const gizmoDotZ = document.getElementById("gizmo-dot-z") as HTMLButtonElement | null;
  const drawer = document.getElementById("saas-drawer") as HTMLElement;
  const toggleDrawerBtn = document.getElementById("btn-saas-drawer") as HTMLButtonElement;
  const hudPanel = document.getElementById("hud-panel") as HTMLElement;
  const drawerBackdropEl = document.getElementById("drawer-backdrop") as HTMLElement;
  const toggleInspectorBtn = document.getElementById("btn-toggle-inspector") as HTMLButtonElement;
  const closeInspectorBtn = document.getElementById("btn-close-inspector") as HTMLButtonElement;
  const zenModeBtn = document.getElementById("btn-zen-mode") as HTMLButtonElement;
  const zenExitPill = document.getElementById("btn-zen-exit") as HTMLButtonElement;
  const apiStatusBtn = document.getElementById("btn-api-status") as HTMLButtonElement;
  const topbarApiDot = document.getElementById("topbar-api-dot") as HTMLElement;
  const topbarApiText = document.getElementById("topbar-api-text") as HTMLElement;
  const shortcutsHelpBtn = document.getElementById("btn-shortcuts-help") as HTMLButtonElement;
  const shortcutsPopover = document.getElementById("shortcuts-popover") as HTMLElement;
  const closeShortcutsBtn = document.getElementById("btn-close-shortcuts") as HTMLButtonElement;

  let isZenMode = false;

  const isOverlayBreakpoint = () => window.innerWidth <= 1024;

  const syncDrawerBackdrop = () => {
    const anyOverlayOpen =
      !isZenMode &&
      isOverlayBreakpoint() &&
      (drawer.classList.contains("open") || hudPanel.classList.contains("open"));
    drawerBackdropEl.classList.toggle("hidden", !anyOverlayOpen);
    toggleDrawerBtn.setAttribute("aria-expanded", String(drawer.classList.contains("open")));
    toggleInspectorBtn.setAttribute("aria-expanded", String(hudPanel.classList.contains("open")));
    toggleInspectorBtn.classList.toggle("active", hudPanel.classList.contains("open"));
  };

  const setInspectorOpen = (open: boolean, persist = true) => {
    if (open && isOverlayBreakpoint()) {
      drawer.classList.remove("open");
      document.querySelectorAll<HTMLButtonElement>("[data-rail-panel]").forEach((b) => b.classList.remove("active"));
    }
    hudPanel.classList.toggle("open", open);
    if (persist) {
      localStorage.setItem("nuwa_inspector_open", open ? "1" : "0");
    }
    syncDrawerBackdrop();
  };

  const setDrawerOpen = (open: boolean, persist = true) => {
    if (open && isOverlayBreakpoint()) {
      hudPanel.classList.remove("open");
    }
    drawer.classList.toggle("open", open);
    if (persist) {
      localStorage.setItem("nuwa_drawer_open", open ? "1" : "0");
    }
    syncDrawerBackdrop();
  };

  const setZenMode = (enabled: boolean) => {
    isZenMode = enabled;
    appShellEl.classList.toggle("zen-mode", enabled);
    zenModeBtn.classList.toggle("active", enabled);
    zenExitPill.classList.toggle("hidden", !enabled);
    syncDrawerBackdrop();
  };

  const renderOutliner = () => {
    const query = (outlinerFilterInput?.value || "").trim().toLowerCase();
    const filtered = query
      ? sceneParts.filter((p) => p.name.toLowerCase().includes(query) || p.jointName.toLowerCase().includes(query))
      : sceneParts;

    outlinerSummaryEl.textContent = `${sceneParts.length} 个可编辑网格部件`;
    outlinerTreeEl.innerHTML = "";
    if (filtered.length === 0) {
      outlinerTreeEl.innerHTML = '<li class="jobs-empty">无匹配部件</li>';
      return;
    }

    for (const part of filtered) {
      const li = document.createElement("li");
      li.className = "outliner-row";
      if (selectedMesh === part.mesh) li.classList.add("selected");
      if (!part.mesh.visible) li.classList.add("hidden-part");
      li.innerHTML = `
        <div class="outliner-row-main">
          <span class="outliner-mesh-icon"></span>
          <span class="outliner-name">${part.name}</span>
          <span class="outliner-joint">${part.jointName}</span>
        </div>
        <button class="outliner-eye" type="button" title="显示/隐藏">${part.mesh.visible ? "👁" : "◌"}</button>
      `;
      li.addEventListener("click", (ev) => {
        if ((ev.target as HTMLElement).classList.contains("outliner-eye")) return;
        selectPartMesh(part.mesh);
      });
      li.addEventListener("dblclick", () => {
        selectPartMesh(part.mesh);
        focusCameraOnObject(part.mesh);
      });
      const eyeBtn = li.querySelector(".outliner-eye") as HTMLButtonElement;
      eyeBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        part.mesh.visible = !part.mesh.visible;
        renderOutliner();
        syncInspectorSelectionUi();
      });
      outlinerTreeEl.appendChild(li);
    }
  };

  const syncInspectorSelectionUi = () => {
    const entry = selectedMesh ? sceneParts.find((p) => p.mesh === selectedMesh) ?? null : null;
    if (!entry) {
      viewportSelPill.classList.add("hidden");
      inspectorPartCard.classList.add("hidden");
      inspectorEmptyHint.classList.remove("hidden");
      inspectorSelBadge.textContent = "全身";
      return;
    }
    viewportSelPill.classList.remove("hidden");
    viewportSelName.textContent = entry.name;
    inspectorEmptyHint.classList.add("hidden");
    inspectorPartCard.classList.remove("hidden");
    inspectorSelBadge.textContent = entry.jointName;
    propPartName.textContent = entry.name;
    propRebindStatus.classList.add("hidden");
    const jointList = autoRig?.activeJointNames ?? (["hips", "chest", "head"] as JointName[]);
    selectPartJoint.innerHTML = jointList
      .map((j) => `<option value="${j}" ${j === entry.jointName ? "selected" : ""}>${j}</option>`)
      .join("");
    propPartTris.textContent = `${entry.triangles.toLocaleString()} tris`;
    partVisibilityBtn.textContent = entry.mesh.visible ? "隐藏部件" : "显示部件";
  };

  const selectPartMesh = (mesh: THREE.Mesh | null) => {
    selectedMesh = mesh;
    applySelectionHighlight(mesh);
    syncInspectorSelectionUi();
    renderOutliner();
    if (mesh && !hudPanel.classList.contains("open")) {
      setInspectorOpen(true, false);
    }
  };

  const rebuildScenePartsAndOutliner = (rootObj: THREE.Object3D) => {
    clearSelectionHighlight();
    selectedMesh = null;
    sceneParts = [];
    let idx = 1;
    rootObj.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh) || obj.userData.__isRigHelper) return;
      const name = obj.name && obj.name.trim() ? obj.name.trim() : `part_${idx++}`;
      sceneParts.push({
        name,
        mesh: obj,
        jointName: inferJointForObject(obj),
        triangles: computeMeshTriangles(obj),
      });
    });
    syncInspectorSelectionUi();
    renderOutliner();
  };

  const runAndRenderRigSelfCheck = (forceShow: boolean): WebglRigSelfCheckReport | null => {
    if (!autoRig) return null;
    const nowT = frozenTimeSec !== null ? frozenTimeSec : clock.getElapsedTime();
    const report = runWebglRigSelfCheck(autoRig, currentAction, nowT);
    lastWebglRigReport = report;
    rigSelfCheckBtn.textContent = `🩺 动作绑骨自检 (${report.score}/100)`;
    rigQaScoreEl.textContent = `Rig QA ${report.score}/100 · ${report.ok ? "PASS" : "需修复"}`;
    rigQaReportEl.classList.toggle("qa-pass", report.ok);
    rigQaReportEl.classList.toggle("qa-fail", !report.ok);
    if (forceShow || !report.ok) {
      rigQaReportEl.classList.remove("hidden");
    }

    rigQaListEl.innerHTML = "";
    for (const item of report.checks) {
      const li = document.createElement("li");
      li.className = `rig-qa-item${item.offendingPart ? " clickable" : ""}`;
      const icon = item.status === "pass" ? "✓" : item.status === "warn" ? "⚠" : "✕";
      li.innerHTML = `
        <div class="rig-qa-item-title">
          <span class="qa-dot-${item.status}">${icon}</span>
          <span>${item.label}</span>
        </div>
        <div class="rig-qa-item-detail">${item.detail}</div>
      `;
      if (item.offendingPart) {
        li.title = `点击选中并定位问题部件：${item.offendingPart}`;
        li.addEventListener("click", () => {
          const found = sceneParts.find((p) => p.name === item.offendingPart);
          if (found) {
            selectPartMesh(found.mesh);
            focusCameraOnObject(found.mesh);
          }
        });
      }
      rigQaListEl.appendChild(li);
    }

    const hasIssues = report.checks.some((c) => c.status !== "pass");
    rigAiFixBtn.classList.toggle("hidden", !hasIssues);
    return report;
  };

  /**
   * Dynamically load or hot-swap a Sculta GLB + Rig JSON into the WebGL viewport.
   */
  const loadAsset = async (
    modelUrl: string,
    rigUrl?: string,
    options?: { animateBuildUp?: boolean; materialsUrl?: string },
  ) => {
    if (!webglAvailable) {
      telemetryEl.textContent = "WebGL 不可用 · 安全交互模式";
      return;
    }
    telemetryEl.textContent = "Loading 3D asset...";
    const [rigConfig, gltf, loadedMaterials] = await Promise.all([
      rigUrl
        ? fetch(rigUrl)
            .then((r) => (r.ok ? (r.json() as Promise<ModelRigConfig>) : null))
            .catch(() => null)
        : Promise.resolve(null),
      loader.loadAsync(modelUrl),
      options?.materialsUrl
        ? fetch(options.materialsUrl)
            .then((r) => (r.ok ? (r.json() as Promise<PartMaterialOverridesMap>) : null))
            .catch(() => null)
        : Promise.resolve(null),
    ]);
    currentPartMaterials = loadedMaterials;

    if (autoRig) {
      scene.remove(autoRig.root);
    }
    clearLiveDraftStage();
    buildUpActive = false;
    buildUpEntries = [];

    meshCount = 0;
    gltf.scene.traverse((obj) => {
      if (obj instanceof THREE.Mesh) meshCount++;
    });

    autoRig = buildAutoRig(gltf.scene, rigConfig);
    hasLoadedAnyModel = true;
    viewportEmptyStateEl.classList.add("hidden");
    topbarAssetVer.classList.remove("hidden");
    closeHomeLauncherBtn.classList.remove("hidden");
    scene.add(autoRig.root);
    applyMaterialPreset(autoRig.root, currentPreset, currentPartMaterials);
    if (wireframeEnabled) setMeshWireframe(autoRig.root, true);
    autoRig.setSkeletonVisible(skeletonVisible);
    autoRig.applyAction(currentAction, frozenTimeSec ?? 0);
    syncActionLabels(autoRig.archetype);
    rebuildScenePartsAndOutliner(autoRig.root);

    if (options?.animateBuildUp) {
      triggerBuildUpAnimation(autoRig.root, clock.getElapsedTime());
    }

    telemetryEl.textContent = `WT=ok · ${autoRig.archetype.toUpperCase()} · ${autoRig.jointCount} Joints · ${autoRig.boundPartsCount} Rig Groups · ${meshCount} Meshes`;
    // Auto-run lightweight 5-pose WebGL Rig Self-Check (expands card automatically only if a defect is found!)
    const autoReport = runAndRenderRigSelfCheck(false);
    if (autoReport) {
      rigSelfCheckBtn.textContent = `🩺 动作绑骨自检 (${autoReport.score}/100)`;
    }

    if (window.__NUWA_QA__) {
      window.__NUWA_QA__.jointCount = autoRig.jointCount;
      window.__NUWA_QA__.boundPartsCount = autoRig.boundPartsCount;
      window.__NUWA_QA__.meshCount = meshCount;
    }
  };

  // Wire HUD controls BEFORE initializing WebGL so UI remains 100% responsive even if WebGL fails
  document.querySelectorAll<HTMLButtonElement>("[data-action]").forEach((btn) => {
    btn.addEventListener("click", () => {
      setAction(btn.dataset.action as ActionName);
    });
  });

  document.querySelectorAll<HTMLButtonElement>("[data-preset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      setPreset(btn.dataset.preset as MaterialPresetId);
    });
  });

  document.querySelectorAll<HTMLButtonElement>("[data-cam]").forEach((btn) => {
    btn.addEventListener("click", () => {
      setCameraView(btn.dataset.cam as CameraViewMode);
    });
  });

  skeletonBtn.addEventListener("click", () => {
    setSkeletonVisible(!skeletonVisible);
  });

  rigSelfCheckBtn.addEventListener("click", () => {
    if (!webglAvailable) return;
    if (!hudPanel.classList.contains("open")) {
      setInspectorOpen(true, false);
    }
    const isHidden = rigQaReportEl.classList.contains("hidden");
    const report = runAndRenderRigSelfCheck(true);
    if (!isHidden && report?.ok && renderer) {
      renderer.render(scene, camera);
    }
  });

  rigAiFixBtn.addEventListener("click", () => {
    if (!lastWebglRigReport) return;
    const issues = lastWebglRigReport.checks
      .filter((c) => c.status !== "pass")
      .map((c) => `${c.label}：${c.detail}`)
      .join("；");
    if (!issues) return;
    const offendingParts = lastWebglRigReport.checks
      .map((c) => c.offendingPart)
      .filter((p): p is string => Boolean(p));
    if (offendingParts.length === 1) {
      attachComposerPart(offendingParts[0]);
    }
    activateRailPanel("create", true);
    setSaasTab("prompt");
    composerForceNewMode = false;
    syncComposerContextUi();
    promptInput.value = `请修复动作绑定自检发现的问题（更新 # @joint 与 # @bind，保持外观不变）：${issues}`;
    autoGrowComposer();
    promptInput.focus();
  });

  setPreset(currentPreset);
  setAction(currentAction, frozenTimeSec ?? undefined);
  setCameraView(currentCamMode);
  setSkeletonVisible(skeletonVisible);

  // ---- Conversational Agent Workspace & SaaS API Wiring ----
  const newChatBtn = document.getElementById("btn-new-chat") as HTMLButtonElement;
  const closeDrawerBtn = document.getElementById("btn-close-drawer") as HTMLButtonElement;
  const serverBadgeEl = document.getElementById("saas-server-badge") as HTMLElement;
  const apiKeyInput = document.getElementById("input-api-key") as HTMLInputElement;
  const jobNameInput = document.getElementById("input-job-name") as HTMLInputElement;
  const promptInput = document.getElementById("input-prompt") as HTMLTextAreaElement;
  const scultaInput = document.getElementById("input-sculta") as HTMLTextAreaElement;
  const promptPane = document.getElementById("prompt-pane") as HTMLElement;
  const scultaPane = document.getElementById("sculta-pane") as HTMLElement;
  const loadTemplateBtn = document.getElementById("btn-load-template") as HTMLButtonElement;
  const submitJobBtn = document.getElementById("btn-submit-job") as HTMLButtonElement;
  const submitScultaBtn = document.getElementById("btn-submit-sculta") as HTMLButtonElement;
  const scultaStatusBox = document.getElementById("sculta-status-box") as HTMLElement;
  const scultaStatusText = document.getElementById("sculta-status-text") as HTMLElement;
  const chatThreadEl = document.getElementById("agent-chat-thread") as HTMLElement;
  const chatWelcomeEl = document.getElementById("chat-welcome") as HTMLElement;
  const refPopover = document.getElementById("ref-popover") as HTMLElement;
  const toggleRefPopoverBtn = document.getElementById("btn-toggle-ref-popover") as HTMLButtonElement;
  const closeRefPopoverBtn = document.getElementById("btn-close-ref-popover") as HTMLButtonElement;
  const refQueryInput = document.getElementById("input-ref-query") as HTMLInputElement;
  const refSearchBtn = document.getElementById("btn-ref-search") as HTMLButtonElement;
  const clearRefBtn = document.getElementById("btn-clear-ref") as HTMLButtonElement;
  const autoRefChk = document.getElementById("chk-auto-ref") as HTMLInputElement;
  const remixModeSelect = document.getElementById("select-remix-mode") as HTMLSelectElement;
  const consistencyThresholdSlider = document.getElementById("input-consistency-threshold") as HTMLInputElement;
  const consistencyThresholdValEl = document.getElementById("consistency-threshold-val") as HTMLElement;
  const settingsThresholdInput = document.getElementById("input-settings-consistency-threshold") as HTMLInputElement;
  const lightboxThresholdInput = document.getElementById("input-lightbox-threshold") as HTMLInputElement;
  const refResultsGrid = document.getElementById("ref-results-grid") as HTMLElement;

  const CONSISTENCY_THRESHOLD_STORAGE_KEY = "nuwa_ref_consistency_threshold";
  const normalizeConsistencyThreshold = (raw: unknown, fallback = 50): number => {
    const n = Number(raw);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(0, Math.min(95, Math.round(n)));
  };
  let consistencyThreshold = normalizeConsistencyThreshold(
    localStorage.getItem(CONSISTENCY_THRESHOLD_STORAGE_KEY) ?? "50",
    50,
  );
  const syncConsistencyThresholdUi = (val: number, persist = true) => {
    consistencyThreshold = normalizeConsistencyThreshold(val, 50);
    if (persist) {
      localStorage.setItem(CONSISTENCY_THRESHOLD_STORAGE_KEY, String(consistencyThreshold));
    }
    const str = String(consistencyThreshold);
    if (consistencyThresholdSlider) consistencyThresholdSlider.value = str;
    if (settingsThresholdInput) settingsThresholdInput.value = str;
    if (lightboxThresholdInput) lightboxThresholdInput.value = str;
    if (consistencyThresholdValEl) {
      consistencyThresholdValEl.textContent =
        consistencyThreshold <= 0 ? "0 · 关闭自动精修" : `${consistencyThreshold} 分 · 自动精修`;
    }
  };
  syncConsistencyThresholdUi(consistencyThreshold, false);
  consistencyThresholdSlider?.addEventListener("input", () => {
    syncConsistencyThresholdUi(Number(consistencyThresholdSlider.value), true);
  });
  settingsThresholdInput?.addEventListener("change", () => {
    syncConsistencyThresholdUi(Number(settingsThresholdInput.value), true);
  });
  lightboxThresholdInput?.addEventListener("change", () => {
    syncConsistencyThresholdUi(Number(lightboxThresholdInput.value), true);
  });
  const followedAutoRefineIds = new Set<string>();

  const composerModePill = document.getElementById("composer-mode-pill") as HTMLButtonElement;
  const composerAssetPill = document.getElementById("composer-asset-pill") as HTMLElement;
  const composerAssetText = document.getElementById("composer-asset-text") as HTMLElement;
  const detachContextBtn = document.getElementById("btn-detach-context") as HTMLButtonElement;
  const composerPartPill = document.getElementById("composer-part-pill") as HTMLElement;
  const composerPartText = document.getElementById("composer-part-text") as HTMLElement;
  const clearPartPillBtn = document.getElementById("btn-clear-part-pill") as HTMLButtonElement;
  const composerRefPill = document.getElementById("composer-ref-pill") as HTMLElement;
  const composerRefText = document.getElementById("composer-ref-text") as HTMLElement;
  const clearRefPillBtn = document.getElementById("btn-clear-ref-pill") as HTMLButtonElement;

  // Full-Resolution 4-View Lightbox & Consistency Compare Modal
  const refLightboxModal = document.getElementById("ref-lightbox-modal") as HTMLElement;
  const refLightboxTitle = document.getElementById("ref-lightbox-title") as HTMLElement;
  const refLightboxSub = document.getElementById("ref-lightbox-sub") as HTMLElement;
  const refLightboxOpenRaw = document.getElementById("ref-lightbox-open-raw") as HTMLAnchorElement;
  const closeRefLightboxBtn = document.getElementById("btn-close-ref-lightbox") as HTMLButtonElement;
  const refLightboxBody = document.getElementById("ref-lightbox-body") as HTMLElement;
  const refLightboxLeftLabel = document.getElementById("ref-lightbox-left-label") as HTMLElement;
  const refLightboxLeftImg = document.getElementById("ref-lightbox-left-img") as HTMLImageElement;
  const refLightboxRightPane = document.getElementById("ref-lightbox-right-pane") as HTMLElement;
  const refLightboxRightLabel = document.getElementById("ref-lightbox-right-label") as HTMLElement;
  const refLightboxRightImg = document.getElementById("ref-lightbox-right-img") as HTMLImageElement;
  const refCompareViewToggle = document.getElementById("ref-compare-view-toggle") as HTMLElement;
  const compareViewQuadBtn = document.getElementById("btn-compare-view-quad") as HTMLButtonElement;
  const compareViewBackBtn = document.getElementById("btn-compare-view-back") as HTMLButtonElement;
  const refLightboxConsistency = document.getElementById("ref-lightbox-consistency") as HTMLElement;
  const refConsistencyScores = document.getElementById("ref-consistency-scores") as HTMLElement;
  const verifyRefConsistencyBtn = document.getElementById("btn-verify-ref-consistency") as HTMLButtonElement;
  const fixRefMismatchesBtn = document.getElementById("btn-fix-ref-mismatches") as HTMLButtonElement;
  const refConsistencySummary = document.getElementById("ref-consistency-summary") as HTMLElement;
  const refConsistencyLists = document.getElementById("ref-consistency-lists") as HTMLElement;

  let activeLightboxJob: SaasJobDto | null = null;
  let activeLightboxCritique: VisualCritiqueDto | null = null;
  let activeLightboxRightView: "quad" | "back" = "quad";

  let activeTab: "prompt" | "sculta" = "prompt";
  let activeEventSource: EventSource | null = null;
  let activeLoadedJob: SaasJobDto | null = null;
  let activeHitlJob: SaasJobDto | null = null;
  let saasApiAvailable = false;
  let selectedReference: CcReferenceDto | null = null;
  let attachedPartName: string | null = null;
  let composerForceNewMode = false;
  let liveTimerHandle: number | null = null;
  let liveStartedAtMs = 0;
  let lastLoadedPreviewVersion = 0;
  let loadedRefGlbForJob: string | null = null;
  const jobTurnMap = new Map<string, AgentTurnView>();
  const chatHistory: Array<{ role: "user" | "assistant"; text: string }> = [];

  const scrollChatToBottom = () => {
    chatThreadEl.scrollTop = chatThreadEl.scrollHeight;
  };

  const autoGrowComposer = () => {
    promptInput.style.height = "auto";
    promptInput.style.height = `${Math.min(112, Math.max(38, promptInput.scrollHeight))}px`;
  };

  const formatDuration = (ms: number): string => {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const m = String(Math.floor(totalSec / 60)).padStart(2, "0");
    const s = String(totalSec % 60).padStart(2, "0");
    return `${m}:${s}`;
  };

  const stopLiveTimer = () => {
    if (liveTimerHandle !== null) {
      window.clearInterval(liveTimerHandle);
      liveTimerHandle = null;
    }
  };

  const syncComposerContextUi = () => {
    const canEdit = Boolean(
      activeLoadedJob && activeLoadedJob.status === "succeeded" && activeLoadedJob.artifacts["source.sculta"],
    );
    const inEditMode = canEdit && !composerForceNewMode;

    if (canEdit && activeLoadedJob) {
      composerAssetPill.classList.remove("hidden");
      composerAssetText.textContent = `🔗 ${activeLoadedJob.name} v${activeLoadedJob.version ?? 1}`;
    } else {
      composerAssetPill.classList.add("hidden");
    }

    composerModePill.classList.toggle("edit-mode", inEditMode);
    if (activeHitlJob?.status === "waiting_for_input" && activeHitlJob.checkpoint?.kind === "visual_qa") {
      composerModePill.textContent = `👁 精修待验收 v${activeHitlJob.version ?? 1}`;
      promptInput.placeholder = "输入精修意见直接迭代，或点上方「满意，直接交付」...";
    } else if (inEditMode && activeLoadedJob) {
      composerModePill.textContent = `↻ 修改当前 v${activeLoadedJob.version ?? 1}`;
      promptInput.placeholder = `继续对话：修改 ${activeLoadedJob.name}（如「围巾改深蓝」），或提问...`;
    } else {
      composerModePill.textContent = "✨ 全新创作";
      promptInput.placeholder = "描述 3D 角色、发送局部修改或直接提问（Enter 发送 · Shift+Enter 换行）...";
    }

    if (attachedPartName) {
      composerPartPill.classList.remove("hidden");
      composerPartText.textContent = `🎯 @${attachedPartName}`;
    } else {
      composerPartPill.classList.add("hidden");
    }

    if (selectedReference) {
      composerRefPill.classList.remove("hidden");
      composerRefText.textContent = `📦 ${selectedReference.title} (${selectedReference.license})`;
      clearRefBtn.classList.remove("hidden");
    } else {
      composerRefPill.classList.add("hidden");
      clearRefBtn.classList.add("hidden");
    }
    toggleRefPopoverBtn.classList.toggle(
      "active",
      Boolean(selectedReference) || !refPopover.classList.contains("hidden"),
    );
  };

  const attachComposerPart = (partName: string | null) => {
    attachedPartName = partName;
    syncComposerContextUi();
  };

  const showNoticeMessage = (text: string) => {
    if (activeTab === "sculta") {
      scultaStatusBox.classList.remove("hidden");
      scultaStatusText.textContent = text;
      return;
    }
    chatWelcomeEl.classList.add("hidden");
    const turn = createAssistantTurnView(text);
    chatThreadEl.appendChild(turn.el);
    scrollChatToBottom();
  };

  composerModePill.addEventListener("click", () => {
    if (!activeLoadedJob || activeLoadedJob.status !== "succeeded") return;
    composerForceNewMode = !composerForceNewMode;
    syncComposerContextUi();
  });

  detachContextBtn.addEventListener("click", () => {
    composerForceNewMode = true;
    syncComposerContextUi();
    promptInput.focus();
  });

  clearPartPillBtn.addEventListener("click", () => {
    attachComposerPart(null);
  });

  clearRefPillBtn.addEventListener("click", () => {
    selectedReference = null;
    updateSelectedReferenceUi();
  });

  composerRefText.addEventListener("click", () => {
    if (!selectedReference) return;
    const rawUrl = selectedReference.imageUrl || selectedReference.thumbnailUrl;
    if (!rawUrl) return;
    const refKindTitle =
      selectedReference.provider === "image-llm" ? "原 4 视图参考图" : "原参考图";
    openSingleImageLightbox(
      withApiKeyQuery(rawUrl),
      `${selectedReference.title} · ${refKindTitle}`,
      selectedReference.attribution,
    );
  });

  const resetConversationThread = () => {
    activeEventSource?.close();
    activeEventSource = null;
    stopLiveTimer();
    liveTurntableActive = false;
    activeHitlJob = null;
    activeLoadedJob = null;
    topbarJobId.classList.add("hidden");
    topbarJobId.dataset.jobId = "";
    topbarJobId.textContent = "";
    composerForceNewMode = false;
    attachedPartName = null;
    jobTurnMap.clear();
    chatHistory.length = 0;
    chatThreadEl.innerHTML = "";
    chatWelcomeEl.classList.remove("hidden");
    chatThreadEl.appendChild(chatWelcomeEl);
    setSaasTab("prompt");
    syncComposerContextUi();
    promptInput.value = "";
    autoGrowComposer();
    promptInput.focus();
  };

  newChatBtn.addEventListener("click", () => {
    resetConversationThread();
  });

  const setRefPopoverOpen = (open: boolean) => {
    refPopover.classList.toggle("hidden", !open);
    syncComposerContextUi();
  };

  toggleRefPopoverBtn.addEventListener("click", () => {
    setRefPopoverOpen(refPopover.classList.contains("hidden"));
  });

  closeRefPopoverBtn.addEventListener("click", () => {
    setRefPopoverOpen(false);
  });

  // Live turntable pauses when user starts dragging controls (attached in initWebglRenderer)

  apiKeyInput.value = localStorage.getItem("nuwa_api_key") || "";
  apiKeyInput.addEventListener("change", () => {
    localStorage.setItem("nuwa_api_key", apiKeyInput.value.trim());
    void refreshJobs();
  });

  const getApiHeaders = (): Record<string, string> => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const key = apiKeyInput.value.trim();
    if (key) headers["X-API-Key"] = key;
    return headers;
  };

  const withApiKeyQuery = (url: string): string => {
    const key = apiKeyInput.value.trim();
    if (!key || !url) return url;
    // Security (P1): NEVER append tenant API Key to external third-party URLs!
    const isInternalApi =
      url.startsWith("/api/") ||
      (() => {
        try {
          const parsed = new URL(url, window.location.origin);
          return parsed.origin === window.location.origin && parsed.pathname.startsWith("/api/");
        } catch {
          return false;
        }
      })();
    if (!isInternalApi) return url;
    const sep = url.includes("?") ? "&" : "?";
    return `${url}${sep}apiKey=${encodeURIComponent(key)}`;
  };

  const escapeHtmlInline = (str: string): string =>
    str
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");

  const isFourViewAsset = (asset?: CcReferenceDto | null): boolean => {
    if (!asset) return false;
    if (asset.provider === "image-llm") return true;
    const txt = `${asset.title || ""} ${(asset.tags || []).join(" ")}`.toLowerCase();
    return /(4-view|four-view|turnaround|orthographic|四视图|三视图)/.test(txt);
  };

  const isJobFourViewReference = (job: SaasJobDto): boolean => {
    const vcKind =
      job.telemetry?.visualCritique?.referenceKind ||
      job.checkpoint?.visualQa?.visualCritique?.referenceKind;
    if (vcKind) return vcKind === "turnaround-4view";
    return isFourViewAsset(job.referenceAsset);
  };

  const getJobReferenceThumbUrl = (job: SaasJobDto): string | null => {
    return (
      job.artifacts["ref_thumb.png"] ||
      job.artifacts["ref_thumb.jpg"] ||
      job.artifacts["ref_thumb.webp"] ||
      job.checkpoint?.visualQa?.referenceThumbUrl ||
      job.referenceAsset?.imageUrl ||
      job.referenceAsset?.thumbnailUrl ||
      null
    );
  };

  const formatMatchBadge = (
    label: string,
    level: "high" | "medium" | "low" | "na",
  ): string => {
    if (level === "na") return "";
    const cls = level === "high" ? "pass" : level === "medium" ? "warn" : "fail";
    const text = level === "high" ? "高" : level === "medium" ? "中" : "低";
    return `<span class="consistency-badge ${cls}">${label}: ${text}</span>`;
  };

  const syncCompareRightView = (job: SaasJobDto, view: "quad" | "back") => {
    const quadRaw = job.artifacts["preview.png"] || job.checkpoint?.visualQa?.previewUrl || "";
    const backRaw = job.artifacts["preview_back.png"] || "";
    const hasBack = Boolean(backRaw);
    activeLightboxRightView = view === "back" && hasBack ? "back" : "quad";

    refCompareViewToggle.classList.toggle("hidden", !hasBack);
    compareViewQuadBtn.classList.toggle("active", activeLightboxRightView === "quad");
    compareViewBackBtn.classList.toggle("active", activeLightboxRightView === "back");

    if (activeLightboxRightView === "back" && backRaw) {
      refLightboxRightLabel.textContent = `🧊 3D 模型正交背面图 (v${job.version ?? 1} · Back)`;
      refLightboxRightImg.src = withApiKeyQuery(backRaw);
      refLightboxRightImg.alt = "3D 模型正交背面图";
    } else if (quadRaw) {
      refLightboxRightLabel.textContent = `🧊 3D 模型四视图预览 (v${job.version ?? 1} · F / R / T / ISO)`;
      refLightboxRightImg.src = withApiKeyQuery(quadRaw);
      refLightboxRightImg.alt = "3D 模型四视图预览";
    }
  };

  compareViewQuadBtn.addEventListener("click", () => {
    if (activeLightboxJob) syncCompareRightView(activeLightboxJob, "quad");
  });
  compareViewBackBtn.addEventListener("click", () => {
    if (activeLightboxJob) syncCompareRightView(activeLightboxJob, "back");
  });

  const closeRefLightbox = () => {
    refLightboxModal.classList.add("hidden");
    activeLightboxJob = null;
    activeLightboxCritique = null;
  };

  const openSingleImageLightbox = (url: string, title: string, subtitle?: string) => {
    activeLightboxJob = null;
    activeLightboxCritique = null;
    refLightboxTitle.textContent = title || "原参考图";
    refLightboxSub.textContent = subtitle || "";
    refLightboxOpenRaw.href = url;
    refLightboxOpenRaw.classList.remove("hidden");

    refLightboxBody.classList.remove("compare-mode");
    refLightboxLeftLabel.textContent = title || "高清原图";
    refLightboxLeftImg.src = url;
    refLightboxLeftImg.alt = title || "原参考图";
    refLightboxRightPane.classList.add("hidden");
    refCompareViewToggle.classList.add("hidden");
    refLightboxConsistency.classList.add("hidden");
    refLightboxModal.classList.remove("hidden");
  };

  const renderCompareConsistency = (job: SaasJobDto, critique?: VisualCritiqueDto | null) => {
    activeLightboxCritique = critique || null;
    refConsistencyScores.innerHTML = "";
    refConsistencyLists.innerHTML = "";

    const isFourView = isJobFourViewReference(job);
    const refTypeText = isFourView ? "四视图" : "参考图";
    const canFix = Boolean(job.artifacts["source.sculta"] && job.status === "succeeded");
    verifyRefConsistencyBtn.textContent = `🔍 校验${refTypeText}一致性`;

    if (!critique) {
      refConsistencyScores.innerHTML = `<span class="consistency-badge">尚未校验</span>`;
      refConsistencySummary.textContent = `点击右侧「🔍 校验${refTypeText}一致性」，由独立视觉评审（VLM）比对 3D 模型与原${refTypeText}的一致度并列出差异清单。`;
      fixRefMismatchesBtn.classList.add("hidden");
      return;
    }

    const isUnverified =
      critique.verificationStatus === "unverified" ||
      (critique.mode !== "vlm" && Boolean(getJobReferenceThumbUrl(job)));

    const badges: string[] = [];
    if (isUnverified) {
      badges.push(`<span class="consistency-badge warn">⚠ 一致性未校验</span>`);
      badges.push(`<span class="consistency-badge">独立几何分 ${critique.scores.overall}/100</span>`);
    } else {
      const overallCls = critique.pass ? "pass" : "fail";
      badges.push(
        `<span class="consistency-badge ${overallCls}">${critique.pass ? "✓ 通过" : "✗ 存在偏差"} · 总分 ${critique.scores.overall}/100</span>`,
      );
    }

    const rc = critique.scores.referenceConsistency ?? critique.referenceComparison?.consistencyScore;
    if (!isUnverified && typeof rc === "number") {
      const rcCls = rc >= 75 ? "pass" : rc >= 60 ? "warn" : "fail";
      badges.push(`<span class="consistency-badge ${rcCls}">🎯 ${refTypeText}一致 ${rc}/100</span>`);
    }
    if (!isUnverified && critique.referenceComparison) {
      const fb = formatMatchBadge("正面", critique.referenceComparison.frontMatch);
      const sb = formatMatchBadge("侧面", critique.referenceComparison.sideMatch);
      const bb = formatMatchBadge("背面", critique.referenceComparison.backMatch);
      if (fb) badges.push(fb);
      if (sb) badges.push(sb);
      if (bb) badges.push(bb);
    }
    if (!isUnverified && (critique.hasBackView || critique.referenceComparison?.hasBackView)) {
      badges.push(`<span class="consistency-badge">含背面图校验</span>`);
    }
    badges.push(
      `<span class="consistency-badge">${critique.mode === "vlm" ? `VLM: ${escapeHtmlInline(critique.model || "vision")}` : "规则预检（未对比原图）"}</span>`,
    );
    const vcmp = job.telemetry?.versionComparison;
    if (vcmp?.regressed) {
      badges.push(
        `<span class="consistency-badge fail">⚠ 较 v${vcmp.parentVersion} 回退（最佳 v${vcmp.bestLineageVersion}）</span>`,
      );
    }
    refConsistencyScores.innerHTML = badges.join("");
    refConsistencySummary.textContent =
      (isUnverified && critique.unverifiedReason ? `⚠ ${critique.unverifiedReason}` : "") ||
      critique.summary ||
      "校验完成。";

    const matched = critique.referenceComparison?.matchedFeatures || [];
    const mismatched = critique.referenceComparison?.mismatchedFeatures || [];
    const fallbackIssues = mismatched.length > 0 ? mismatched : critique.issues || [];

    const regressionAlertHtml =
      vcmp?.regressed && vcmp.bestLineageJobId !== job.id
        ? `
        <div class="ref-regression-alert" data-testid="lightbox-regression-alert">
          <div>
            <strong>⚠ 跨版本防回退提醒：</strong>${escapeHtmlInline(vcmp.regressionReasons.join("；"))}
          </div>
          <button type="button" class="btn-regression-rollback" data-role="lightbox-rollback-best" data-testid="btn-lightbox-rollback-best">
            ↩ 切回最佳版本 (v${vcmp.bestLineageVersion})
          </button>
        </div>`
        : "";

    if (!isUnverified && (matched.length > 0 || fallbackIssues.length > 0 || regressionAlertHtml)) {
      const matchedHtml =
        matched.length > 0
          ? matched.map((m) => `<li>${escapeHtmlInline(m)}</li>`).join("")
          : "<li>暂无单独列出的匹配特征</li>";
      const mismatchHtml =
        fallbackIssues.length > 0
          ? fallbackIssues.map((m) => `<li>${escapeHtmlInline(m)}</li>`).join("")
          : "<li>未发现明显结构或配色偏差</li>";
      refConsistencyLists.innerHTML = `
        ${regressionAlertHtml}
        <div class="ref-diff-col">
          <h4>✅ 已还原特征 (${matched.length})</h4>
          <ul>${matchedHtml}</ul>
        </div>
        <div class="ref-diff-col">
          <h4>⚠️ 差异与待修复项 (${fallbackIssues.length})</h4>
          <ul>${mismatchHtml}</ul>
        </div>
      `;
      const lbRollbackBtn = refConsistencyLists.querySelector<HTMLButtonElement>(
        '[data-role="lightbox-rollback-best"]',
      );
      if (lbRollbackBtn && vcmp) {
        lbRollbackBtn.addEventListener("click", () => {
          closeRefLightbox();
          void switchToBestLineageJob(vcmp.bestLineageJobId, vcmp.bestLineageVersion);
        });
      }
    }

    const showFix = canFix && !isUnverified && (fallbackIssues.length > 0 || !critique.pass);
    fixRefMismatchesBtn.classList.toggle("hidden", !showFix);
  };

  const openReferenceCompareLightbox = (job: SaasJobDto, overrideCritique?: VisualCritiqueDto) => {
    const isFourView = isJobFourViewReference(job);
    const refLabel = isFourView ? "原 4 视图参考图" : "参考图";
    const refRaw = getJobReferenceThumbUrl(job);
    const previewRaw = job.artifacts["preview.png"] || job.checkpoint?.visualQa?.previewUrl;
    if (!refRaw && previewRaw) {
      openSingleImageLightbox(
        withApiKeyQuery(previewRaw),
        `${job.name} (v${job.version ?? 1}) · 3D 四视图预览`,
      );
      return;
    }
    if (refRaw && !previewRaw) {
      openSingleImageLightbox(
        withApiKeyQuery(refRaw),
        `${job.name} · ${refLabel}`,
        job.referenceAsset?.attribution,
      );
      return;
    }
    if (!refRaw || !previewRaw) return;

    activeLightboxJob = job;
    const refUrl = withApiKeyQuery(refRaw);
    const critique =
      overrideCritique || job.telemetry?.visualCritique || job.checkpoint?.visualQa?.visualCritique || null;

    refLightboxTitle.textContent = `⚖️ ${isFourView ? "四视图" : "参考图"}一致性比对 · ${job.name} (v${job.version ?? 1})`;
    refLightboxSub.textContent = `${job.id} · ${
      job.referenceAsset?.attribution ||
      (isFourView
        ? "左侧：图像模型生成的原 4 视图 · 右侧：Sculta 编译的 3D 四视图 / 背面图"
        : "左侧：原始参考图 · 右侧：Sculta 编译的 3D 四视图 / 背面图")
    }`;
    refLightboxOpenRaw.href = refUrl;
    refLightboxOpenRaw.classList.remove("hidden");

    refLightboxBody.classList.add("compare-mode");
    refLightboxLeftLabel.textContent = isFourView
      ? "🎨 原 4 视图参考图 (AI Turnaround)"
      : "🖼 原始参考图 (Reference)";
    refLightboxLeftImg.src = refUrl;
    refLightboxLeftImg.alt = refLabel;
    refLightboxRightPane.classList.remove("hidden");
    syncCompareRightView(job, "quad");

    refLightboxConsistency.classList.remove("hidden");
    renderCompareConsistency(job, critique);
    refLightboxModal.classList.remove("hidden");
  };

  closeRefLightboxBtn.addEventListener("click", closeRefLightbox);
  refLightboxModal.addEventListener("click", (ev) => {
    if (ev.target === refLightboxModal) closeRefLightbox();
  });

  verifyRefConsistencyBtn.addEventListener("click", async () => {
    if (!activeLightboxJob) return;
    if (!saasApiAvailable) {
      refConsistencySummary.textContent = "当前处于离线静态预览模式，请先连接 SaaS 服务端后再执行校验。";
      return;
    }
    const targetJob = activeLightboxJob;
    const refTypeText = isJobFourViewReference(targetJob) ? "四视图" : "参考图";
    verifyRefConsistencyBtn.disabled = true;
    verifyRefConsistencyBtn.textContent = "⏳ 正在校验一致性...";
    try {
      const res = await fetch(`/api/v1/jobs/${targetJob.id}/verify-reference`, {
        method: "POST",
        headers: getApiHeaders(),
        body: JSON.stringify({
          referenceConsistencyThreshold: consistencyThreshold,
          autoRefineIfBelow: true,
        }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        job?: SaasJobDto;
        critique?: VisualCritiqueDto;
        autoRefineJob?: SaasJobDto | null;
        error?: string;
      };
      if (!res.ok || !data.critique) {
        refConsistencySummary.textContent = `${data.error || `校验失败：${res.statusText}`}`;
        return;
      }
      const updatedJob = data.job || targetJob;
      cachedJobsById.set(updatedJob.id, updatedJob);
      if (activeLoadedJob?.id === updatedJob.id) {
        activeLoadedJob = updatedJob;
      }
      activeLightboxJob = updatedJob;
      syncCompareRightView(updatedJob, activeLightboxRightView);
      renderCompareConsistency(updatedJob, data.critique);
      const turn = jobTurnMap.get(updatedJob.id);
      if (turn) {
        const rc = data.critique.scores.referenceConsistency;
        const isUnv = data.critique.verificationStatus === "unverified";
        turn.upsertToolPill(
          "vlm_critic",
          isUnv
            ? "⚠ 一致性未校验"
            : typeof rc === "number"
              ? `🎯 ${refTypeText}一致 ${rc}/100`
              : `🎨 视觉评分 ${data.critique.scores.overall}/100`,
          !isUnv && data.critique.pass ? "done" : "active",
        );
        renderArtifactsOnTurn(turn, updatedJob);
      }
      if (data.autoRefineJob && !followedAutoRefineIds.has(data.autoRefineJob.id)) {
        followedAutoRefineIds.add(data.autoRefineJob.id);
        const rcVal = data.critique.scores.referenceConsistency;
        refConsistencySummary.textContent = `🔄 一致性 ${rcVal ?? "--"}/100 低于门槛 ${consistencyThreshold}/100，已自动发起精修任务 ${data.autoRefineJob.id} (v${data.autoRefineJob.version ?? 2})！`;
        closeRefLightbox();
        activateRailPanel("create", true);
        setSaasTab("prompt");
        const autoTurn = createAssistantTurnView(
          `🔄 检测到一致性 **${rcVal ?? "--"}/100** 低于门槛 **${consistencyThreshold}/100**，已自动发起精修任务 **${data.autoRefineJob.name} (v${data.autoRefineJob.version ?? 2})**：`,
        );
        autoTurn.setJobId(data.autoRefineJob.id);
        chatThreadEl.appendChild(autoTurn.el);
        scrollChatToBottom();
        watchJobEvents(data.autoRefineJob.id, data.autoRefineJob.name, "prompt", autoTurn);
        void refreshJobs();
      }
    } catch (err) {
      refConsistencySummary.textContent = `校验请求出错：${String(err)}`;
    } finally {
      verifyRefConsistencyBtn.disabled = false;
      verifyRefConsistencyBtn.textContent = `🔍 校验${refTypeText}一致性`;
    }
  });

  // Direct deterministic `/edit` submission (P2): never relies on conversational router guessing!
  fixRefMismatchesBtn.addEventListener("click", async () => {
    if (!activeLightboxJob) return;
    if (!saasApiAvailable) {
      refConsistencySummary.textContent = "当前处于离线静态预览模式，无法提交云端精修任务。";
      return;
    }
    const targetJob = activeLightboxJob;
    const critique = activeLightboxCritique;
    const isFourView = isJobFourViewReference(targetJob);
    const diffs = [
      ...(critique?.referenceComparison?.mismatchedFeatures || []),
      ...(critique?.issues || []),
    ].filter(Boolean);
    const dedup = Array.from(new Set(diffs)).slice(0, 6);
    const fixInstruction =
      dedup.length > 0
        ? `请对照${isFourView ? "原 4 视图参考图" : "参考图"}（ref_thumb）精修当前 3D 模型，重点修复以下一致性偏差：\n${dedup.map((d, i) => `${i + 1}. ${d}`).join("\n")}`
        : `请对照${isFourView ? "原 4 视图参考图" : "参考图"}（ref_thumb）进一步对齐 3D 模型的剪影、比例、配色与关键配件细节。`;

    closeRefLightbox();
    activateRailPanel("create", true);
    setSaasTab("prompt");
    chatWelcomeEl.classList.add("hidden");
    chatThreadEl.appendChild(
      createUserBubbleElement(fixInstruction, [`🎯 一致性定向精修 · 基于 v${targetJob.version ?? 1}`]),
    );
    const turn = createAssistantTurnView("正在直接提交一致性定向精修任务...");
    chatThreadEl.appendChild(turn.el);
    scrollChatToBottom();

    try {
      const editRes = await fetch(`/api/v1/jobs/${targetJob.id}/edit`, {
        method: "POST",
        headers: getApiHeaders(),
        body: JSON.stringify({
          instruction: fixInstruction,
          // Targeted consistency fix already carries concrete VLM diffs — run full author->critique->refine without stalling at Gate 2!
          interactive: false,
          preset: currentPreset,
          referenceConsistencyThreshold: consistencyThreshold,
        }),
      });
      const editData = (await editRes.json()) as { job?: SaasJobDto; error?: string };
      if (!editRes.ok || !editData.job) {
        turn.setReply(`提交一致性精修失败：${editData.error || editRes.statusText}`);
        return;
      }
      composerForceNewMode = false;
      syncComposerContextUi();
      watchJobEvents(editData.job.id, editData.job.name, "prompt", turn);
      void refreshJobs();
    } catch (err) {
      turn.setReply(`提交一致性精修网络错误：${String(err)}`);
    }
  });

  const buildArtifactsForJob = (job: SaasJobDto): { actions: AgentArtifactAction[]; note?: string } => {
    const actions: AgentArtifactAction[] = [];
    if (job.status === "succeeded" && job.artifacts["model.glb"] && activeLoadedJob?.id !== job.id) {
      actions.push({
        label: `👁 预览 v${job.version ?? 1}`,
        onClick: () => {
          void loadJobIntoViewport(job, false);
        },
      });
    }
    const isFourView = isJobFourViewReference(job);
    const refShortLabel = isFourView ? "原 4 视图" : "原参考图";
    const refThumbRaw = getJobReferenceThumbUrl(job);
    if (refThumbRaw) {
      actions.push({
        label: `🖼 ${refShortLabel}`,
        testId: "btn-open-ref-image",
        onClick: () => {
          openSingleImageLightbox(
            withApiKeyQuery(refThumbRaw),
            `${job.name} · ${isFourView ? "原 4 视图参考图" : "参考图"}`,
            job.referenceAsset?.attribution,
          );
        },
      });
    }
    if (refThumbRaw && (job.artifacts["preview.png"] || job.checkpoint?.visualQa?.previewUrl)) {
      const vc = job.telemetry?.visualCritique;
      const rc = vc?.scores.referenceConsistency;
      const isUnv = vc?.verificationStatus === "unverified";
      actions.push({
        label: isUnv
          ? "⚠ 一致性未校验"
          : typeof rc === "number"
            ? `⚖️ 一致性 ${rc}/100`
            : `⚖️ ${isFourView ? "四视图" : "参考图"}一致比对`,
        testId: "btn-compare-ref-3d",
        onClick: () => {
          openReferenceCompareLightbox(job);
        },
      });
    }
    const entries: Array<[string, string]> = [
      ["model.glb", "GLB"],
      ["model.stl", "STL 打印"],
      ["model.usdz", "AR USDZ"],
      ["preview.png", "3D 四视图"],
      ["preview_back.png", "3D 背面图"],
      ["blueprint.svg", "蓝图"],
      ["source.sculta", "源码"],
      ["video.mp4", "1080p 视频"],
      ["cover-16x9.png", "16:9 封面"],
    ];
    for (const [key, label] of entries) {
      const rawUrl = job.artifacts[key];
      if (rawUrl) {
        actions.push({ label, href: withApiKeyQuery(rawUrl) });
      }
    }

    if (job.status === "succeeded" && job.artifacts["ref.glb"] && job.artifacts["addons.glb"]) {
      actions.push({
        label: "📐 Kitbash 对齐",
        testId: "btn-open-kitbash-align",
        onClick: () => {
          void enterKitbashAlignMode(job);
        },
      });
    }

    if (job.status === "succeeded" && !job.artifacts["video.mp4"]) {
      const rendering = job.videoStatus === "rendering" || job.videoStatus === "queued";
      actions.push({
        label: rendering ? "视频渲染中..." : "🎬 渲染视频",
        disabled: rendering,
        onClick: async () => {
          await fetch(`/api/v1/jobs/${job.id}/render-video`, {
            method: "POST",
            headers: getApiHeaders(),
          });
          watchJobEvents(job.id);
        },
      });
    }

    const note = job.referenceAsset
      ? `CC 参考 (${job.effectiveRemixMode === "kitbash" ? "GLB Kitbash" : "Visual Rebuild"}): ${job.referenceAsset.attribution}`
      : undefined;
    return { actions, note };
  };

  const switchToBestLineageJob = async (bestJobId: string, bestVersion: number) => {
    let bestJob = cachedJobsById.get(bestJobId);
    if (!bestJob && saasApiAvailable) {
      try {
        const res = await fetch(`/api/v1/jobs/${bestJobId}`, { headers: getApiHeaders() });
        if (res.ok) {
          const d = (await res.json()) as { job?: SaasJobDto };
          if (d.job) {
            bestJob = d.job;
            cachedJobsById.set(d.job.id, d.job);
          }
        }
      } catch {
        // Ignore network errors
      }
    }
    if (!bestJob) return;
    await loadJobIntoViewport(bestJob, false);
    telemetryEl.textContent = `已切回最佳版本 v${bestVersion} (${bestJob.id})`;
  };

  const renderArtifactsOnTurn = (turn: AgentTurnView, job: SaasJobDto) => {
    const { actions, note } = buildArtifactsForJob(job);
    turn.renderArtifacts(actions, note);

    const vcmp = job.telemetry?.versionComparison;
    if (vcmp?.regressed && vcmp.bestLineageJobId && vcmp.bestLineageJobId !== job.id) {
      const bestScoreParts: string[] = [];
      if (typeof vcmp.bestLineageReferenceConsistency === "number") {
        bestScoreParts.push(`一致 ${vcmp.bestLineageReferenceConsistency}`);
      }
      if (typeof vcmp.bestLineageOverall === "number") {
        bestScoreParts.push(`总分 ${vcmp.bestLineageOverall}`);
      }
      const bestLabel = `v${vcmp.bestLineageVersion}${bestScoreParts.length ? ` · ${bestScoreParts.join("/")}` : ""}`;
      const canCompare = Boolean(getJobReferenceThumbUrl(job) && job.artifacts["preview.png"]);
      turn.renderRegressionBanner({
        title: `⚠ 跨版本防回退提醒 (v${job.version ?? 2} 低于最佳版本 v${vcmp.bestLineageVersion})`,
        detail: vcmp.regressionReasons.join("；"),
        bestLabel,
        isViewingBest: activeLoadedJob?.id === vcmp.bestLineageJobId,
        onRollback: () => {
          void switchToBestLineageJob(vcmp.bestLineageJobId, vcmp.bestLineageVersion);
        },
        ...(canCompare ? { onCompare: () => openReferenceCompareLightbox(job) } : {}),
      });
    } else {
      turn.renderRegressionBanner(null);
    }
  };

  const loadJobIntoViewport = async (job: SaasJobDto, animateBuildUp = false) => {
    if (job.status === "waiting_for_input" && job.checkpoint) {
      activateRailPanel("create", true);
      setSaasTab("prompt");
      watchJobEvents(job.id, job.name, job.mode === "sculta" ? "sculta" : "prompt");
      return;
    }
    if (job.status !== "succeeded" || !job.artifacts["model.glb"]) return;
    exitKitbashAlignMode();
    activeLoadedJob = job;
    composerForceNewMode = false;
    const modelUrl = withApiKeyQuery(job.artifacts["model.glb"]);
    const rigUrl = job.artifacts["rig.json"] ? withApiKeyQuery(job.artifacts["rig.json"]) : undefined;
    const materialsUrl = job.artifacts["materials.json"]
      ? withApiKeyQuery(job.artifacts["materials.json"])
      : undefined;
    await loadAsset(modelUrl, rigUrl, { animateBuildUp, materialsUrl });
    if (job.preset && ["plush", "clay", "cyber-metal", "blueprint"].includes(job.preset)) {
      setPreset(job.preset as MaterialPresetId);
    }
    topbarAssetName.textContent = job.name;
    topbarAssetVer.textContent = `v${job.version ?? 1}`;
    topbarAssetVer.classList.remove("hidden");
    topbarJobId.textContent = job.id;
    topbarJobId.dataset.jobId = job.id;
    topbarJobId.classList.remove("hidden");
    syncComposerContextUi();

    const activeTurn = jobTurnMap.get(job.id);
    if (activeTurn) {
      renderArtifactsOnTurn(activeTurn, job);
    }
    // Refresh other turns' "预览 vN" pill visibility
    for (const [jid, turn] of jobTurnMap.entries()) {
      if (jid !== job.id && cachedJobsById.has(jid)) {
        renderArtifactsOnTurn(turn, cachedJobsById.get(jid)!);
      }
    }
    document.querySelectorAll<HTMLLIElement>(".job-item").forEach((el) => {
      el.classList.toggle("active", el.dataset.jobId === job.id);
    });
  };

  const cachedJobsById = new Map<string, SaasJobDto>();

  const getOrCreateJobTurn = (
    jobId: string,
    title: string,
    mode: "prompt" | "sculta" = "prompt",
    initialReply = "",
  ): AgentTurnView => {
    const existing = jobTurnMap.get(jobId);
    if (existing) {
      existing.setJobId(jobId);
      existing.ensureRunCard(`正在建模：${title}`, mode === "sculta" ? "log" : "code");
      return existing;
    }
    chatWelcomeEl.classList.add("hidden");
    const turn = createAssistantTurnView(initialReply);
    turn.setJobId(jobId);
    turn.ensureRunCard(`正在建模：${title}`, mode === "sculta" ? "log" : "code");
    turn.setStep("route");
    jobTurnMap.set(jobId, turn);
    chatThreadEl.appendChild(turn.el);
    scrollChatToBottom();
    return turn;
  };

  const loadJobChainIntoChat = async (targetJob: SaasJobDto) => {
    cachedJobsById.set(targetJob.id, targetJob);
    const chain: SaasJobDto[] = [targetJob];
    let cur = targetJob;
    for (let depth = 0; depth < 8 && cur.parentJobId; depth++) {
      let parent = cachedJobsById.get(cur.parentJobId);
      if (!parent && saasApiAvailable) {
        try {
          const r = await fetch(`/api/v1/jobs/${cur.parentJobId}`, { headers: getApiHeaders() });
          if (r.ok) parent = ((await r.json()) as { job?: SaasJobDto }).job;
        } catch {
          break;
        }
      }
      if (!parent) break;
      cachedJobsById.set(parent.id, parent);
      chain.unshift(parent);
      cur = parent;
    }

    // Populate conversation thread cleanly with the version chain
    activeEventSource?.close();
    stopLiveTimer();
    jobTurnMap.clear();
    chatHistory.length = 0;
    chatThreadEl.innerHTML = "";
    chatWelcomeEl.classList.add("hidden");

    for (const item of chain) {
      const userText =
        item.editInstruction ||
        item.prompt ||
        (item.mode === "sculta" ? `编译 Sculta 资产：${item.name}` : `生成资产：${item.name}`);
      const tags: string[] = [];
      if (item.parentJobId) tags.push(`基于 v${Math.max(1, (item.version ?? 2) - 1)} 迭代`);
      if (item.referenceAsset) tags.push(`CC参考: ${item.referenceAsset.title}`);
      chatThreadEl.appendChild(createUserBubbleElement(userText, tags));
      chatHistory.push({ role: "user", text: userText });

      const rigQaBadge = item.telemetry?.rigQa
        ? ` · Rig QA ${item.telemetry.rigQa.score}/100`
        : "";
      const summaryReply =
        item.status === "succeeded"
          ? `已完成 **${item.name} (v${item.version ?? 1})**：${item.summary || "WT=ok"}${rigQaBadge}`
          : item.status === "failed"
            ? `任务失败：${item.error || "Unknown error"}`
            : `当前状态：${item.status}`;
      const turn = createAssistantTurnView(summaryReply);
      turn.setJobId(item.id);
      turn.ensureRunCard(`${item.name} · v${item.version ?? 1}`, "log");
      if (item.events) {
        for (const ev of item.events.slice(-12)) {
          turn.appendLog(ev.stage, ev.message);
        }
      }
      const itemRefUrl = getJobReferenceThumbUrl(item);
      if (itemRefUrl) {
        turn.addSnapshot(withApiKeyQuery(itemRefUrl), "原 4 视图", () => {
          if (item.artifacts["preview.png"]) {
            openReferenceCompareLightbox(item);
          } else {
            openSingleImageLightbox(
              withApiKeyQuery(itemRefUrl),
              `${item.name} · 原 4 视图参考图`,
              item.referenceAsset?.attribution,
            );
          }
        });
      }
      if (item.artifacts["preview.png"]) {
        turn.addSnapshot(withApiKeyQuery(item.artifacts["preview.png"]), `v${item.version ?? 1} 四视图`, () => {
          if (itemRefUrl) {
            openReferenceCompareLightbox(item);
          } else {
            openSingleImageLightbox(
              withApiKeyQuery(item.artifacts["preview.png"]),
              `${item.name} (v${item.version ?? 1}) · 3D 四视图`,
            );
          }
        });
      }
      turn.setStep("done");
      turn.setRunDot(item.status === "failed" ? "error" : "done");
      turn.setTimer(item.elapsedMs ? formatDuration(item.elapsedMs) : "完成");
      renderArtifactsOnTurn(turn, item);
      jobTurnMap.set(item.id, turn);
      chatThreadEl.appendChild(turn.el);
      chatHistory.push({ role: "assistant", text: summaryReply });
    }

    activateRailPanel("create", true);
    setSaasTab("prompt");
    scrollChatToBottom();
    await loadJobIntoViewport(targetJob, false);
  };

  const renderJobsIntoList = (ul: HTMLUListElement, jobList: SaasJobDto[]) => {
    ul.innerHTML = "";
    for (const job of jobList) {
      cachedJobsById.set(job.id, job);
      const li = document.createElement("li");
      li.className = "job-item";
      li.dataset.jobId = job.id;
      if (activeLoadedJob?.id === job.id) li.classList.add("active");
      const verPill =
        (job.version && job.version > 1) || job.parentJobId
          ? `<span class="job-version-pill">v${job.version ?? 2}</span>`
          : "";
      const modeMeta = job.parentJobId ? "↩ edit" : job.mode;
      const jointsMeta = job.telemetry ? ` · ${job.telemetry.jointCount} joints` : "";
      li.innerHTML = `
        <div style="min-width:0;flex:1">
          <div class="job-item-title">${escapeHtmlInline(job.name)}${verPill}</div>
          <div class="job-item-meta">${modeMeta}${jointsMeta}</div>
          <div class="job-item-id-row">
            <button class="job-id-pill" type="button" data-role="copy-job-id" data-testid="history-job-id" title="点击复制完整 Job ID">${escapeHtmlInline(job.id)}</button>
          </div>
        </div>
        <span class="badge-status badge-${job.status}">${job.status}</span>
      `;
      li.querySelector<HTMLButtonElement>('[data-role="copy-job-id"]')?.addEventListener("click", (ev) => {
        ev.stopPropagation();
        copyJobIdWithFeedback(ev.currentTarget as HTMLElement, job.id);
      });
      li.addEventListener("click", () => {
        if (jobTurnMap.has(job.id)) {
          activateRailPanel("create", true);
          void loadJobIntoViewport(job);
        } else {
          void loadJobChainIntoChat(job);
        }
      });
      ul.appendChild(li);
    }
  };

  const setApiStatusUi = (
    mode: "checking" | "online" | "auth_needed" | "offline",
    pillText: string,
    drawerSubText: string,
  ) => {
    topbarApiDot.className = `api-dot ${mode === "checking" ? "offline" : mode === "auth_needed" ? "error" : mode}`;
    topbarApiText.textContent = pillText;
    serverBadgeEl.textContent = drawerSubText;
    serverBadgeEl.style.color = mode === "online" ? "" : "#f2cc8f";
    if (mode === "offline") {
      submitJobBtn.title = "当前处于离线静态模式 — 请先启动服务或前往 API 设置";
      submitJobBtn.querySelector("span")!.textContent = "↑ 配置/发送";
    } else if (mode === "auth_needed") {
      submitJobBtn.title = "需要有效 API Key — 点击左侧 API 设置填写";
      submitJobBtn.querySelector("span")!.textContent = "↑ 需 API Key";
    } else {
      submitJobBtn.title = "发送 (Enter)";
      submitJobBtn.querySelector("span")!.textContent = "↑ 发送";
    }
  };

  const formatRelativeTime = (iso?: string): string => {
    if (!iso) return "";
    const ms = Date.now() - new Date(iso).getTime();
    if (!Number.isFinite(ms) || ms < 0) return "刚刚";
    const mins = Math.floor(ms / 60000);
    if (mins < 1) return "刚刚";
    if (mins < 60) return `${mins} 分钟前`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs} 小时前`;
    return `${Math.floor(hrs / 24)} 天前`;
  };

  const closeHomeLauncher = () => {
    homeLauncherModal.classList.add("hidden");
    if (!hasLoadedAnyModel && !liveDraft.active) {
      viewportEmptyStateEl.classList.remove("hidden");
    }
  };

  const openHomeLauncher = () => {
    closeHomeLauncherBtn.classList.toggle("hidden", !hasLoadedAnyModel);
    homeLauncherModal.classList.remove("hidden");
    renderHomeLauncherAssets();
    if (saasApiAvailable) {
      void refreshJobs();
    }
  };

  const openJobFromLauncher = (job: SaasJobDto) => {
    closeHomeLauncher();
    activateRailPanel("create", true);
    if (job.status === "waiting_for_input" || job.status === "running" || job.status === "queued") {
      setSaasTab("prompt");
      watchJobEvents(job.id, job.name, job.mode === "sculta" ? "sculta" : "prompt");
      return;
    }
    void loadJobChainIntoChat(job);
  };

  const renderHomeLauncherAssets = () => {
    const q = (launcherSearchInput?.value || "").trim().toLowerCase();
    const filtered = q
      ? latestJobsList.filter(
          (j) => j.name.toLowerCase().includes(q) || j.id.toLowerCase().includes(q),
        )
      : latestJobsList;
    launcherAssetsCount.textContent = String(latestJobsList.length);
    launcherApiSettingsBtn.classList.toggle(
      "hidden",
      jobsFetchState !== "auth_needed" && jobsFetchState !== "offline",
    );

    if (jobsFetchState === "loading") {
      launcherAssetsGrid.innerHTML = `<div class="launcher-empty-box">正在连接服务并加载历史资产...</div>`;
      return;
    }
    if (jobsFetchState === "auth_needed") {
      launcherAssetsGrid.innerHTML = `<div class="launcher-empty-box">当前服务开启了 API Key 鉴权。<br/>请先点击右上角「⚙ 配置 API」填写密钥后加载已有资产。</div>`;
      return;
    }
    if (jobsFetchState === "offline") {
      launcherAssetsGrid.innerHTML = `<div class="launcher-empty-box">当前处于离线静态预览模式，未检测到后端资产库。<br/>可点击右上角「👁 体验示例模型」或启动 SaaS 服务端。</div>`;
      return;
    }
    if (filtered.length === 0) {
      launcherAssetsGrid.innerHTML = q
        ? `<div class="launcher-empty-box">未找到匹配 “${escapeHtmlInline(q)}” 的资产，请尝试其他关键词或 Job ID。</div>`
        : `<div class="launcher-empty-box">暂无已创建的 3D 资产。<br/>在左侧输入描述即可开始创建你的第一个 3D 角色！</div>`;
      return;
    }

    launcherAssetsGrid.innerHTML = "";
    for (const job of filtered.slice(0, 30)) {
      const card = document.createElement("button");
      card.type = "button";
      card.className = "launcher-asset-card";
      card.dataset.testid = "launcher-asset-card";
      card.dataset.jobId = job.id;

      const thumbRaw = job.artifacts["preview.png"] || getJobReferenceThumbUrl(job);
      const thumbHtml = thumbRaw
        ? `<img src="${withApiKeyQuery(thumbRaw)}" alt="${escapeHtmlInline(job.name)}" loading="lazy" />`
        : `<div class="launcher-asset-thumb-empty" aria-hidden="true">🧊</div>`;
      const rc = job.telemetry?.visualCritique?.scores.referenceConsistency;
      const scoreHtml =
        typeof rc === "number" ? `<span class="launcher-asset-score">🎯 ${rc}/100</span>` : "";
      const verText = `v${job.version ?? 1}`;
      const jointsMeta = job.telemetry ? `${job.telemetry.jointCount} joints` : job.mode;
      const timeMeta = formatRelativeTime(job.createdAt);

      card.innerHTML = `
        <div class="launcher-asset-thumb">
          ${thumbHtml}
          <div class="launcher-asset-badges">
            <span class="asset-ver-badge">${verText}</span>
            <span class="badge-status badge-${job.status}">${job.status}</span>
          </div>
          ${scoreHtml}
        </div>
        <div class="launcher-asset-body">
          <div class="launcher-asset-name" title="${escapeHtmlInline(job.name)}">${escapeHtmlInline(job.name)}</div>
          <div class="launcher-asset-id">${escapeHtmlInline(job.id)}</div>
          <div class="launcher-asset-meta">
            <span>${escapeHtmlInline(jointsMeta)}</span>
            <span>${escapeHtmlInline(timeMeta)}</span>
          </div>
        </div>
      `;
      card.addEventListener("click", () => openJobFromLauncher(job));
      launcherAssetsGrid.appendChild(card);
    }
  };

  const loadSampleMascotDemo = async () => {
    closeHomeLauncher();
    topbarAssetName.textContent = "Nuwa Mascot (示例)";
    topbarAssetVer.textContent = "v1";
    topbarAssetVer.classList.remove("hidden");
    topbarJobId.classList.add("hidden");
    await loadAsset("/nuwa-mascot.glb", "/nuwa-rig.json");
  };

  const startCreateFromLauncher = (overridePrompt?: string) => {
    const text = (overridePrompt ?? launcherPromptInput.value).trim();
    if (!text) {
      launcherPromptInput.focus();
      return;
    }
    autoRefChk.checked = launcherAutoRefChk.checked;
    launcherPromptInput.value = "";
    closeHomeLauncher();
    resetConversationThread();
    activateRailPanel("create", true);
    setSaasTab("prompt");
    void sendConversationalMessage(text);
  };

  openHomeLauncherBtn.addEventListener("click", openHomeLauncher);
  emptyOpenHomeBtn.addEventListener("click", openHomeLauncher);
  emptyLoadDemoBtn.addEventListener("click", () => void loadSampleMascotDemo());
  launcherLoadDemoBtn.addEventListener("click", () => void loadSampleMascotDemo());
  closeHomeLauncherBtn.addEventListener("click", closeHomeLauncher);
  homeLauncherModal.addEventListener("click", (ev) => {
    if (ev.target === homeLauncherModal && hasLoadedAnyModel) {
      closeHomeLauncher();
    }
  });
  launcherApiSettingsBtn.addEventListener("click", () => {
    closeHomeLauncher();
    openApiSettings();
  });
  launcherStartCreateBtn.addEventListener("click", () => startCreateFromLauncher());
  launcherPromptInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      startCreateFromLauncher();
    }
  });
  launcherNewChatBtn.addEventListener("click", () => {
    closeHomeLauncher();
    resetConversationThread();
    activateRailPanel("create", true);
    setSaasTab("prompt");
    promptInput.focus();
  });
  launcherNewScultaBtn.addEventListener("click", () => {
    closeHomeLauncher();
    activateRailPanel("create", true);
    setSaasTab("sculta");
    scultaInput.focus();
  });
  launcherRefreshBtn.addEventListener("click", () => {
    if (!saasApiAvailable) {
      void detectSaasBackend();
    } else {
      void refreshJobs();
    }
  });
  launcherSearchInput.addEventListener("input", renderHomeLauncherAssets);
  document.querySelectorAll<HTMLButtonElement>("[data-launcher-starter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const p = btn.dataset.launcherStarter;
      if (p) startCreateFromLauncher(p);
    });
  });

  const refreshJobs = async () => {
    if (!saasApiAvailable) {
      jobsFetchState = "offline";
      renderHomeLauncherAssets();
      return;
    }
    try {
      const res = await fetch("/api/v1/jobs?limit=30", { headers: getApiHeaders() });
      if (!res.ok) {
        jobsListFullEl.innerHTML = `<li class="jobs-empty">需要有效 API Key (${res.status})</li>`;
        if (res.status === 401) {
          jobsFetchState = "auth_needed";
          setApiStatusUi("auth_needed", "需 API Key", "需要 API Key（点击前往填写）");
        }
        renderHomeLauncherAssets();
        return;
      }
      const data = (await res.json()) as { jobs: SaasJobDto[] };
      latestJobsList = data.jobs || [];
      jobsFetchState = "ready";
      renderHomeLauncherAssets();
      if (latestJobsList.length === 0) {
        jobsListFullEl.innerHTML = '<li class="jobs-empty">暂无任务记录，在对话台输入描述开始创作</li>';
        return;
      }
      renderJobsIntoList(jobsListFullEl, latestJobsList);
    } catch {
      jobsFetchState = "offline";
      renderHomeLauncherAssets();
      jobsListFullEl.innerHTML = '<li class="jobs-empty">无法连接 SaaS API</li>';
    }
  };

  const watchJobEvents = (
    jobId: string,
    jobTitle?: string,
    jobMode?: "prompt" | "sculta",
    existingTurn?: AgentTurnView,
  ) => {
    activeEventSource?.close();
    stopLiveTimer();
    liveStartedAtMs = Date.now();
    lastLoadedPreviewVersion = 0;
    loadedRefGlbForJob = null;

    const turn =
      existingTurn ||
      getOrCreateJobTurn(jobId, jobTitle || jobId, jobMode ?? "prompt", "");
    turn.setJobId(jobId);
    jobTurnMap.set(jobId, turn);
    turn.setRunDot("running");
    turn.setStep("route");
    liveTurntableActive = true;

    liveTimerHandle = window.setInterval(() => {
      turn.setTimer(formatDuration(Date.now() - liveStartedAtMs));
    }, 500);

    const es = new EventSource(withApiKeyQuery(`/api/v1/jobs/${jobId}/events`));
    activeEventSource = es;

    const processMilestone = (ev: JobEventDto, job: SaasJobDto) => {
      turn.appendLog(ev.stage, ev.message);
      turn.setRunTitle(ev.message.slice(0, 44));

      if (ev.stage === "agent_init" || ev.stage === "reference_search") {
        turn.setStep("route");
        turn.upsertToolPill("route", "体态与参考路由", "active");
      } else if (ev.stage === "edit_base_ready") {
        turn.setStep("route");
        turn.upsertToolPill("edit_base", "读取上一版源码", "done");
        const parentVer = Number(ev.data?.parentVersion || 1);
        const parentPreviewUrl = typeof ev.data?.parentPreviewUrl === "string" ? ev.data.parentPreviewUrl : "";
        const refGlbUrl = typeof ev.data?.refGlbUrl === "string" ? ev.data.refGlbUrl : "";
        const parts = Array.isArray(ev.data?.parts) ? (ev.data.parts as string[]) : undefined;
        turn.setParts(parts);
        if (parentPreviewUrl) turn.addSnapshot(withApiKeyQuery(parentPreviewUrl), `原版 v${parentVer}`);
        if (refGlbUrl && loadedRefGlbForJob !== job.id) {
          loadedRefGlbForJob = job.id;
          void loadAsset(withApiKeyQuery(refGlbUrl), undefined, { animateBuildUp: false });
        }
      } else if (ev.stage === "reference_ready") {
        turn.setStep("route");
        turn.upsertToolPill("route", "原 4 视图参考就绪", "done");
        const thumbUrl = typeof ev.data?.thumbUrl === "string" ? ev.data.thumbUrl : "";
        const refGlbUrl = typeof ev.data?.refGlbUrl === "string" ? ev.data.refGlbUrl : "";
        if (thumbUrl) {
          const fullThumbUrl = withApiKeyQuery(thumbUrl);
          turn.addSnapshot(fullThumbUrl, "原 4 视图", () => {
            const latest = cachedJobsById.get(job.id) || job;
            if (latest.artifacts["preview.png"]) {
              openReferenceCompareLightbox(latest);
            } else {
              openSingleImageLightbox(fullThumbUrl, `${latest.name} · 原 4 视图参考图`, latest.referenceAsset?.attribution);
            }
          });
        }
        if (refGlbUrl && loadedRefGlbForJob !== job.id) {
          loadedRefGlbForJob = job.id;
          void loadAsset(withApiKeyQuery(refGlbUrl), undefined, { animateBuildUp: true });
        }
      } else if (ev.stage === "agent_tool") {
        const tn = String(ev.data?.toolName || "");
        if (tn === "write" || tn === "edit" || tn === "sculta_spec") {
          turn.setStep("code");
          turn.upsertToolPill("code", "编写 Sculta 脚本", "active");
        } else if (tn === "sculta_build_and_qa") {
          turn.setStep("compile");
          turn.upsertToolPill("code", "Sculta 脚本完成", "done");
          turn.upsertToolPill("compile", "水密编译与绑骨校验", "active");
        } else if (tn === "read") {
          turn.setStep("qa");
          turn.upsertToolPill("qa", "四视图视觉验收", "active");
        }
      } else if (ev.stage === "compiling" || ev.stage === "compile_retry") {
        turn.setStep("compile");
        turn.upsertToolPill("compile", "Sculta 水密编译", "active");
      } else if (ev.stage === "preview_ready") {
        turn.setStep("qa");
        turn.upsertToolPill("compile", "水密编译通过", "done");
        const rigScore = typeof ev.data?.rigQaScore === "number" ? ev.data.rigQaScore : null;
        if (rigScore !== null) {
          turn.upsertToolPill(
            "rig_qa",
            `Rig QA ${rigScore}/100`,
            ev.data?.rigQaOk ? "done" : "active",
          );
        }
        const iter = Number(ev.data?.iteration || 1);
        const parts = Array.isArray(ev.data?.parts) ? (ev.data.parts as string[]) : undefined;
        turn.setParts(parts);
        const previewUrl = typeof ev.data?.previewUrl === "string" ? ev.data.previewUrl : "";
        const modelUrl = typeof ev.data?.modelUrl === "string" ? ev.data.modelUrl : "";
        const rigUrl = typeof ev.data?.rigUrl === "string" ? ev.data.rigUrl : "";
        if (previewUrl) {
          const fullPreviewUrl = withApiKeyQuery(previewUrl);
          turn.addSnapshot(fullPreviewUrl, `v${iter} 四视图`, () => {
            const latest = cachedJobsById.get(job.id) || job;
            if (getJobReferenceThumbUrl(latest)) {
              openReferenceCompareLightbox(latest);
            } else {
              openSingleImageLightbox(fullPreviewUrl, `${latest.name} · v${iter} 3D 四视图`);
            }
          });
        }
        if (modelUrl && iter > lastLoadedPreviewVersion) {
          lastLoadedPreviewVersion = iter;
          void loadAsset(
            withApiKeyQuery(modelUrl),
            rigUrl ? withApiKeyQuery(rigUrl) : undefined,
            { animateBuildUp: true },
          );
        }
      } else if (ev.stage === "visual_critique") {
        turn.setStep("qa");
        turn.upsertToolPill("vlm_critic", "VLM 四视图一致性校验", "active");
      } else if (ev.stage === "visual_critique_done") {
        turn.setStep("qa");
        const isUnv = ev.data?.verificationStatus === "unverified";
        const rc =
          typeof ev.data?.referenceConsistency === "number"
            ? ev.data.referenceConsistency
            : null;
        const overall = typeof ev.data?.overall === "number" ? ev.data.overall : null;
        const refLbl = ev.data?.referenceKind === "single-view" ? "参考图一致" : "四视图一致";
        const pillText = isUnv
          ? "⚠ 一致性未校验"
          : rc !== null
            ? `🎯 ${refLbl} ${rc}/100`
            : overall !== null
              ? `🎨 视觉评分 ${overall}/100`
              : "视觉校验完成";
        turn.upsertToolPill("vlm_critic", pillText, !isUnv && ev.data?.pass ? "done" : "active");
      } else if (ev.stage === "visual_refinement") {
        turn.setStep("code");
        turn.upsertToolPill("qa", "进入多轮视觉精修", "active");
      } else if (ev.stage === "auto_consistency_refine") {
        const followVer = Number(ev.data?.followUpVersion || 2);
        const followScore = ev.data?.referenceConsistency;
        const followThresh = ev.data?.threshold ?? consistencyThreshold;
        turn.upsertToolPill(
          "auto_refine",
          `🔄 一致性 ${followScore ?? "--"}<${followThresh} · 自动精修 v${followVer}`,
          "active",
        );
      } else if (ev.stage === "auto_consistency_limit") {
        turn.upsertToolPill("auto_refine", "⚠ 已达自动精修上限", "done");
      } else if (ev.stage === "kitbash_merge") {
        turn.setStep("done");
        turn.upsertToolPill("kitbash", "Kitbash GLB 合并", "done");
      }
    };

    const handleUpdate = (raw: string, isSnapshot: boolean) => {
      try {
        const payload = JSON.parse(raw) as { job: SaasJobDto; event?: JobEventDto };
        const job = payload.job;
        cachedJobsById.set(job.id, job);

        if (isSnapshot && Array.isArray(job.events)) {
          turn.clearLogs();
          for (const pastEv of job.events.slice(-10)) {
            processMilestone(pastEv, job);
          }
        } else if (payload.event) {
          processMilestone(payload.event, job);
        }

        renderArtifactsOnTurn(turn, job);
        scrollChatToBottom();

        if (job.status === "waiting_for_input" && job.checkpoint) {
          stopLiveTimer();
          liveTurntableActive = false;
          turn.setRunDot("running");
          turn.setRunTitle(job.checkpoint.title);
          renderHitlCheckpointInTurn(job, turn);
          syncComposerContextUi();
          void refreshJobs();
          return;
        }

        if (job.status === "running" || job.status === "queued") {
          if (activeHitlJob?.id === job.id) {
            turn.clearHitlSlot();
            activeHitlJob = null;
            syncComposerContextUi();
          }
        }

        if (job.status === "succeeded") {
          clearLiveDraftStage();
          turn.clearHitlSlot();
          if (activeHitlJob?.id === job.id) activeHitlJob = null;
          stopLiveTimer();
          turn.setStep("done");
          turn.setRunDot("done");
          turn.setRunTitle(`建模完成 · ${job.name} (v${job.version ?? 1})`);
          liveTurntableActive = false;
          if (!turn.getHasReceivedCode()) {
            turn.setViewMode("log");
          }
          const doneRefUrl = getJobReferenceThumbUrl(job);
          if (doneRefUrl) {
            turn.addSnapshot(withApiKeyQuery(doneRefUrl), "原 4 视图", () => {
              if (job.artifacts["preview.png"]) {
                openReferenceCompareLightbox(job);
              } else {
                openSingleImageLightbox(
                  withApiKeyQuery(doneRefUrl),
                  `${job.name} · 原 4 视图参考图`,
                  job.referenceAsset?.attribution,
                );
              }
            });
          }
          if (job.artifacts["preview.png"]) {
            turn.addSnapshot(withApiKeyQuery(job.artifacts["preview.png"]), `v${job.version ?? 1} 四视图`, () => {
              if (doneRefUrl) {
                openReferenceCompareLightbox(job);
              } else {
                openSingleImageLightbox(
                  withApiKeyQuery(job.artifacts["preview.png"]),
                  `${job.name} (v${job.version ?? 1}) · 3D 四视图`,
                );
              }
            });
          }
          const rigScoreText = job.telemetry?.rigQa
            ? ` · 🩺 Rig QA **${job.telemetry.rigQa.score}/100**`
            : "";
          const refScoreVal = job.telemetry?.visualCritique?.scores.referenceConsistency;
          const refScoreText =
            typeof refScoreVal === "number" ? ` · 🎯 四视图一致 **${refScoreVal}/100**` : "";
          const regCmp = job.telemetry?.versionComparison;
          const regNoteText =
            regCmp?.regressed && regCmp.bestLineageJobId !== job.id
              ? ` · ⚠ 检测到较 v${regCmp.parentVersion} 分数回退（可在下方一键切回最佳 v${regCmp.bestLineageVersion}）`
              : "";
          const doneMsg = `已完成 **${job.name} (v${job.version ?? 1})**：\`${job.summary || "WT=ok"}\`${rigScoreText}${refScoreText}${regNoteText}。你可以继续输入修改意见（或点击 3D 画布部件 @精准微调）。`;
          turn.setReply(doneMsg);
          chatHistory.push({ role: "assistant", text: doneMsg });
          turn.renderSuggestions(
            [
              { label: "🎩 头顶加贝雷帽", prompt: "在头顶加一顶复古贝雷帽并绑定到 head 关节" },
              { label: "🎨 调整配色", prompt: "将主色调优化为更温暖有层次的莫兰迪色系" },
              { label: "🩺 检查部件与绑骨", prompt: "分析一下当前模型有哪些部件和绑骨状态？" },
            ],
            (p) => {
              void sendConversationalMessage(p);
            },
          );

          const shouldAnimate = job.effectiveRemixMode === "kitbash" || lastLoadedPreviewVersion === 0;
          void loadJobIntoViewport(job, shouldAnimate);
          void refreshJobs();

          const followUpId =
            job.autoFollowUpJobId ||
            (payload.event?.stage === "auto_consistency_refine" &&
            typeof payload.event.data?.followUpJobId === "string"
              ? payload.event.data.followUpJobId
              : undefined);
          if (followUpId && !followedAutoRefineIds.has(followUpId)) {
            followedAutoRefineIds.add(followUpId);
            es.close();
            const rcVal = job.telemetry?.visualCritique?.scores.referenceConsistency;
            const thrVal = job.referenceConsistencyThreshold ?? consistencyThreshold;
            const autoTurn = createAssistantTurnView(
              `🔄 检测到四视图一致性 **${rcVal ?? "--"}/100** 低于门槛 **${thrVal}/100**，系统已自动发起下一轮精修任务 (\`${followUpId}\`)：`,
            );
            autoTurn.setJobId(followUpId);
            chatThreadEl.appendChild(autoTurn.el);
            scrollChatToBottom();
            watchJobEvents(followUpId, `${job.name} (v${(job.version ?? 1) + 1})`, "prompt", autoTurn);
            return;
          }
          if (job.videoStatus !== "queued" && job.videoStatus !== "rendering") {
            es.close();
          }
        } else if (job.status === "failed") {
          clearLiveDraftStage();
          turn.clearHitlSlot();
          if (activeHitlJob?.id === job.id) activeHitlJob = null;
          stopLiveTimer();
          turn.setRunDot("error");
          turn.setRunTitle(`建模失败：${job.error || "Unknown error"}`);
          liveTurntableActive = false;
          const failMsg = `建模未完成：${job.error || "Unknown error"}`;
          turn.setReply(failMsg);
          if (activeTab === "sculta") {
            scultaStatusBox.classList.remove("hidden");
            scultaStatusText.textContent = failMsg;
          }
          syncComposerContextUi();
          void refreshJobs();
          es.close();
        }
      } catch {
        // Ignore malformed frame
      }
    };

    es.addEventListener("snapshot", (ev) => handleUpdate((ev as MessageEvent).data, true));
    es.addEventListener("progress", (ev) => handleUpdate((ev as MessageEvent).data, false));
    es.addEventListener("stream", (ev) => {
      try {
        const chunk = JSON.parse((ev as MessageEvent).data) as JobStreamDto;
        if (chunk.kind === "code" && chunk.content) {
          turn.setStep("code");
          turn.upsertToolPill("code", "实时编写 Sculta 脚本", "active");
          turn.setCode(chunk.content);
          turn.setParts(chunk.parts);
          if (chunk.fullCode && lastLoadedPreviewVersion === 0) {
            applyLiveDraftCode(chunk.fullCode, loadedRefGlbForJob === jobId);
          }
        } else if (chunk.kind === "thought" && chunk.content) {
          turn.setThought(chunk.content);
        }
      } catch {
        // Ignore malformed stream chunk
      }
    });
    es.onerror = () => {
      es.close();
    };
  };

  const detectSaasBackend = async () => {
    try {
      const res = await fetch("/api/health");
      if (!res.ok) throw new Error("not ok");
      const info = (await res.json()) as {
        authRequired: boolean;
        llmConfigured: boolean;
        llm?: { provider: string | null; modelId: string | null };
        consistencyDefaults?: {
          referenceConsistencyThreshold: number;
          maxAutoConsistencyRetries: number;
        };
        status: string;
      };
      if (
        info.consistencyDefaults &&
        localStorage.getItem(CONSISTENCY_THRESHOLD_STORAGE_KEY) === null
      ) {
        syncConsistencyThresholdUi(info.consistencyDefaults.referenceConsistencyThreshold, false);
      }
      saasApiAvailable = true;
      const llmTag =
        info.llmConfigured && info.llm?.modelId
          ? `Pi AI · ${info.llm.modelId}`
          : info.llmConfigured
            ? "Pi AI Ready"
            : "Sculta Direct";
      const hasKey = Boolean(apiKeyInput.value.trim());
      if (info.authRequired && !hasKey) {
        setApiStatusUi("auth_needed", "需 API Key", `API Online · 请先填写 API Key (${llmTag})`);
      } else {
        setApiStatusUi(
          "online",
          info.llm?.modelId ? `在线 · ${info.llm.modelId}` : "API 已连接",
          `${info.authRequired ? "API Key" : "Open Demo"} · ${llmTag}`,
        );
      }
      await refreshJobs();
      if (deepLinkJobId) {
        const existing = cachedJobsById.get(deepLinkJobId);
        if (existing) {
          void openJobFromLauncher(existing);
        } else {
          try {
            const jr = await fetch(`/api/v1/jobs/${encodeURIComponent(deepLinkJobId)}`, {
              headers: getApiHeaders(),
            });
            if (jr.ok) {
              const jd = (await jr.json()) as { job?: SaasJobDto };
              if (jd.job) void openJobFromLauncher(jd.job);
            }
          } catch {
            // Ignore failed deep-link lookup
          }
        }
      }
    } catch {
      saasApiAvailable = false;
      jobsFetchState = "offline";
      renderHomeLauncherAssets();
      setApiStatusUi(
        "offline",
        "静态预览",
        "静态预览模式（点击配置 API 或启动服务端）",
      );
    }
  };

  const setSaasTab = (tab: "prompt" | "sculta") => {
    activeTab = tab;
    document.querySelectorAll<HTMLButtonElement>("[data-saas-tab]").forEach((btn) => {
      const isSelected = btn.dataset.saasTab === tab;
      btn.classList.toggle("active", isSelected);
      btn.setAttribute("aria-selected", String(isSelected));
    });
    promptPane.classList.toggle("hidden", tab !== "prompt");
    scultaPane.classList.toggle("hidden", tab !== "sculta");
  };

  document.querySelectorAll<HTMLButtonElement>("[data-saas-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      setSaasTab(btn.dataset.saasTab as "prompt" | "sculta");
    });
  });

  toggleDrawerBtn.addEventListener("click", () => {
    const opening = !drawer.classList.contains("open");
    if (isZenMode && opening) setZenMode(false);
    setDrawerOpen(opening, true);
    document.querySelectorAll<HTMLButtonElement>("[data-rail-panel]").forEach((b) => {
      b.classList.toggle("active", opening && b.dataset.railPanel === activeRailPanel);
    });
    if (opening && !saasApiAvailable) {
      void detectSaasBackend();
    }
  });

  closeDrawerBtn.addEventListener("click", () => {
    setDrawerOpen(false, true);
    document.querySelectorAll<HTMLButtonElement>("[data-rail-panel]").forEach((b) => {
      b.classList.remove("active");
    });
  });

  toggleInspectorBtn.addEventListener("click", () => {
    if (isZenMode) setZenMode(false);
    setInspectorOpen(!hudPanel.classList.contains("open"), true);
  });

  closeInspectorBtn.addEventListener("click", () => {
    setInspectorOpen(false, true);
  });

  drawerBackdropEl.addEventListener("click", () => {
    setDrawerOpen(false, false);
    setInspectorOpen(false, false);
    document.querySelectorAll<HTMLButtonElement>("[data-rail-panel]").forEach((b) => b.classList.remove("active"));
  });

  zenModeBtn.addEventListener("click", () => {
    setZenMode(!isZenMode);
    handleViewportResize();
  });

  zenExitPill.addEventListener("click", () => {
    setZenMode(false);
    handleViewportResize();
  });

  const openApiSettings = () => {
    if (isZenMode) setZenMode(false);
    activateRailPanel("settings", true);
    setTimeout(() => apiKeyInput.focus(), 50);
  };

  apiStatusBtn.addEventListener("click", openApiSettings);
  serverBadgeEl.addEventListener("click", openApiSettings);
  webglOpenSettingsBtn.addEventListener("click", openApiSettings);

  shortcutsHelpBtn.addEventListener("click", () => {
    const opening = shortcutsPopover.classList.contains("hidden");
    shortcutsPopover.classList.toggle("hidden", !opening);
    shortcutsHelpBtn.setAttribute("aria-expanded", String(opening));
  });

  closeShortcutsBtn.addEventListener("click", () => {
    shortcutsPopover.classList.add("hidden");
    shortcutsHelpBtn.setAttribute("aria-expanded", "false");
  });

  loadTemplateBtn.addEventListener("click", async () => {
    try {
      const res = await fetch("/api/v1/templates/nuwa-mascot");
      if (!res.ok) return;
      const data = (await res.json()) as { source: string };
      scultaInput.value = data.source;
      setSaasTab("sculta");
    } catch {
      // Ignore in static preview mode
    }
  });

  const updateSelectedReferenceUi = () => {
    refResultsGrid.querySelectorAll<HTMLElement>(".ref-card").forEach((el) => {
      el.classList.toggle("selected", el.dataset.refId === selectedReference?.id);
    });
    const kitbashOpt = remixModeSelect.querySelector<HTMLOptionElement>('option[value="kitbash"]');
    if (kitbashOpt) {
      const blocked = Boolean(selectedReference && !selectedReference.supportsKitbash);
      kitbashOpt.disabled = blocked;
      if (blocked && remixModeSelect.value === "kitbash") {
        remixModeSelect.value = "rebuild";
      }
    }
    syncComposerContextUi();
  };

  clearRefBtn.addEventListener("click", () => {
    selectedReference = null;
    updateSelectedReferenceUi();
  });

  refSearchBtn.addEventListener("click", async () => {
    if (!saasApiAvailable) await detectSaasBackend();
    const q = (refQueryInput.value.trim() || promptInput.value.trim()).slice(0, 300);
    if (!q) {
      showNoticeMessage("请输入主体描述（将通过图像模型生成四视图）或直接粘贴图片 URL。");
      return;
    }
    refSearchBtn.disabled = true;
    refSearchBtn.textContent = "生成中...";
    try {
      const res = await fetch("/api/v1/references/generate", {
        method: "POST",
        headers: getApiHeaders(),
        body: JSON.stringify({ query: q }),
      });
      const data = (await res.json()) as {
        results?: CcReferenceDto[];
        imageLlmConfigured?: boolean;
        model?: string;
        backendUsed?: string;
        setupHint?: string;
        error?: string;
      };
      if (!res.ok) {
        showNoticeMessage(`四视图生成失败: ${data.error || res.statusText}`);
        return;
      }
      const list = data.results || [];
      refResultsGrid.innerHTML = "";
      refResultsGrid.classList.remove("hidden");
      if (list.length === 0) {
        const hint =
          data.setupHint ||
          `图像模型（${data.model || "Workers AI"}）暂未能生成四视图参考图，可检查服务配置或直接粘贴图片 URL。`;
        refResultsGrid.innerHTML = `<div class="jobs-empty" style="grid-column:span 2;line-height:1.45">${hint}</div>`;
        return;
      }
      for (const item of list) {
        const card = document.createElement("div");
        card.className = "ref-card";
        card.dataset.refId = item.id;
        card.title = item.attribution;
        const badgeLabel =
          item.provider === "image-llm"
            ? "AI 4-View"
            : item.provider === "custom-url"
              ? "Image Ref"
              : `${item.license}${item.supportsKitbash ? " · GLB" : ""}`;
        const providerLabel =
          item.provider === "image-llm" ? item.author || data.model || "AI Image" : item.provider;
        const thumbUrl = withApiKeyQuery(item.thumbnailUrl || item.imageUrl || "");
        const fullImgUrl = withApiKeyQuery(item.imageUrl || item.thumbnailUrl || "");
        card.innerHTML = `
          <img src="${thumbUrl}" alt="${item.title}" loading="lazy" />
          <button class="ref-zoom-btn" type="button" data-role="zoom-ref" title="查看高清原图">🔍 看大图</button>
          <div class="ref-card-meta">
            <div class="ref-card-title">${item.title}</div>
            <div class="ref-card-sub">
              <span class="ref-license-tag">${badgeLabel}</span>
              <span>${providerLabel}</span>
            </div>
          </div>
        `;
        card.querySelector<HTMLButtonElement>('[data-role="zoom-ref"]')?.addEventListener("click", (ev) => {
          ev.stopPropagation();
          openSingleImageLightbox(
            fullImgUrl,
            `${item.title} · ${isFourViewAsset(item) ? "原 4 视图参考图" : "原参考图"}`,
            item.attribution,
          );
        });
        card.addEventListener("click", () => {
          selectedReference = selectedReference?.id === item.id ? null : item;
          updateSelectedReferenceUi();
        });
        refResultsGrid.appendChild(card);
      }
      if (
        (data.backendUsed === "direct-url" ||
          data.backendUsed === "image-llm" ||
          data.backendUsed === "cloudflare-ai") &&
        list.length === 1
      ) {
        selectedReference = list[0];
      }
      updateSelectedReferenceUi();
    } catch (err) {
      showNoticeMessage(`四视图生成网络错误: ${String(err)}`);
    } finally {
      refSearchBtn.disabled = false;
      refSearchBtn.textContent = "✨ 生成四视图";
    }
  });

  const buildRigChatContext = () => {
    if (!lastWebglRigReport && !autoRig) return undefined;
    return {
      score: lastWebglRigReport?.score,
      ok: lastWebglRigReport?.ok,
      failedChecks: lastWebglRigReport?.checks
        .filter((c) => c.status !== "pass")
        .map((c) => `${c.label}: ${c.detail}`),
      partCount: sceneParts.length,
      jointCount: autoRig?.jointCount,
      archetype: autoRig?.archetype,
    };
  };

  let isSendingChat = false;

  const sendConversationalMessage = async (overrideText?: string) => {
    if (isSendingChat) return;
    const rawText = (overrideText ?? promptInput.value).trim();
    if (!rawText) {
      promptInput.focus();
      return;
    }

    if (!saasApiAvailable) {
      chatWelcomeEl.classList.add("hidden");
      chatThreadEl.appendChild(createUserBubbleElement(rawText));
      const offlineTurn = createAssistantTurnView(
        "当前处于**离线静态预览模式**，暂未连接到 SaaS 生成服务端。你可以先点击右上角「静态预览」前往配置 API 或启动服务端，再试一次。",
      );
      offlineTurn.renderArtifacts([{ label: "⚙ 打开 API 设置", onClick: openApiSettings }]);
      chatThreadEl.appendChild(offlineTurn.el);
      scrollChatToBottom();
      promptInput.value = "";
      autoGrowComposer();
      return;
    }

    const partAttachment = attachedPartName;
    const refAttachment = selectedReference;
    const userTags: string[] = [];
    if (partAttachment) userTags.push(`@${partAttachment}`);
    if (refAttachment) userTags.push(`参考: ${refAttachment.title}`);

    chatWelcomeEl.classList.add("hidden");
    setRefPopoverOpen(false);
    chatThreadEl.appendChild(createUserBubbleElement(rawText, userTags));
    if (!overrideText) {
      promptInput.value = "";
      autoGrowComposer();
    }
    attachComposerPart(null);
    scrollChatToBottom();

    // If Gate 2 (Visual QA) is paused waiting for human review, route text directly as refine_visual feedback!
    if (activeHitlJob?.status === "waiting_for_input" && activeHitlJob.checkpoint?.kind === "visual_qa") {
      const fb = partAttachment && !rawText.includes(partAttachment)
        ? `针对部件 ${partAttachment}：${rawText}`
        : rawText;
      await submitHitlResume({ action: "refine_visual", feedback: fb }, jobTurnMap.get(activeHitlJob.id));
      return;
    }

    const canEditBound = Boolean(
      !composerForceNewMode &&
        activeLoadedJob &&
        activeLoadedJob.status === "succeeded" &&
        activeLoadedJob.artifacts["source.sculta"],
    );

    const turn = createAssistantTurnView("思考并分析意图中...");
    chatThreadEl.appendChild(turn.el);
    scrollChatToBottom();

    isSendingChat = true;
    submitJobBtn.disabled = true;

    try {
      // Capture lightweight viewport snapshot when user asks a visual inspection question
      let viewportScreenshot: string | undefined;
      if (
        webglAvailable &&
        renderer &&
        /(看|穿模|比例|好不好|评价|外观|怎么改|哪里|瑕疵|视觉|效果)/.test(rawText)
      ) {
        try {
          renderer.render(scene, camera);
          viewportScreenshot = canvas.toDataURL("image/jpeg", 0.72);
        } catch {
          viewportScreenshot = undefined;
        }
      }

      const chatRes = await fetch("/api/v1/agent/chat", {
        method: "POST",
        headers: getApiHeaders(),
        body: JSON.stringify({
          message: rawText,
          conversationId: activeConversationId,
          history: chatHistory.slice(-8),
          activeJobId: canEditBound && activeLoadedJob ? activeLoadedJob.id : undefined,
          selectedPart: partAttachment || undefined,
          viewportScreenshot,
          rigContext: buildRigChatContext(),
          hasReferenceAttached: Boolean(refAttachment),
          forceAction: composerForceNewMode ? "generate" : "auto",
        }),
      });
      const routeData = (await chatRes.json()) as {
        action?: "reply" | "generate" | "edit" | "search_refs" | "tool_executed";
        reply?: string;
        conversationId?: string;
        refinedPrompt?: string;
        suggestedName?: string;
        references?: CcReferenceDto[];
        toolResults?: Array<{
          tool: string;
          args: Record<string, unknown>;
          ok: boolean;
          summary: string;
          data?: Record<string, unknown>;
        }>;
        suggestedPrompts?: Array<{ label: string; prompt: string }>;
        error?: string;
      };
      if (routeData.conversationId) {
        activeConversationId = routeData.conversationId;
      }
      if (!chatRes.ok || !routeData.action) {
        turn.setReply(`请求出错：${routeData.error || chatRes.statusText}`);
        return;
      }

      chatHistory.push({ role: "user", text: rawText });
      if (routeData.reply) {
        turn.setReply(routeData.reply);
        if (
          routeData.action === "reply" ||
          routeData.action === "search_refs" ||
          routeData.action === "tool_executed"
        ) {
          chatHistory.push({ role: "assistant", text: routeData.reply });
        }
      }

      if (routeData.action === "tool_executed") {
        if (routeData.toolResults?.length) {
          turn.ensureRunCard("工具执行完成", "log");
          turn.setRunDot("done");
          for (const tr of routeData.toolResults) {
            turn.upsertToolPill(`orch:${tr.tool}`, `${tr.tool}: ${tr.summary}`, "done");
            if (
              tr.tool === "rebind_part" &&
              tr.ok &&
              activeLoadedJob &&
              activeLoadedJob.artifacts["model.glb"] &&
              typeof tr.data?.rigUrl === "string"
            ) {
              void loadAsset(
                withApiKeyQuery(activeLoadedJob.artifacts["model.glb"]),
                withApiKeyQuery(tr.data.rigUrl),
                { animateBuildUp: false },
              );
            } else if (tr.tool === "set_part_material" && tr.ok && tr.data?.materials && autoRig) {
              currentPartMaterials = tr.data.materials as PartMaterialOverridesMap;
              applyMaterialPreset(autoRig.root, currentPreset, currentPartMaterials);
            } else if (tr.tool === "rollback_version" && tr.ok && typeof tr.data?.targetJobId === "string") {
              const targetId = tr.data.targetJobId;
              const cached = cachedJobsById.get(targetId);
              if (cached) {
                void loadJobIntoViewport(cached, false);
              } else {
                void fetch(`/api/v1/jobs/${targetId}`, { headers: getApiHeaders() })
                  .then((r) => (r.ok ? r.json() : null))
                  .then((d: { job?: SaasJobDto } | null) => {
                    if (d?.job) void loadJobIntoViewport(d.job, false);
                  });
              }
            } else if (tr.tool === "cancel_job" && tr.ok) {
              void refreshJobs();
            } else if (tr.tool === "render_video" && tr.ok && activeLoadedJob) {
              watchJobEvents(activeLoadedJob.id, activeLoadedJob.name, "prompt", turn);
              void refreshJobs();
            }
          }
        }
        if (routeData.suggestedPrompts?.length) {
          turn.renderSuggestions(routeData.suggestedPrompts, (p) => {
            void sendConversationalMessage(p);
          });
        }
        scrollChatToBottom();
        return;
      }

      if (routeData.action === "reply") {
        if (routeData.suggestedPrompts?.length) {
          turn.renderSuggestions(routeData.suggestedPrompts, (p) => {
            void sendConversationalMessage(p);
          });
        }
        scrollChatToBottom();
        return;
      }

      if (routeData.action === "search_refs") {
        if (routeData.references?.length) {
          turn.renderReferences(
            routeData.references as CcReferenceDto[],
            () => selectedReference?.id ?? null,
            (picked) => {
              selectedReference = selectedReference?.id === picked.id ? null : picked;
              updateSelectedReferenceUi();
            },
            withApiKeyQuery,
            (item) => {
              const fullUrl = withApiKeyQuery(item.imageUrl || item.thumbnailUrl || "");
              if (fullUrl) {
                openSingleImageLightbox(
                  fullUrl,
                  `${item.title} · ${isFourViewAsset(item) ? "原 4 视图参考图" : "原参考图"}`,
                  item.attribution,
                );
              }
            },
          );
        }
        if (routeData.suggestedPrompts?.length) {
          turn.renderSuggestions(routeData.suggestedPrompts, (p) => {
            void sendConversationalMessage(p);
          });
        }
        scrollChatToBottom();
        return;
      }

      if (routeData.action === "edit" && activeLoadedJob) {
        const editRes = await fetch(`/api/v1/jobs/${activeLoadedJob.id}/edit`, {
          method: "POST",
          headers: getApiHeaders(),
          body: JSON.stringify({
            instruction: routeData.refinedPrompt || rawText,
            interactive: hitlModeChk.checked,
            preset: currentPreset,
            referenceConsistencyThreshold: consistencyThreshold,
          }),
        });
        const editData = (await editRes.json()) as { job?: SaasJobDto; error?: string };
        if (!editRes.ok || !editData.job) {
          turn.setReply(`提交增量修改失败: ${editData.error || editRes.statusText}`);
          return;
        }
        watchJobEvents(editData.job.id, editData.job.name, "prompt", turn);
        void refreshJobs();
        return;
      }

      // Generate new 3D asset
      const genPayload: Record<string, unknown> = {
        name: jobNameInput.value.trim() || routeData.suggestedName || rawText.slice(0, 32),
        prompt: routeData.refinedPrompt || rawText,
        preset: currentPreset,
        interactive: hitlModeChk.checked,
        remixMode: remixModeSelect.value === "kitbash" ? "kitbash" : "rebuild",
        referenceConsistencyThreshold: consistencyThreshold,
      };
      if (refAttachment) {
        genPayload.referenceAsset = refAttachment;
      } else if (autoRefChk.checked) {
        genPayload.autoSearchReference = true;
      }

      const genRes = await fetch("/api/v1/jobs/generate", {
        method: "POST",
        headers: getApiHeaders(),
        body: JSON.stringify(genPayload),
      });
      const genData = (await genRes.json()) as { job?: SaasJobDto; error?: string };
      if (!genRes.ok || !genData.job) {
        turn.setReply(`提交生成任务失败: ${genData.error || genRes.statusText}`);
        return;
      }
      composerForceNewMode = false;
      syncComposerContextUi();
      watchJobEvents(genData.job.id, genData.job.name, "prompt", turn);
      void refreshJobs();
    } catch (err) {
      turn.setReply(`网络错误: ${String(err)}`);
    } finally {
      isSendingChat = false;
      submitJobBtn.disabled = false;
      scrollChatToBottom();
    }
  };

  submitJobBtn.addEventListener("click", () => {
    void sendConversationalMessage();
  });

  promptInput.addEventListener("input", autoGrowComposer);
  promptInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      void sendConversationalMessage();
    }
  });

  document.querySelectorAll<HTMLButtonElement>("[data-starter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const starterPrompt = btn.dataset.starter;
      if (starterPrompt) void sendConversationalMessage(starterPrompt);
    });
  });

  submitScultaBtn.addEventListener("click", async () => {
    if (!saasApiAvailable) {
      showNoticeMessage("请先启动 SaaS 服务端（npm run start 或 docker compose up）。");
      return;
    }
    const code = scultaInput.value.trim();
    if (!code) {
      showNoticeMessage("请先输入 Sculta-Pipe 源码或点击“载入示例模板”。");
      return;
    }
    submitScultaBtn.disabled = true;
    scultaStatusBox.classList.remove("hidden");
    scultaStatusText.textContent = "正在提交 Sculta 编译任务...";
    try {
      const res = await fetch("/api/v1/jobs/generate", {
        method: "POST",
        headers: getApiHeaders(),
        body: JSON.stringify({
          name: jobNameInput.value.trim() || "custom-sculta",
          preset: currentPreset,
          scultaSource: code,
        }),
      });
      const data = (await res.json()) as { job?: SaasJobDto; error?: string };
      if (!res.ok || !data.job) {
        scultaStatusText.textContent = `提交失败: ${data.error || res.statusText}`;
        return;
      }
      scultaStatusText.textContent = `已入队 ${data.job.id}，编译完成后将自动加载到 3D 画布`;
      watchJobEvents(data.job.id, data.job.name, "sculta");
    } catch (err) {
      scultaStatusText.textContent = `网络错误: ${String(err)}`;
    } finally {
      submitScultaBtn.disabled = false;
    }
  });

  // ---- DCC Workbench Activity Rail, Outliner, Raycaster Picking, Gizmo & Hotkeys ----
  const RAIL_TITLES: Record<string, string> = {
    create: "Nuwa 3D Agent",
    outliner: "场景大纲 Outliner",
    history: "资产与版本历史",
    settings: "SaaS API 与快捷键",
  };
  let activeRailPanel = "create";

  const activateRailPanel = (panelName: string, forceOpen = false) => {
    if (isZenMode) setZenMode(false);
    const isSame = activeRailPanel === panelName;
    if (!forceOpen && isSame && drawer.classList.contains("open")) {
      setDrawerOpen(false, true);
      document.querySelectorAll<HTMLButtonElement>("[data-rail-panel]").forEach((b) => b.classList.remove("active"));
      return;
    }
    activeRailPanel = panelName;
    setDrawerOpen(true, true);
    leftPanelTitle.textContent = RAIL_TITLES[panelName] || "Nuwa 3D Agent";
    newChatBtn.classList.toggle("hidden", panelName !== "create");
    document.querySelectorAll<HTMLButtonElement>("[data-rail-panel]").forEach((b) => {
      b.classList.toggle("active", b.dataset.railPanel === panelName);
    });
    document.querySelectorAll<HTMLElement>("[data-pane]").forEach((pane) => {
      pane.classList.toggle("hidden", pane.dataset.pane !== panelName);
    });
    if ((panelName === "create" || panelName === "history" || panelName === "settings") && !saasApiAvailable) {
      void detectSaasBackend();
    }
  };

  document.querySelectorAll<HTMLButtonElement>("[data-rail-panel]").forEach((btn) => {
    btn.addEventListener("click", () => {
      activateRailPanel(btn.dataset.railPanel || "create");
    });
  });

  refreshJobsHistoryBtn.addEventListener("click", () => {
    void refreshJobs();
  });

  outlinerFilterInput.addEventListener("input", () => {
    renderOutliner();
  });

  showAllPartsBtn.addEventListener("click", () => {
    for (const part of sceneParts) part.mesh.visible = true;
    renderOutliner();
    syncInspectorSelectionUi();
  });

  const routeSelectedPartToAiEdit = () => {
    const entry = selectedMesh ? sceneParts.find((p) => p.mesh === selectedMesh) : null;
    if (!entry) return;
    attachComposerPart(entry.name);
    activateRailPanel("create", true);
    setSaasTab("prompt");
    composerForceNewMode = false;
    syncComposerContextUi();
    promptInput.focus();
  };

  // ---- HITL Checkpoint 4: Live Inspector Rig Rebind + Server Persistence ----
  selectPartJoint.addEventListener("change", async () => {
    if (!selectedMesh || !autoRig) return;
    const entry = sceneParts.find((p) => p.mesh === selectedMesh);
    if (!entry) return;
    const targetJoint = selectPartJoint.value as JointName;
    const ok = autoRig.rebindPart(selectedMesh, targetJoint);
    if (!ok) return;
    entry.jointName = targetJoint;
    inspectorSelBadge.textContent = targetJoint;
    renderOutliner();
    runAndRenderRigSelfCheck(false);

    if (activeLoadedJob && saasApiAvailable) {
      propRebindStatus.classList.remove("hidden");
      propRebindStatus.textContent = "正在同步 rig.json...";
      try {
        const res = await fetch(`/api/v1/jobs/${activeLoadedJob.id}/rig-rebind`, {
          method: "POST",
          headers: getApiHeaders(),
          body: JSON.stringify({ partName: entry.name, joint: targetJoint }),
        });
        propRebindStatus.textContent = res.ok ? `✓ 已永久绑定至 ${targetJoint}` : "仅本地预览生效";
      } catch {
        propRebindStatus.textContent = "仅本地预览生效";
      }
    } else {
      propRebindStatus.classList.remove("hidden");
      propRebindStatus.textContent = `✓ 已实时重绑至 ${targetJoint}`;
    }
  });

  // ---- HITL Checkpoint 3: Kitbash TransformControls Interactive Alignment ----
  let kitbashAlignJob: SaasJobDto | null = null;
  let kitbashAlignContainer: THREE.Group | null = null;
  let kitbashAddonsGroup: THREE.Group | null = null;
  let transformControls: TransformControls | null = null;

  const setTransformMode = (mode: "translate" | "rotate" | "scale") => {
    if (!transformControls) return;
    transformControls.setMode(mode);
    document.querySelectorAll<HTMLButtonElement>("[data-gizmo-mode]").forEach((b) => {
      b.classList.toggle("active", b.dataset.gizmoMode === mode);
    });
  };

  const exitKitbashAlignMode = () => {
    if (transformControls) {
      transformControls.detach();
      scene.remove(transformControls.getHelper());
      transformControls.dispose();
      transformControls = null;
    }
    if (kitbashAlignContainer) {
      scene.remove(kitbashAlignContainer);
      kitbashAlignContainer = null;
    }
    kitbashAddonsGroup = null;
    kitbashAlignJob = null;
    isKitbashAlignActive = false;
    kitbashAlignBar.classList.add("hidden");
    if (autoRig) autoRig.root.visible = true;
    if (controls) controls.enabled = true;
  };

  const enterKitbashAlignMode = async (job: SaasJobDto) => {
    if (!webglAvailable || !job.artifacts["ref.glb"] || !job.artifacts["addons.glb"]) return;
    exitKitbashAlignMode();
    kitbashAlignJob = job;
    isKitbashAlignActive = true;
    telemetryEl.textContent = "正在进入 Kitbash 配件对齐模式...";

    try {
      const [refGltf, addonsGltf] = await Promise.all([
        loader.loadAsync(withApiKeyQuery(job.artifacts["ref.glb"])),
        loader.loadAsync(withApiKeyQuery(job.artifacts["addons.glb"])),
      ]);

      if (autoRig) autoRig.root.visible = false;
      clearSelectionHighlight();
      selectedMesh = null;
      syncInspectorSelectionUi();

      const container = new THREE.Group();
      container.name = "kitbash_align_container";

      // Normalize ref.glb identically to glbKitbasher (targetMaxDim = 1.0, centered X/Z, floor Y=0)
      refGltf.scene.updateMatrixWorld(true);
      const refBox = new THREE.Box3().setFromObject(refGltf.scene);
      const refSize = new THREE.Vector3();
      const refCenter = new THREE.Vector3();
      refBox.getSize(refSize);
      refBox.getCenter(refCenter);
      const maxDim = Math.max(refSize.x, refSize.y, refSize.z, 0.001);
      const scale = 1.0 / maxDim;
      const baseWrapper = new THREE.Group();
      baseWrapper.scale.set(scale, scale, scale);
      baseWrapper.position.set(-refCenter.x * scale, -refBox.min.y * scale, -refCenter.z * scale);
      baseWrapper.add(refGltf.scene);
      container.add(baseWrapper);

      const addonsWrapper = new THREE.Group();
      addonsWrapper.name = "kitbash_addons_gizmo_target";
      addonsWrapper.add(addonsGltf.scene);
      if (job.addonsTransform) {
        addonsWrapper.position.set(...job.addonsTransform.position);
        addonsWrapper.rotation.set(...job.addonsTransform.rotation);
        addonsWrapper.scale.set(...job.addonsTransform.scale);
      }
      container.add(addonsWrapper);

      scene.add(container);
      kitbashAlignContainer = container;
      kitbashAddonsGroup = addonsWrapper;

      const tc = new TransformControls(camera, canvas);
      tc.addEventListener("dragging-changed", (ev) => {
        if (controls) controls.enabled = !ev.value;
      });
      tc.attach(addonsWrapper);
      scene.add(tc.getHelper());
      transformControls = tc;

      setTransformMode("translate");
      kitbashAlignBar.classList.remove("hidden");
      telemetryEl.textContent = "拖拽三轴手柄对齐配件（W 移动 / E 旋转 / R 缩放），满意后点击「✓ 应用合并 GLB」";
    } catch (err) {
      showNoticeMessage(`无法进入对齐模式: ${String(err)}`);
      exitKitbashAlignMode();
    }
  };

  document.querySelectorAll<HTMLButtonElement>("[data-gizmo-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const m = btn.dataset.gizmoMode as "translate" | "rotate" | "scale";
      if (m) setTransformMode(m);
    });
  });

  alignResetBtn.addEventListener("click", () => {
    if (!kitbashAddonsGroup) return;
    kitbashAddonsGroup.position.set(0, 0, 0);
    kitbashAddonsGroup.rotation.set(0, 0, 0);
    kitbashAddonsGroup.scale.set(1, 1, 1);
  });

  alignExitBtn.addEventListener("click", () => {
    exitKitbashAlignMode();
  });

  alignApplyBtn.addEventListener("click", async () => {
    if (!kitbashAlignJob || !kitbashAddonsGroup) return;
    alignApplyBtn.disabled = true;
    alignApplyBtn.textContent = "合并中...";
    const targetJob = kitbashAlignJob;
    const payload = {
      position: [
        Number(kitbashAddonsGroup.position.x.toFixed(4)),
        Number(kitbashAddonsGroup.position.y.toFixed(4)),
        Number(kitbashAddonsGroup.position.z.toFixed(4)),
      ],
      rotation: [
        Number(kitbashAddonsGroup.rotation.x.toFixed(4)),
        Number(kitbashAddonsGroup.rotation.y.toFixed(4)),
        Number(kitbashAddonsGroup.rotation.z.toFixed(4)),
      ],
      scale: [
        Number(kitbashAddonsGroup.scale.x.toFixed(4)),
        Number(kitbashAddonsGroup.scale.y.toFixed(4)),
        Number(kitbashAddonsGroup.scale.z.toFixed(4)),
      ],
    };

    try {
      const res = await fetch(`/api/v1/jobs/${targetJob.id}/kitbash-align`, {
        method: "POST",
        headers: getApiHeaders(),
        body: JSON.stringify(payload),
      });
      const data = (await res.json()) as { ok?: boolean; modelUrl?: string; job?: SaasJobDto; error?: string };
      if (!res.ok || !data.job) {
        showNoticeMessage(`对齐合并失败: ${data.error || res.statusText}`);
        return;
      }
      exitKitbashAlignMode();
      activeLoadedJob = data.job;
      const url = withApiKeyQuery(data.modelUrl || data.job.artifacts["model.glb"]);
      const rigUrl = data.job.artifacts["rig.json"] ? withApiKeyQuery(data.job.artifacts["rig.json"]) : undefined;
      await loadAsset(url, rigUrl, { animateBuildUp: false });
      showNoticeMessage(`✓ 已按人工对齐坐标重新合并 **${data.job.name}** 的 GLB。`);
      void refreshJobs();
    } catch (err) {
      showNoticeMessage(`网络错误: ${String(err)}`);
    } finally {
      alignApplyBtn.disabled = false;
      alignApplyBtn.textContent = "✓ 应用合并 GLB";
    }
  });

  // ---- Inline Conversational HITL Checkpoints (Plan Confirm & Visual QA Gate) ----
  const submitHitlResume = async (payload: Record<string, unknown>, turn?: AgentTurnView) => {
    if (!activeHitlJob) return;
    const jobId = activeHitlJob.id;
    const jobName = activeHitlJob.name;
    try {
      const res = await fetch(`/api/v1/jobs/${jobId}/resume`, {
        method: "POST",
        headers: getApiHeaders(),
        body: JSON.stringify(payload),
      });
      const data = (await res.json()) as { job?: SaasJobDto; error?: string };
      if (!res.ok || !data.job) {
        showNoticeMessage(`恢复任务失败: ${data.error || res.statusText}`);
        return;
      }
      turn?.clearHitlSlot();
      activeHitlJob = null;
      syncComposerContextUi();
      if (data.job.status === "succeeded") {
        void loadJobIntoViewport(data.job, false);
        void refreshJobs();
      } else if (data.job.status === "queued" || data.job.status === "running") {
        watchJobEvents(jobId, jobName, "prompt", turn);
      } else {
        void refreshJobs();
      }
    } catch (err) {
      showNoticeMessage(`网络错误: ${String(err)}`);
    }
  };

  const renderHitlCheckpointInTurn = (job: SaasJobDto, turn: AgentTurnView) => {
    if (!job.checkpoint) return;
    activeHitlJob = job;
    const slot = turn.getHitlSlot();
    slot.innerHTML = "";
    slot.classList.remove("hidden");

    const head = document.createElement("div");
    head.className = "hitl-header";
    head.innerHTML = `
      <div class="hitl-title-row">
        <span class="hitl-badge">HITL 确认</span>
        <strong>${job.checkpoint.title}</strong>
      </div>
      <button class="btn-icon-xs" type="button" title="取消当前任务">✕</button>
    `;
    head.querySelector("button")?.addEventListener("click", () => {
      void submitHitlResume({ action: "cancel" }, turn);
    });
    slot.appendChild(head);

    if (job.checkpoint.kind === "plan_confirm" && job.checkpoint.plan) {
      const plan = job.checkpoint.plan;
      let selectedArch: ModelArchetype = plan.archetype;
      let selectedCand = plan.candidates.find((c) => c.id === plan.selectedReferenceId) ?? null;

      turn.setReply(job.checkpoint.message || "我已准备好初步建模方案，请确认体态原型与参考资产后开始雕塑：");

      const archLabel = document.createElement("label");
      archLabel.textContent = "1. 体态原型（Archetype）";
      archLabel.style.fontSize = "11px";
      archLabel.style.color = "var(--text-muted)";
      slot.appendChild(archLabel);

      const archRow = document.createElement("div");
      archRow.className = "hitl-archetype-row";
      const arches: Array<[ModelArchetype, string]> = [
        ["biped", "双足 Biped"],
        ["quadruped", "四足 Quadruped"],
        ["avian", "飞禽 Avian"],
        ["aquatic", "水生 Aquatic"],
      ];
      for (const [val, lbl] of arches) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = `seg-btn${val === selectedArch ? " active" : ""}`;
        b.textContent = lbl;
        b.addEventListener("click", () => {
          selectedArch = val;
          archRow.querySelectorAll("button").forEach((btn, idx) => {
            btn.classList.toggle("active", arches[idx][0] === selectedArch);
          });
        });
        archRow.appendChild(b);
      }
      slot.appendChild(archRow);

      const promptBox = document.createElement("textarea");
      promptBox.rows = 2;
      promptBox.value = plan.prompt;
      slot.appendChild(promptBox);

      const remixSel = document.createElement("select");
      remixSel.className = "hitl-select";
      remixSel.innerHTML = `<option value="rebuild">四视图视觉重建（完整绑骨）</option><option value="kitbash">GLB 直引二创</option>`;
      remixSel.value = plan.remixMode || "rebuild";
      const syncHitlRemixOpt = () => {
        const kbOpt = remixSel.querySelector<HTMLOptionElement>('option[value="kitbash"]');
        if (!kbOpt) return;
        const disableKb = Boolean(selectedCand && !selectedCand.supportsKitbash);
        kbOpt.disabled = disableKb;
        if (disableKb && remixSel.value === "kitbash") remixSel.value = "rebuild";
      };
      slot.appendChild(remixSel);

      const candGrid = document.createElement("div");
      candGrid.className = "hitl-candidates";
      const renderCands = () => {
        candGrid.innerHTML = "";
        const noneCard = document.createElement("button");
        noneCard.type = "button";
        noneCard.className = `hitl-cand-card${selectedCand === null ? " selected" : ""}`;
        noneCard.innerHTML = `<div class="hitl-cand-none">✨ 纯 AI 原创</div><div class="hitl-cand-meta">不引用外部</div>`;
        noneCard.addEventListener("click", () => {
          selectedCand = null;
          syncHitlRemixOpt();
          renderCands();
        });
        candGrid.appendChild(noneCard);
        for (const cand of plan.candidates.slice(0, 3)) {
          const c = document.createElement("button");
          c.type = "button";
          c.className = `hitl-cand-card${selectedCand?.id === cand.id ? " selected" : ""}`;
          const tag =
            cand.provider === "image-llm"
              ? "AI 4-View"
              : cand.provider === "custom-url"
                ? "Image Ref"
                : cand.license;
          const candThumb = withApiKeyQuery(cand.thumbnailUrl || cand.imageUrl || "");
          const candFull = withApiKeyQuery(cand.imageUrl || cand.thumbnailUrl || "");
          c.innerHTML = `<img src="${candThumb}" alt="${cand.title}" /><span class="ref-zoom-btn" role="button" tabindex="0" data-role="zoom-cand" title="查看高清原图">🔍 原图</span><div class="hitl-cand-meta">${tag} · ${cand.title}</div>`;
          const zoomCandEl = c.querySelector<HTMLElement>('[data-role="zoom-cand"]');
          const candTitle = `${cand.title} · ${isFourViewAsset(cand) ? "原 4 视图参考图" : "原参考图"}`;
          zoomCandEl?.addEventListener("click", (ev) => {
            ev.stopPropagation();
            openSingleImageLightbox(candFull, candTitle, cand.attribution);
          });
          zoomCandEl?.addEventListener("keydown", (ev) => {
            if (ev.key === "Enter" || ev.key === " ") {
              ev.preventDefault();
              ev.stopPropagation();
              openSingleImageLightbox(candFull, candTitle, cand.attribution);
            }
          });
          c.addEventListener("click", () => {
            selectedCand = cand;
            if (cand.supportsKitbash) remixSel.value = "kitbash";
            syncHitlRemixOpt();
            renderCands();
          });
          candGrid.appendChild(c);
        }
        syncHitlRemixOpt();
      };
      renderCands();
      slot.appendChild(candGrid);

      const genRefStatus = document.createElement("div");
      genRefStatus.className = "jobs-empty hidden";
      genRefStatus.style.marginTop = "6px";
      slot.appendChild(genRefStatus);

      const actions = document.createElement("div");
      actions.className = "hitl-actions";
      const genTurnaroundBtn = document.createElement("button");
      genTurnaroundBtn.type = "button";
      genTurnaroundBtn.className = "btn btn-compact";
      genTurnaroundBtn.dataset.testid = "btn-hitl-gen-turnaround";
      genTurnaroundBtn.textContent = "✨ AI 生成四视图";
      genTurnaroundBtn.addEventListener("click", async () => {
        const q = promptBox.value.trim();
        if (!q) return;
        genTurnaroundBtn.disabled = true;
        genTurnaroundBtn.textContent = "生成四视图中...";
        genRefStatus.classList.add("hidden");
        try {
          const res = await fetch("/api/v1/references/generate", {
            method: "POST",
            headers: getApiHeaders(),
            body: JSON.stringify({ query: q, archetype: selectedArch }),
          });
          const data = (await res.json()) as {
            results?: CcReferenceDto[];
            setupHint?: string;
            error?: string;
          };
          if (data.results?.length) {
            const generatedAsset = data.results[0];
            plan.candidates.unshift(generatedAsset);
            selectedCand = generatedAsset;
            renderCands();
          } else {
            genRefStatus.textContent = data.setupHint || data.error || "未能生成四视图参考图。";
            genRefStatus.classList.remove("hidden");
          }
        } catch (err) {
          genRefStatus.textContent = `生成四视图网络错误: ${String(err)}`;
          genRefStatus.classList.remove("hidden");
        } finally {
          genTurnaroundBtn.disabled = false;
          genTurnaroundBtn.textContent = "✨ AI 生成四视图";
        }
      });
      actions.appendChild(genTurnaroundBtn);

      const confirmBtn = document.createElement("button");
      confirmBtn.type = "button";
      confirmBtn.className = "btn btn-primary";
      confirmBtn.dataset.testid = "btn-hitl-confirm-plan";
      confirmBtn.textContent = "✓ 确认方案，开始 3D 雕塑";
      confirmBtn.addEventListener("click", () => {
        void submitHitlResume(
          {
            action: "confirm_plan",
            archetype: selectedArch,
            promptOverride: promptBox.value.trim(),
            referenceAsset: selectedCand,
            remixMode: remixSel.value === "kitbash" ? "kitbash" : "rebuild",
          },
          turn,
        );
      });
      actions.appendChild(confirmBtn);
      slot.appendChild(actions);
    } else if (job.checkpoint.kind === "visual_qa" && job.checkpoint.visualQa) {
      const vq = job.checkpoint.visualQa;
      const vqRefUrl = vq.referenceThumbUrl || getJobReferenceThumbUrl(job);
      const rcScore = vq.visualCritique?.scores.referenceConsistency;
      const rcNote = typeof rcScore === "number" ? ` · 🎯 原四视图一致 ${rcScore}/100` : "";
      turn.setReply(
        `初版模型已完成（\`WT=ok · ${vq.checkedParts} 部件 · ${vq.jointCount} 关节\`${rcNote}）。请直接在右侧 3D 视口旋转检查或点击对比原四视图，满意请点击直接交付，或在底部输入框发送精修意见！`,
      );
      if (vqRefUrl) {
        turn.addSnapshot(withApiKeyQuery(vqRefUrl), "原 4 视图", () => {
          openReferenceCompareLightbox(job, vq.visualCritique);
        });
      }
      if (vq.previewUrl) {
        turn.addSnapshot(withApiKeyQuery(vq.previewUrl), `v${vq.iteration} 四视图`, () => {
          if (vqRefUrl) {
            openReferenceCompareLightbox(job, vq.visualCritique);
          } else {
            openSingleImageLightbox(withApiKeyQuery(vq.previewUrl), `${job.name} · v${vq.iteration} 3D 四视图`);
          }
        });
      }
      if (vq.modelUrl) {
        void loadAsset(
          withApiKeyQuery(vq.modelUrl),
          vq.rigUrl ? withApiKeyQuery(vq.rigUrl) : undefined,
          { animateBuildUp: false },
        );
      }

      if (vq.visualCritique) {
        const vc = vq.visualCritique;
        const isUnv = vc.verificationStatus === "unverified";
        const refLbl = isJobFourViewReference(job) ? "四视图" : "参考图";
        const banner = document.createElement("div");
        banner.className = "hitl-consistency-banner";
        const scoreBadges: string[] = isUnv
          ? [
              `<span class="consistency-badge warn">⚠ 一致性未校验</span>`,
              `<span class="consistency-badge">独立几何分 ${vc.scores.overall}/100</span>`,
            ]
          : [
              `<span class="consistency-badge ${vc.pass ? "pass" : "fail"}">${vc.pass ? "✓ 通过" : "⚠ 建议精修"} · 总分 ${vc.scores.overall}/100</span>`,
            ];
        if (!isUnv && typeof vc.scores.referenceConsistency === "number") {
          const rc = vc.scores.referenceConsistency;
          scoreBadges.push(
            `<span class="consistency-badge ${rc >= 75 ? "pass" : rc >= 60 ? "warn" : "fail"}">🎯 ${refLbl}一致 ${rc}/100</span>`,
          );
        }
        const mismatches = vc.referenceComparison?.mismatchedFeatures || vc.issues || [];
        const mismatchLine =
          !isUnv && mismatches.length > 0
            ? `<div style="color:#f8d99a">偏差提示：${escapeHtmlInline(mismatches.slice(0, 3).join("；"))}</div>`
            : "";
        banner.innerHTML = `
          <div class="hitl-consistency-row">${scoreBadges.join("")}</div>
          <div>${escapeHtmlInline((isUnv && vc.unverifiedReason ? `⚠ ${vc.unverifiedReason}` : vc.summary) || "")}</div>
          ${mismatchLine}
        `;
        slot.appendChild(banner);
      }

      const fbInput = document.createElement("textarea");
      fbInput.rows = 2;
      fbInput.dataset.testid = "hitl-visual-feedback";
      fbInput.placeholder = "可选：输入局部精修意见（或直接在底部对话框输入并回车）...";
      slot.appendChild(fbInput);

      const actions = document.createElement("div");
      actions.className = "hitl-actions";
      if (vqRefUrl) {
        const compareBtn = document.createElement("button");
        compareBtn.type = "button";
        compareBtn.className = "btn btn-compact";
        compareBtn.dataset.testid = "btn-hitl-compare-ref";
        compareBtn.textContent = isJobFourViewReference(job) ? "⚖️ 对比原四视图" : "⚖️ 对比原参考图";
        compareBtn.addEventListener("click", () => {
          openReferenceCompareLightbox(job, vq.visualCritique);
        });
        actions.appendChild(compareBtn);
      }
      const approveBtn = document.createElement("button");
      approveBtn.type = "button";
      approveBtn.className = "btn btn-primary";
      approveBtn.dataset.testid = "btn-hitl-approve-visual";
      approveBtn.textContent = "✓ 满意，直接交付";
      approveBtn.addEventListener("click", () => {
        void submitHitlResume({ action: "approve_visual" }, turn);
      });

      const refineBtn = document.createElement("button");
      refineBtn.type = "button";
      refineBtn.className = "btn btn-edit-submit";
      refineBtn.dataset.testid = "btn-hitl-refine-visual";
      refineBtn.textContent = "↻ 精修迭代";
      refineBtn.addEventListener("click", () => {
        const fb = fbInput.value.trim();
        if (!fb) {
          fbInput.focus();
          return;
        }
        void submitHitlResume({ action: "refine_visual", feedback: fb }, turn);
      });

      actions.appendChild(approveBtn);
      actions.appendChild(refineBtn);
      slot.appendChild(actions);
    }

    scrollChatToBottom();
  };

  selAiEditBtn.addEventListener("click", routeSelectedPartToAiEdit);
  partAiEditBtn.addEventListener("click", routeSelectedPartToAiEdit);
  selClearBtn.addEventListener("click", () => selectPartMesh(null));

  partFocusBtn.addEventListener("click", () => {
    focusCameraOnObject(selectedMesh || autoRig?.root || null);
  });

  partVisibilityBtn.addEventListener("click", () => {
    if (!selectedMesh) return;
    selectedMesh.visible = !selectedMesh.visible;
    renderOutliner();
    syncInspectorSelectionUi();
  });

  // Topbar Shading & Stage Display Toggles
  const setWireframeMode = (enabled: boolean) => {
    wireframeEnabled = enabled;
    setMeshWireframe(autoRig?.root ?? null, enabled);
    shadeSolidBtn.classList.toggle("active", !enabled);
    shadeWireBtn.classList.toggle("active", enabled);
  };

  shadeSolidBtn.addEventListener("click", () => setWireframeMode(false));
  shadeWireBtn.addEventListener("click", () => setWireframeMode(!wireframeEnabled));

  const setGridVisible = (visible: boolean) => {
    gridVisible = visible;
    studioGrid.visible = visible;
    toggleGridBtn.classList.toggle("active", visible);
  };
  toggleGridBtn.addEventListener("click", () => setGridVisible(!gridVisible));

  const setManualTurntable = (enabled: boolean) => {
    manualTurntableActive = enabled;
    toggleTurntableBtn.classList.toggle("active", enabled);
  };
  toggleTurntableBtn.addEventListener("click", () => setManualTurntable(!manualTurntableActive));

  toggleStageThemeBtn.addEventListener("click", () => {
    darkStageEnabled = !darkStageEnabled;
    toggleStageThemeBtn.classList.toggle("active", darkStageEnabled);
    if (currentPreset !== "blueprint" && currentPreset !== "cyber-metal") {
      viewportStage.style.background = "";
      viewportStage.classList.toggle("dark-stage", darkStageEnabled);
    }
  });

  focusModelBtn.addEventListener("click", () => {
    focusCameraOnObject(selectedMesh || autoRig?.root || null);
  });

  const PAUSE_ICON_SVG =
    '<svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor" aria-hidden="true"><rect x="3.5" y="2.5" width="3" height="11" rx="0.8"/><rect x="9.5" y="2.5" width="3" height="11" rx="0.8"/></svg>';
  const PLAY_ICON_SVG =
    '<svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor" aria-hidden="true"><path d="M4 2.5L13 8L4 13.5Z"/></svg>';

  const setAnimationPaused = (paused: boolean) => {
    animationPaused = paused;
    if (paused) {
      pausedAtElapsedSec = frozenTimeSec !== null ? frozenTimeSec : clock.getElapsedTime();
    }
    playPauseBtn.innerHTML = paused ? PLAY_ICON_SVG : PAUSE_ICON_SVG;
  };
  playPauseBtn.addEventListener("click", () => setAnimationPaused(!animationPaused));

  // Interactive 3D Axis Gizmo Clicks
  document.querySelectorAll<HTMLButtonElement>("[data-gizmo-view]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const view = btn.dataset.gizmoView as CameraViewMode;
      if (view) setCameraView(view);
    });
  });

  // Interactive 3D Part Raycaster Picking on Canvas (Click vs Drag threshold < 5px)
  const raycaster = new THREE.Raycaster();
  const pointerNdc = new THREE.Vector2();
  let pointerDownPos: { x: number; y: number } | null = null;

  canvas.addEventListener("pointerdown", (ev) => {
    if (ev.button === 0) {
      pointerDownPos = { x: ev.clientX, y: ev.clientY };
    }
  });

  canvas.addEventListener("pointerup", (ev) => {
    if (ev.button !== 0 || !pointerDownPos || !autoRig) return;
    const dx = ev.clientX - pointerDownPos.x;
    const dy = ev.clientY - pointerDownPos.y;
    pointerDownPos = null;
    if (Math.hypot(dx, dy) > 5) return; // User dragged camera, not a click

    const rect = canvas.getBoundingClientRect();
    pointerNdc.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
    pointerNdc.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointerNdc, camera);

    const pickables = sceneParts.filter((p) => p.mesh.visible).map((p) => p.mesh);
    const hits = raycaster.intersectObjects(pickables, false);
    if (hits.length > 0 && hits[0].object instanceof THREE.Mesh) {
      selectPartMesh(hits[0].object);
    } else {
      selectPartMesh(null);
    }
  });

  // Standard 3D DCC Keyboard Shortcuts (Blender / Spline style)
  window.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && !refLightboxModal.classList.contains("hidden")) {
      ev.preventDefault();
      closeRefLightbox();
      return;
    }
    if (ev.key === "Escape" && !homeLauncherModal.classList.contains("hidden") && hasLoadedAnyModel) {
      ev.preventDefault();
      closeHomeLauncher();
      return;
    }
    const tag = (ev.target as HTMLElement | null)?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;

    if (kitbashAlignJob) {
      if (ev.key === "w" || ev.key === "W") setTransformMode("translate");
      else if (ev.key === "e" || ev.key === "E") setTransformMode("rotate");
      else if (ev.key === "r" || ev.key === "R") setTransformMode("scale");
      else if (ev.key === "Escape") exitKitbashAlignMode();
      return;
    }

    if (ev.key === "Tab") {
      ev.preventDefault();
      setZenMode(!isZenMode);
      handleViewportResize();
      return;
    }
    if (ev.key === "Escape") {
      if (!shortcutsPopover.classList.contains("hidden")) {
        shortcutsPopover.classList.add("hidden");
        shortcutsHelpBtn.setAttribute("aria-expanded", "false");
        return;
      }
      if (isZenMode) {
        setZenMode(false);
        handleViewportResize();
        return;
      }
      selectPartMesh(null);
      return;
    }

    if (ev.key === "1") setCameraView("front");
    else if (ev.key === "3") setCameraView("side");
    else if (ev.key === "7") setCameraView("top");
    else if (ev.key === "0") setCameraView("iso");
    else if (ev.key === "f" || ev.key === "F") focusCameraOnObject(selectedMesh || autoRig?.root || null);
    else if (ev.key === "g" || ev.key === "G") setGridVisible(!gridVisible);
    else if (ev.key === "z" || ev.key === "Z") setWireframeMode(!wireframeEnabled);
    else if (ev.key === "r" || ev.key === "R") setManualTurntable(!manualTurntableActive);
    else if (ev.code === "Space") {
      ev.preventDefault();
      setAnimationPaused(!animationPaused);
    }
  });

  // Show Home Start Hub immediately on landing `/` (unless standalone :5173 QA or deep-linked)
  if (shouldShowHomeLauncherOnBoot) {
    homeLauncherModal.classList.remove("hidden");
    renderHomeLauncherAssets();
  }

  // Auto-connect SaaS backend cleanly (skip on standalone Vite :5173 unless ?drawer=1 or ?home=1 so qa:browser has zero console errors)
  if (window.location.port !== "5173" || params.get("drawer") === "1" || params.get("home") === "1") {
    void detectSaasBackend();
  } else {
    jobsFetchState = "offline";
    setApiStatusUi("offline", "静态预览", "静态预览模式（独立前端展示）");
  }

  // Responsive initial panel state: collapse Right Inspector below 1440px unless explicitly saved/pinned
  const savedInspectorPref = localStorage.getItem("nuwa_inspector_open");
  const initialInspectorOpen =
    params.get("inspector") === "1" ||
    (savedInspectorPref !== null ? savedInspectorPref === "1" : window.innerWidth >= 1440);
  setInspectorOpen(initialInspectorOpen, false);

  const savedDrawerPref = localStorage.getItem("nuwa_drawer_open");
  const initialDrawerOpen =
    params.get("drawer") === "1" ||
    (savedDrawerPref !== null ? savedDrawerPref === "1" : !isOverlayBreakpoint());
  setDrawerOpen(initialDrawerOpen, false);

  const setViewportControlsEnabled = (enabled: boolean) => {
    const tip = enabled ? "" : "WebGL 3D 视口当前不可用";
    const controlsToToggle: Array<HTMLButtonElement | null> = [
      shadeSolidBtn,
      shadeWireBtn,
      toggleGridBtn,
      toggleTurntableBtn,
      toggleStageThemeBtn,
      focusModelBtn,
      playPauseBtn,
      skeletonBtn,
      rigSelfCheckBtn,
      ...Array.from(document.querySelectorAll<HTMLButtonElement>("[data-action], [data-preset], [data-cam]")),
    ];
    for (const btn of controlsToToggle) {
      if (!btn) continue;
      btn.disabled = !enabled;
      if (!enabled) {
        btn.title = tip;
      }
    }
    axisGizmoEl.classList.toggle("hidden", !enabled);
  };

  const showWebglFallback = (message: string) => {
    webglAvailable = false;
    webglFallbackMsgEl.textContent = message;
    webglFallbackEl.classList.remove("hidden");
    telemetryEl.textContent = "WebGL 不可用 · 安全交互模式";
    telemetryEl.style.color = "#f2cc8f";
    setViewportControlsEnabled(false);
  };

  // Expose deterministic QA handle for Playwright (`ready` flips true once bootWebglViewport settles!)
  window.__NUWA_QA__ = {
    ready: false,
    jointCount: 0,
    boundPartsCount: 0,
    meshCount: 0,
    getState: () => ({
      action: currentAction,
      preset: currentPreset,
      cameraMode: currentCamMode,
      skeletonVisible,
    }),
    setAction,
    setPreset,
    setSkeletonVisible,
    setCameraView,
    loadAsset,
    previewLiveDraftCode: (code: string) => applyLiveDraftCode(code, false),
    clearLiveDraft: clearLiveDraftStage,
    runRigSelfCheck: () => runAndRenderRigSelfCheck(true),
  };

  const gizmoInvQuat = new THREE.Quaternion();
  const gizmoVecX = new THREE.Vector3();
  const gizmoVecY = new THREE.Vector3();
  const gizmoVecZ = new THREE.Vector3();

  const updateAxisGizmo = () => {
    if (!gizmoLineX || !gizmoLineY || !gizmoLineZ || !gizmoDotX || !gizmoDotY || !gizmoDotZ) return;
    gizmoInvQuat.copy(camera.quaternion).invert();
    const radius = 27;

    const place = (
      vec: THREE.Vector3,
      dir: [number, number, number],
      line: SVGLineElement,
      dot: HTMLButtonElement,
    ) => {
      vec.set(dir[0], dir[1], dir[2]).applyQuaternion(gizmoInvQuat);
      const sx = vec.x * radius;
      const sy = -vec.y * radius;
      line.setAttribute("x2", sx.toFixed(1));
      line.setAttribute("y2", sy.toFixed(1));
      dot.style.left = `${42 + sx}px`;
      dot.style.top = `${42 + sy}px`;
      dot.style.opacity = vec.z < -0.25 ? "0.48" : "1";
      dot.style.zIndex = vec.z >= 0 ? "3" : "1";
    };

    place(gizmoVecX, [1, 0, 0], gizmoLineX, gizmoDotX);
    place(gizmoVecY, [0, 1, 0], gizmoLineY, gizmoDotY);
    place(gizmoVecZ, [0, 0, 1], gizmoLineZ, gizmoDotZ);
  };

  const handleViewportResize = () => {
    syncDrawerBackdrop();
    if (!webglAvailable || !renderer) return;
    const { width, height } = getStageSize();
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    renderer.setSize(width, height, false);
    renderer.render(scene, camera);
  };

  const animate = () => {
    if (!webglAvailable || !renderer) {
      animateLoopStarted = false;
      return;
    }
    requestAnimationFrame(animate);
    const nowSec = clock.getElapsedTime();
    const elapsed =
      frozenTimeSec !== null ? frozenTimeSec : animationPaused ? pausedAtElapsedSec : nowSec;
    autoRig?.applyAction(currentAction, elapsed);

    // Update staggered bottom-to-top 3D build-up animation when active
    if (buildUpActive && buildUpEntries.length > 0) {
      const dt = nowSec - buildUpStartSec;
      let allDone = true;
      for (const entry of buildUpEntries) {
        const localT = (dt - entry.delaySec) / entry.durationSec;
        if (localT <= 0) {
          entry.mesh.scale.set(0.001, 0.001, 0.001);
          allDone = false;
        } else if (localT < 1) {
          const factor = Math.max(0.001, easeOutBack(localT));
          entry.mesh.scale.copy(entry.targetScale).multiplyScalar(factor);
          allDone = false;
        } else {
          entry.mesh.scale.copy(entry.targetScale);
        }
      }
      if (allDone) buildUpActive = false;
    }

    // Update live streaming 3D draft sculpting pop-in & holographic wireframe pulse
    liveDraft.tick(nowSec);

    // Gentle turntable orbit while generating or when manual turntable is active
    const dampTurntableToFront = (obj: THREE.Object3D) => {
      if (Math.abs(obj.rotation.y) <= 0.001) return;
      // Wrap to [-PI, PI] so settling back to front always takes the shortest arc
      const wrapped = ((obj.rotation.y + Math.PI) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) - Math.PI;
      obj.rotation.y = Math.abs(wrapped) < 0.004 ? 0 : wrapped * 0.88;
    };
    if ((liveTurntableActive || manualTurntableActive) && currentCamMode !== "theatre") {
      const spin = liveTurntableActive ? 0.006 : 0.008;
      if (autoRig) autoRig.root.rotation.y += spin;
      if (liveDraft.active) liveDraft.root.rotation.y += spin;
    } else {
      if (autoRig) dampTurntableToFront(autoRig.root);
      if (liveDraft.active) dampTurntableToFront(liveDraft.root);
    }

    if (currentCamMode === "theatre" && theatreRig) {
      const t = elapsed % theatreRig.durationSeconds;
      theatreRig.applyToCamera(camera, t);
    } else if (controls) {
      controls.update();
    }

    updateAxisGizmo();
    renderer.render(scene, camera);
  };

  const bootWebglViewport = async () => {
    try {
      const size = getStageSize();
      if (!renderer) {
        renderer = new THREE.WebGLRenderer({
          canvas,
          antialias: true,
          alpha: true,
          preserveDrawingBuffer: true,
        });
        renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
        renderer.shadowMap.enabled = true;
        renderer.shadowMap.type = THREE.PCFSoftShadowMap;
        renderer.toneMapping = THREE.ACESFilmicToneMapping;
        renderer.toneMappingExposure = 1.08;
      }
      renderer.setSize(size.width, size.height, false);

      if (!controls) {
        controls = new OrbitControls(camera, canvas);
        controls.enableDamping = true;
        controls.dampingFactor = 0.08;
        controls.target.set(...CAMERA_VIEWS.front.target);
        controls.minDistance = 0.9;
        controls.maxDistance = 8.0;
        controls.maxPolarAngle = Math.PI * 0.495;
        controls.update();
        controls.addEventListener("start", () => {
          liveTurntableActive = false;
        });
      }

      webglAvailable = true;
      webglFallbackEl.classList.add("hidden");
      telemetryEl.style.color = "";
      setViewportControlsEnabled(true);
      setCameraView(currentCamMode);

      if (!animateLoopStarted) {
        animateLoopStarted = true;
        animate();
      }

      if (!theatreRig) {
        const theatreState = await fetch("/theatre-state.json")
          .then((r) => (r.ok ? (r.json() as Promise<Record<string, unknown>>) : undefined))
          .catch(() => undefined);
        if (theatreState) {
          theatreRig = createTheatreCameraRig(theatreState);
        }
      }

      if (shouldShowHomeLauncherOnBoot || deepLinkJobId) {
        // Keep the 3D stage clean until the user opens an existing asset, creates a new one, or opts into the sample demo!
        telemetryEl.textContent = "等待打开或创建资产";
      } else {
        topbarAssetName.textContent = params.get("model") ? "Custom Asset" : "Nuwa Mascot";
        topbarAssetVer.textContent = "v1";
        topbarAssetVer.classList.remove("hidden");
        await loadAsset(initialModelUrl, initialRigUrl);
      }
    } catch (err) {
      console.error("[NuwaStudio] WebGL init failed:", err);
      showWebglFallback(
        "当前浏览器环境无法初始化 WebGL 3D 视口（常见于硬件加速关闭或软件渲染限制）。您仍可正常使用左侧对话创作、Sculta 代码、资产历史与 API 设置。",
      );
    } finally {
      if (window.__NUWA_QA__) {
        window.__NUWA_QA__.ready = true;
      }
    }
  };

  canvas.addEventListener("webglcontextlost", (ev) => {
    ev.preventDefault();
    showWebglFallback("3D WebGL 渲染上下文已断开，请点击「重试加载 3D 视口」或检查浏览器硬件加速设置。");
  });

  canvas.addEventListener("webglcontextrestored", () => {
    void bootWebglViewport();
  });

  webglRetryBtn.addEventListener("click", () => {
    void bootWebglViewport();
  });

  if (typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver(handleViewportResize);
    ro.observe(viewportStage);
  }
  window.addEventListener("resize", handleViewportResize);

  // Boot 3D viewport asynchronously AFTER every UI control has already been bound!
  void bootWebglViewport();
}

initStudio().catch((err) => {
  console.error("[NuwaStudio] Unexpected startup error:", err);
});
