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
import { applyMaterialPreset, type MaterialPresetId } from "./materials/presets";
import { createTheatreCameraRig, type TheatreCameraRig } from "./camera/theatreRig";
import { LiveScultaDraftRenderer } from "./viewer/liveScultaDraft";
import { runWebglRigSelfCheck, type WebglRigSelfCheckReport } from "./rig/rigSelfCheck";

type CameraViewMode = "front" | "iso" | "side" | "top" | "theatre";

interface CcReferenceDto {
  id: string;
  provider: "sketchfab" | "polyhaven" | "polypizza" | "custom-url";
  title: string;
  author: string;
  license: "CC0" | "CC-BY";
  licenseLabel: string;
  attribution: string;
  sourceUrl: string;
  thumbnailUrl: string;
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
    checkedParts: number;
    jointCount: number;
    warnings: string[];
  };
}

interface AddonsTransformDto {
  position: [number, number, number];
  rotation: [number, number, number];
  scale: [number, number, number];
}

interface SaasJobDto {
  id: string;
  name: string;
  mode: string;
  status: "queued" | "running" | "waiting_for_input" | "succeeded" | "failed";
  videoStatus?: string;
  preset?: string;
  parentJobId?: string;
  rootJobId?: string;
  version?: number;
  editInstruction?: string;
  interactive?: boolean;
  checkpoint?: HitlCheckpointDto | null;
  addonsTransform?: AddonsTransformDto;
  createdAt: string;
  summary?: string;
  error?: string;
  referenceAsset?: CcReferenceDto;
  effectiveRemixMode?: "rebuild" | "kitbash";
  telemetry?: {
    watertight: boolean;
    checkedParts: number;
    jointCount: number;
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
  const canvas = document.getElementById("studio-canvas") as HTMLCanvasElement;
  const viewportStage = document.getElementById("viewport-stage") as HTMLElement;
  const telemetryEl = document.getElementById("telemetry") as HTMLDivElement;

  const getStageSize = () => ({
    width: Math.max(1, viewportStage?.clientWidth || window.innerWidth),
    height: Math.max(1, viewportStage?.clientHeight || window.innerHeight),
  });
  const initSize = getStageSize();

  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    alpha: true,
    preserveDrawingBuffer: true,
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(initSize.width, initSize.height, false);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.08;

  const scene = new THREE.Scene();

  const camera = new THREE.PerspectiveCamera(36, initSize.width / initSize.height, 0.05, 50);
  camera.position.set(...CAMERA_VIEWS.front.pos);

  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.target.set(...CAMERA_VIEWS.front.target);
  controls.minDistance = 0.9;
  controls.maxDistance = 8.0;
  controls.maxPolarAngle = Math.PI * 0.495;
  controls.update();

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
  const initialModelUrl = params.get("model") || "/model-sculta.glb";
  const initialRigUrl = params.get("rig") || "/model-rig.json";

  let currentAction: ActionName = (params.get("action") as ActionName) || "idle";
  let currentPreset: MaterialPresetId = (params.get("preset") as MaterialPresetId) || "plush";
  let currentCamMode: CameraViewMode = (params.get("cam") as CameraViewMode) || "front";
  let skeletonVisible = params.get("skeleton") === "1";
  let frozenTimeSec: number | null = params.has("t") ? Number(params.get("t")) : null;

  const theatreState = await fetch("/theatre-state.json")
    .then((r) => (r.ok ? (r.json() as Promise<Record<string, unknown>>) : undefined))
    .catch(() => undefined);
  const theatreRig: TheatreCameraRig = createTheatreCameraRig(theatreState);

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

  const setPreset = (preset: MaterialPresetId) => {
    currentPreset = preset;
    clearSelectionHighlight();
    if (autoRig) {
      applyMaterialPreset(autoRig.root, preset);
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
      renderer.render(scene, camera);
    }
  };

  const setCameraView = (mode: CameraViewMode) => {
    currentCamMode = mode;
    setActiveButton("[data-cam]", "cam", mode);
    if (mode !== "theatre") {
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
  const topbarAssetName = document.getElementById("topbar-asset-name") as HTMLElement;
  const topbarAssetVer = document.getElementById("topbar-asset-ver") as HTMLElement;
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
  const hitlGateCard = document.getElementById("hitl-gate-card") as HTMLElement;
  const hitlGateTitle = document.getElementById("hitl-gate-title") as HTMLElement;
  const hitlCancelBtn = document.getElementById("btn-hitl-cancel") as HTMLButtonElement;
  const hitlPlanView = document.getElementById("hitl-plan-view") as HTMLElement;
  const hitlPlanPrompt = document.getElementById("hitl-plan-prompt") as HTMLTextAreaElement;
  const hitlPlanRemixMode = document.getElementById("hitl-plan-remix-mode") as HTMLSelectElement;
  const hitlPlanCandidates = document.getElementById("hitl-plan-candidates") as HTMLElement;
  const hitlConfirmPlanBtn = document.getElementById("btn-hitl-confirm-plan") as HTMLButtonElement;
  const hitlVisualView = document.getElementById("hitl-visual-view") as HTMLElement;
  const hitlVisualThumbLink = document.getElementById("hitl-visual-thumb-link") as HTMLAnchorElement;
  const hitlVisualThumb = document.getElementById("hitl-visual-thumb") as HTMLImageElement;
  const hitlVisualStats = document.getElementById("hitl-visual-stats") as HTMLElement;
  const hitlVisualFeedback = document.getElementById("hitl-visual-feedback") as HTMLTextAreaElement;
  const hitlApproveVisualBtn = document.getElementById("btn-hitl-approve-visual") as HTMLButtonElement;
  const hitlRefineVisualBtn = document.getElementById("btn-hitl-refine-visual") as HTMLButtonElement;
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
    options?: { animateBuildUp?: boolean },
  ) => {
    telemetryEl.textContent = "Loading 3D asset...";
    const [rigConfig, gltf] = await Promise.all([
      rigUrl
        ? fetch(rigUrl)
            .then((r) => (r.ok ? (r.json() as Promise<ModelRigConfig>) : null))
            .catch(() => null)
        : Promise.resolve(null),
      loader.loadAsync(modelUrl),
    ]);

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
    scene.add(autoRig.root);
    applyMaterialPreset(autoRig.root, currentPreset);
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

  await loadAsset(initialModelUrl, initialRigUrl);

  // Wire HUD controls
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
    const isHidden = rigQaReportEl.classList.contains("hidden");
    const report = runAndRenderRigSelfCheck(true);
    if (!isHidden && report?.ok) {
      // Re-running keeps it fresh and visible; also briefly turn on Skeleton X-Ray if user wants to inspect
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
    activateRailPanel("create", true);
    const fixText = `请修复动作绑定自检发现的问题（更新 # @joint 与 # @bind，保持外观不变）：${issues}`;
    if (!editFollowupBox.classList.contains("hidden")) {
      editInstructionInput.value = fixText;
      editInstructionInput.focus();
    } else {
      setSaasTab("prompt");
      promptInput.value = fixText;
      promptInput.focus();
    }
  });

  setPreset(currentPreset);
  setAction(currentAction, frozenTimeSec ?? undefined);
  setCameraView(currentCamMode);
  setSkeletonVisible(skeletonVisible);

  // ---- SaaS Web Drawer Wiring ----
  const drawer = document.getElementById("saas-drawer") as HTMLElement;
  const toggleDrawerBtn = document.getElementById("btn-saas-drawer") as HTMLButtonElement;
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
  const refreshJobsBtn = document.getElementById("btn-refresh-jobs") as HTMLButtonElement;
  const statusBox = document.getElementById("job-status-box") as HTMLElement;
  const statusText = document.getElementById("job-status-text") as HTMLElement;
  const artifactLinks = document.getElementById("job-artifact-links") as HTMLElement;
  const editFollowupBox = document.getElementById("edit-followup-box") as HTMLElement;
  const editFollowupLabel = document.getElementById("edit-followup-label") as HTMLElement;
  const loadParentJobBtn = document.getElementById("btn-load-parent-job") as HTMLButtonElement;
  const editInstructionInput = document.getElementById("input-edit-instruction") as HTMLTextAreaElement;
  const submitEditBtn = document.getElementById("btn-submit-edit") as HTMLButtonElement;
  const jobsListEl = document.getElementById("jobs-list") as HTMLUListElement;
  const refQueryInput = document.getElementById("input-ref-query") as HTMLInputElement;
  const refSearchBtn = document.getElementById("btn-ref-search") as HTMLButtonElement;
  const clearRefBtn = document.getElementById("btn-clear-ref") as HTMLButtonElement;
  const autoRefChk = document.getElementById("chk-auto-ref") as HTMLInputElement;
  const remixModeSelect = document.getElementById("select-remix-mode") as HTMLSelectElement;
  const refSelectedPill = document.getElementById("ref-selected-pill") as HTMLElement;
  const refResultsGrid = document.getElementById("ref-results-grid") as HTMLElement;

  // Live Modeling Process Panel elements
  const livePanel = document.getElementById("live-process-panel") as HTMLElement;
  const liveDot = document.getElementById("live-dot") as HTMLElement;
  const liveStageTitle = document.getElementById("live-stage-title") as HTMLElement;
  const liveTimerEl = document.getElementById("live-timer") as HTMLElement;
  const liveViewToggleBtn = document.getElementById("btn-live-view-toggle") as HTMLButtonElement;
  const liveMinimizeBtn = document.getElementById("btn-live-minimize") as HTMLButtonElement;
  const liveCloseBtn = document.getElementById("btn-live-close") as HTMLButtonElement;
  const livePartsRow = document.getElementById("live-parts-row") as HTMLElement;
  const liveCodeEl = document.getElementById("live-code") as HTMLElement;
  const liveLogEl = document.getElementById("live-log") as HTMLUListElement;
  const liveThoughtEl = document.getElementById("live-thought") as HTMLElement;
  const liveSnapshotsEl = document.getElementById("live-snapshots") as HTMLElement;

  let activeTab: "prompt" | "sculta" = "prompt";
  let activeEventSource: EventSource | null = null;
  let activeLoadedJob: SaasJobDto | null = null;
  let saasApiAvailable = false;
  let selectedReference: CcReferenceDto | null = null;
  let liveViewMode: "code" | "log" = "code";
  let liveTimerHandle: number | null = null;
  let liveStartedAtMs = 0;
  let lastLoadedPreviewVersion = 0;
  let loadedRefGlbForJob: string | null = null;
  const addedSnapshotUrls = new Set<string>();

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

  const setLiveStep = (stepKey: "route" | "code" | "compile" | "qa" | "done") => {
    const order = ["route", "code", "compile", "qa", "done"];
    const targetIdx = order.indexOf(stepKey);
    livePanel.querySelectorAll<HTMLElement>(".step-pill").forEach((el) => {
      const idx = order.indexOf(el.dataset.step || "");
      el.classList.toggle("done", idx >= 0 && (idx < targetIdx || stepKey === "done"));
      el.classList.toggle("active", idx === targetIdx && stepKey !== "done");
    });
  };

  const renderLiveParts = (parts?: string[]) => {
    if (!parts || parts.length === 0) return;
    livePartsRow.classList.remove("hidden");
    livePartsRow.innerHTML = "";
    for (const p of parts.slice(0, 16)) {
      const span = document.createElement("span");
      span.className = "part-chip";
      span.textContent = p;
      livePartsRow.appendChild(span);
    }
  };

  const appendLiveLog = (stage: string, message: string) => {
    const li = document.createElement("li");
    li.innerHTML = `<span class="log-stage">[${stage}]</span>${message.replace(/</g, "&lt;")}`;
    liveLogEl.appendChild(li);
    const wrap = liveLogEl.parentElement;
    if (wrap) wrap.scrollTop = wrap.scrollHeight;
  };

  const addLiveSnapshot = (url: string, label: string) => {
    const cleanUrl = withApiKeyQuery(url);
    if (addedSnapshotUrls.has(cleanUrl)) return;
    addedSnapshotUrls.add(cleanUrl);
    liveSnapshotsEl.classList.remove("hidden");
    const card = document.createElement("a");
    card.className = "snap-card";
    card.href = cleanUrl;
    card.target = "_blank";
    card.rel = "noopener noreferrer";
    card.innerHTML = `<img src="${cleanUrl}" alt="${label}" /><span>${label}</span>`;
    liveSnapshotsEl.appendChild(card);
  };

  let hasReceivedLiveCode = false;

  const setLiveViewMode = (mode: "code" | "log") => {
    liveViewMode = mode;
    liveCodeEl.classList.toggle("hidden", liveViewMode !== "code");
    liveLogEl.classList.toggle("hidden", liveViewMode !== "log");
    liveViewToggleBtn.textContent = liveViewMode === "code" ? "切换日志" : "切换代码";
  };

  const syncLivePanelDrawerOffset = () => {
    livePanel.classList.toggle("drawer-open", drawer.classList.contains("open"));
  };

  const resetLivePanel = (jobTitle: string, mode: "prompt" | "sculta" = "prompt") => {
    stopLiveTimer();
    liveStartedAtMs = Date.now();
    lastLoadedPreviewVersion = 0;
    loadedRefGlbForJob = null;
    hasReceivedLiveCode = false;
    addedSnapshotUrls.clear();
    syncLivePanelDrawerOffset();
    livePanel.classList.remove("hidden", "minimized");
    liveDot.className = "live-dot";
    liveStageTitle.textContent = `正在建模：${jobTitle}`;
    liveTimerEl.textContent = "00:00";
    livePartsRow.classList.add("hidden");
    livePartsRow.innerHTML = "";
    liveCodeEl.textContent = "# Agent 正在规划体态骨架与参数化建模脚本...";
    liveLogEl.innerHTML = "";
    liveThoughtEl.classList.add("hidden");
    liveThoughtEl.textContent = "";
    liveSnapshotsEl.classList.add("hidden");
    liveSnapshotsEl.innerHTML = "";
    setLiveViewMode(mode === "sculta" ? "log" : "code");
    setLiveStep("route");
    liveTurntableActive = true;

    liveTimerHandle = window.setInterval(() => {
      liveTimerEl.textContent = formatDuration(Date.now() - liveStartedAtMs);
    }, 500);
  };

  liveViewToggleBtn.addEventListener("click", () => {
    setLiveViewMode(liveViewMode === "code" ? "log" : "code");
  });

  liveMinimizeBtn.addEventListener("click", () => {
    const min = livePanel.classList.toggle("minimized");
    liveMinimizeBtn.textContent = min ? "+" : "–";
  });

  liveCloseBtn.addEventListener("click", () => {
    livePanel.classList.add("hidden");
    liveTurntableActive = false;
  });

  // Pause live auto-turntable as soon as user drags the 3D viewport manually
  controls.addEventListener("start", () => {
    liveTurntableActive = false;
  });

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
    if (!key) return url;
    const sep = url.includes("?") ? "&" : "?";
    return `${url}${sep}apiKey=${encodeURIComponent(key)}`;
  };

  const renderArtifactsForJob = (job: SaasJobDto) => {
    artifactLinks.innerHTML = "";
    const entries: Array<[string, string]> = [
      ["model.glb", "下载 GLB"],
      ["preview.png", "四视图 PNG"],
      ["blueprint.svg", "蓝图 SVG"],
      ["source.sculta", "Sculta 源码"],
      ["video.mp4", "1080p MP4"],
      ["cover-16x9.png", "16:9 封面"],
    ];

    for (const [key, label] of entries) {
      const rawUrl = job.artifacts[key];
      if (!rawUrl) continue;
      const a = document.createElement("a");
      a.href = withApiKeyQuery(rawUrl);
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = label;
      artifactLinks.appendChild(a);
    }

    if (job.status === "succeeded" && job.artifacts["ref.glb"] && job.artifacts["addons.glb"]) {
      const alignBtn = document.createElement("button");
      alignBtn.type = "button";
      alignBtn.dataset.testid = "btn-open-kitbash-align";
      alignBtn.textContent = "📐 配件对齐 (Kitbash)";
      alignBtn.addEventListener("click", () => {
        void enterKitbashAlignMode(job);
      });
      artifactLinks.appendChild(alignBtn);
    }

    if (job.status === "succeeded" && !job.artifacts["video.mp4"]) {
      const renderBtn = document.createElement("button");
      renderBtn.type = "button";
      renderBtn.textContent =
        job.videoStatus === "rendering" || job.videoStatus === "queued"
          ? "视频渲染中..."
          : "渲染 1080p 视频";
      renderBtn.disabled = job.videoStatus === "rendering" || job.videoStatus === "queued";
      renderBtn.addEventListener("click", async () => {
        renderBtn.disabled = true;
        renderBtn.textContent = "视频渲染已入队...";
        await fetch(`/api/v1/jobs/${job.id}/render-video`, {
          method: "POST",
          headers: getApiHeaders(),
        });
        watchJobEvents(job.id);
      });
      artifactLinks.appendChild(renderBtn);
    }

    // Show CC license attribution whenever this job used a public CC reference asset
    const prevAttr = statusBox.querySelector(".attribution-note");
    if (prevAttr) prevAttr.remove();
    if (job.referenceAsset) {
      const note = document.createElement("div");
      note.className = "attribution-note";
      const modeTag = job.effectiveRemixMode === "kitbash" ? "GLB Kitbash" : "Visual Rebuild";
      note.textContent = `CC 参考 (${modeTag}): ${job.referenceAsset.attribution}`;
      statusBox.appendChild(note);
    }
  };

  const syncEditFollowupUi = (job: SaasJobDto | null) => {
    const canEdit = Boolean(job && job.status === "succeeded" && job.artifacts["source.sculta"]);
    editFollowupBox.classList.toggle("hidden", !canEdit);
    if (!canEdit || !job) return;

    const currentVer = job.version ?? 1;
    const nextVer = currentVer + 1;
    editFollowupLabel.textContent = `基于当前模型二次修改 (v${currentVer} → v${nextVer})`;
    submitEditBtn.textContent = `提交增量修改 (生成 v${nextVer})`;

    if (job.parentJobId) {
      loadParentJobBtn.classList.remove("hidden");
      loadParentJobBtn.textContent = `返回上一版 (v${Math.max(1, currentVer - 1)})`;
      loadParentJobBtn.dataset.parentJobId = job.parentJobId;
    } else {
      loadParentJobBtn.classList.add("hidden");
      delete loadParentJobBtn.dataset.parentJobId;
    }
  };

  const loadJobIntoViewport = async (job: SaasJobDto, animateBuildUp = false) => {
    if (job.status === "waiting_for_input" && job.checkpoint) {
      statusBox.classList.remove("hidden");
      statusText.textContent = job.checkpoint.message;
      renderHitlCheckpoint(job);
      watchJobEvents(job.id);
      return;
    }
    if (job.status !== "succeeded" || !job.artifacts["model.glb"]) return;
    exitKitbashAlignMode();
    activeLoadedJob = job;
    const modelUrl = withApiKeyQuery(job.artifacts["model.glb"]);
    const rigUrl = job.artifacts["rig.json"] ? withApiKeyQuery(job.artifacts["rig.json"]) : undefined;
    await loadAsset(modelUrl, rigUrl, { animateBuildUp });
    if (job.preset && ["plush", "clay", "cyber-metal", "blueprint"].includes(job.preset)) {
      setPreset(job.preset as MaterialPresetId);
    }
    statusBox.classList.remove("hidden");
    const verLabel = job.version ? ` v${job.version}` : "";
    topbarAssetName.textContent = job.name;
    topbarAssetVer.textContent = `v${job.version ?? 1}`;
    statusText.textContent = `已加载任务 ${job.name}${verLabel} (${job.id}) — ${job.summary || "WT=ok"}`;
    renderArtifactsForJob(job);
    syncEditFollowupUi(job);
    document.querySelectorAll<HTMLLIElement>(".job-item").forEach((el) => {
      el.classList.toggle("active", el.dataset.jobId === job.id);
    });
  };

  const renderJobsIntoList = (ul: HTMLUListElement, jobList: SaasJobDto[]) => {
    ul.innerHTML = "";
    for (const job of jobList) {
      const li = document.createElement("li");
      li.className = "job-item";
      li.dataset.jobId = job.id;
      if (activeLoadedJob?.id === job.id) li.classList.add("active");
      const verPill =
        (job.version && job.version > 1) || job.parentJobId
          ? `<span class="job-version-pill">v${job.version ?? 2}</span>`
          : "";
      const modeMeta = job.parentJobId ? "↩ edit" : job.mode;
      li.innerHTML = `
        <div>
          <div class="job-item-title">${job.name}${verPill}</div>
          <div class="job-item-meta">${modeMeta} · ${job.telemetry ? `${job.telemetry.jointCount} joints` : job.id.slice(-8)}</div>
        </div>
        <span class="badge-status badge-${job.status}">${job.status}</span>
      `;
      li.addEventListener("click", () => {
        void loadJobIntoViewport(job);
      });
      ul.appendChild(li);
    }
  };

  const refreshJobs = async () => {
    if (!saasApiAvailable) return;
    try {
      const res = await fetch("/api/v1/jobs?limit=25", { headers: getApiHeaders() });
      if (!res.ok) {
        const msg = `<li class="jobs-empty">需要有效 API Key (${res.status})</li>`;
        jobsListEl.innerHTML = msg;
        jobsListFullEl.innerHTML = msg;
        return;
      }
      const data = (await res.json()) as { jobs: SaasJobDto[] };
      if (!data.jobs || data.jobs.length === 0) {
        const empty = '<li class="jobs-empty">暂无任务记录，输入描述开始生成</li>';
        jobsListEl.innerHTML = empty;
        jobsListFullEl.innerHTML = empty;
        return;
      }
      renderJobsIntoList(jobsListEl, data.jobs.slice(0, 6));
      renderJobsIntoList(jobsListFullEl, data.jobs);
    } catch {
      const errHtml = '<li class="jobs-empty">无法连接 SaaS API</li>';
      jobsListEl.innerHTML = errHtml;
      jobsListFullEl.innerHTML = errHtml;
    }
  };

  const watchJobEvents = (jobId: string, jobTitle?: string, jobMode?: "prompt" | "sculta") => {
    activeEventSource?.close();
    if (jobTitle) resetLivePanel(jobTitle, jobMode ?? "prompt");

    const es = new EventSource(withApiKeyQuery(`/api/v1/jobs/${jobId}/events`));
    activeEventSource = es;

    const processMilestone = (ev: JobEventDto, job: SaasJobDto) => {
      appendLiveLog(ev.stage, ev.message);
      liveStageTitle.textContent = ev.message.slice(0, 48);

      if (ev.stage === "agent_init" || ev.stage === "reference_search") {
        setLiveStep("route");
      } else if (ev.stage === "edit_base_ready") {
        setLiveStep("route");
        const parentVer = Number(ev.data?.parentVersion || 1);
        const parentPreviewUrl = typeof ev.data?.parentPreviewUrl === "string" ? ev.data.parentPreviewUrl : "";
        const refGlbUrl = typeof ev.data?.refGlbUrl === "string" ? ev.data.refGlbUrl : "";
        const parts = Array.isArray(ev.data?.parts) ? (ev.data.parts as string[]) : undefined;
        renderLiveParts(parts);
        if (parentPreviewUrl) addLiveSnapshot(parentPreviewUrl, `原版 v${parentVer}`);
        if (refGlbUrl && loadedRefGlbForJob !== job.id) {
          loadedRefGlbForJob = job.id;
          void loadAsset(withApiKeyQuery(refGlbUrl), undefined, { animateBuildUp: false });
        }
      } else if (ev.stage === "reference_ready") {
        setLiveStep("route");
        const thumbUrl = typeof ev.data?.thumbUrl === "string" ? ev.data.thumbUrl : "";
        const refGlbUrl = typeof ev.data?.refGlbUrl === "string" ? ev.data.refGlbUrl : "";
        if (thumbUrl) addLiveSnapshot(thumbUrl, "CC 参考图");
        // In Kitbash mode, immediately place the CC base model on the 3D stage while accessories are sculpted!
        if (refGlbUrl && loadedRefGlbForJob !== job.id) {
          loadedRefGlbForJob = job.id;
          void loadAsset(withApiKeyQuery(refGlbUrl), undefined, { animateBuildUp: true });
        }
      } else if (ev.stage === "agent_tool") {
        const tn = String(ev.data?.toolName || "");
        if (tn === "write" || tn === "edit" || tn === "sculta_spec") setLiveStep("code");
        else if (tn === "sculta_build_and_qa") setLiveStep("compile");
        else if (tn === "read") setLiveStep("qa");
      } else if (ev.stage === "compiling" || ev.stage === "compile_retry") {
        setLiveStep("compile");
      } else if (ev.stage === "preview_ready") {
        setLiveStep("qa");
        const iter = Number(ev.data?.iteration || 1);
        const parts = Array.isArray(ev.data?.parts) ? (ev.data.parts as string[]) : undefined;
        renderLiveParts(parts);
        const previewUrl = typeof ev.data?.previewUrl === "string" ? ev.data.previewUrl : "";
        const modelUrl = typeof ev.data?.modelUrl === "string" ? ev.data.modelUrl : "";
        const rigUrl = typeof ev.data?.rigUrl === "string" ? ev.data.rigUrl : "";
        if (previewUrl) {
          addLiveSnapshot(previewUrl, `v${iter} 四视图`);
        }
        // LIVE 3D HOT-LOAD: immediately materialize the current iteration onto the 3D turntable!
        if (modelUrl && iter > lastLoadedPreviewVersion) {
          lastLoadedPreviewVersion = iter;
          void loadAsset(
            withApiKeyQuery(modelUrl),
            rigUrl ? withApiKeyQuery(rigUrl) : undefined,
            { animateBuildUp: true },
          );
        }
      } else if (ev.stage === "visual_refinement") {
        setLiveStep("code");
      } else if (ev.stage === "kitbash_merge") {
        setLiveStep("done");
      }
    };

    const handleUpdate = (raw: string, isSnapshot: boolean) => {
      try {
        const payload = JSON.parse(raw) as { job: SaasJobDto; event?: JobEventDto };
        const job = payload.job;
        statusBox.classList.remove("hidden");
        statusText.textContent = payload.event?.message || `状态: ${job.status}`;
        renderArtifactsForJob(job);

        if (isSnapshot && Array.isArray(job.events)) {
          for (const pastEv of job.events.slice(-10)) {
            processMilestone(pastEv, job);
          }
        } else if (payload.event) {
          processMilestone(payload.event, job);
        }

        if (job.status === "waiting_for_input" && job.checkpoint) {
          stopLiveTimer();
          liveTurntableActive = false;
          liveDot.className = "live-dot";
          liveStageTitle.textContent = job.checkpoint.title;
          renderHitlCheckpoint(job);
          void refreshJobs();
          return;
        }

        if (job.status === "running" || job.status === "queued") {
          if (activeHitlJob?.id === job.id) {
            hideHitlCheckpoint();
          }
        }

        if (job.status === "succeeded") {
          clearLiveDraftStage();
          hideHitlCheckpoint();
          stopLiveTimer();
          setLiveStep("done");
          liveDot.className = "live-dot done";
          liveStageTitle.textContent = `建模完成 · ${job.name}`;
          liveTurntableActive = false;
          if (!hasReceivedLiveCode) {
            setLiveViewMode("log");
          }
          if (job.artifacts["preview.png"] && addedSnapshotUrls.size === 0) {
            addLiveSnapshot(job.artifacts["preview.png"], "最终四视图");
          }
          // Always load final model (especially important after kitbash_merge!)
          const shouldAnimate = job.effectiveRemixMode === "kitbash" || lastLoadedPreviewVersion === 0;
          void loadJobIntoViewport(job, shouldAnimate);
          void refreshJobs();
          if (job.videoStatus !== "queued" && job.videoStatus !== "rendering") {
            es.close();
          }
        } else if (job.status === "failed") {
          clearLiveDraftStage();
          hideHitlCheckpoint();
          stopLiveTimer();
          liveDot.className = "live-dot error";
          liveStageTitle.textContent = `建模失败：${job.error || "Unknown error"}`;
          liveTurntableActive = false;
          statusText.textContent = `失败: ${job.error || "Unknown error"}`;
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
          hasReceivedLiveCode = true;
          setLiveStep("code");
          liveCodeEl.textContent = chunk.content;
          const wrap = liveCodeEl.parentElement;
          if (wrap) wrap.scrollTop = wrap.scrollHeight;
          renderLiveParts(chunk.parts);
          if (chunk.fullCode && lastLoadedPreviewVersion === 0) {
            applyLiveDraftCode(chunk.fullCode, loadedRefGlbForJob === jobId);
          }
        } else if (chunk.kind === "thought" && chunk.content) {
          liveThoughtEl.classList.remove("hidden");
          liveThoughtEl.textContent = chunk.content.slice(-220);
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
        status: string;
      };
      saasApiAvailable = true;
      const llmTag =
        info.llmConfigured && info.llm?.modelId
          ? `Pi AI (${info.llm.provider}/${info.llm.modelId})`
          : info.llmConfigured
            ? "Pi AI Ready"
            : "Sculta Direct Mode";
      serverBadgeEl.textContent =
        `API Online · ${info.authRequired ? "API Key Auth" : "Open Demo"} · ${llmTag}`;
      if (!info.llmConfigured) {
        setSaasTab("sculta");
      }
      await refreshJobs();
    } catch {
      saasApiAvailable = false;
      serverBadgeEl.textContent = "静态预览模式（启动 SaaS 服务端以启用在线生成）";
      serverBadgeEl.style.color = "#f2cc8f";
    }
  };

  const setSaasTab = (tab: "prompt" | "sculta") => {
    activeTab = tab;
    document.querySelectorAll<HTMLButtonElement>("[data-saas-tab]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.saasTab === tab);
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
    drawer.classList.toggle("open", opening);
    document.querySelectorAll<HTMLButtonElement>("[data-rail-panel]").forEach((b) => {
      b.classList.toggle("active", opening && b.dataset.railPanel === activeRailPanel);
    });
    if (opening && !saasApiAvailable) {
      void detectSaasBackend();
    }
  });

  closeDrawerBtn.addEventListener("click", () => {
    drawer.classList.remove("open");
    document.querySelectorAll<HTMLButtonElement>("[data-rail-panel]").forEach((b) => {
      b.classList.remove("active");
    });
  });

  loadTemplateBtn.addEventListener("click", async () => {
    try {
      const res = await fetch("/api/v1/templates/plush-doll");
      if (!res.ok) return;
      const data = (await res.json()) as { source: string };
      scultaInput.value = data.source;
      setSaasTab("sculta");
    } catch {
      // Ignore in static preview mode
    }
  });

  refreshJobsBtn.addEventListener("click", () => {
    void refreshJobs();
  });

  const updateSelectedReferenceUi = () => {
    if (!selectedReference) {
      refSelectedPill.classList.add("hidden");
      clearRefBtn.classList.add("hidden");
      refSelectedPill.textContent = "";
    } else {
      refSelectedPill.classList.remove("hidden");
      clearRefBtn.classList.remove("hidden");
      const kbTag = selectedReference.supportsKitbash ? "支持 GLB 直引" : "仅视觉参考重建";
      refSelectedPill.textContent = `已选参考: ${selectedReference.title} · ${selectedReference.license} (${selectedReference.provider}, ${kbTag})`;
    }
    refResultsGrid.querySelectorAll<HTMLElement>(".ref-card").forEach((el) => {
      el.classList.toggle("selected", el.dataset.refId === selectedReference?.id);
    });
  };

  clearRefBtn.addEventListener("click", () => {
    selectedReference = null;
    updateSelectedReferenceUi();
  });

  refSearchBtn.addEventListener("click", async () => {
    if (!saasApiAvailable) await detectSaasBackend();
    const q = (refQueryInput.value.trim() || promptInput.value.trim()).slice(0, 80);
    if (!q) {
      statusBox.classList.remove("hidden");
      statusText.textContent = "请先输入检索关键词或 3D 需求描述。";
      return;
    }
    refSearchBtn.disabled = true;
    refSearchBtn.textContent = "检索中...";
    try {
      const res = await fetch(`/api/v1/references/search?q=${encodeURIComponent(q)}&limit=6`, {
        headers: getApiHeaders(),
      });
      const data = (await res.json()) as { results?: CcReferenceDto[]; error?: string };
      if (!res.ok) {
        statusBox.classList.remove("hidden");
        statusText.textContent = `参考检索失败: ${data.error || res.statusText}`;
        return;
      }
      const list = data.results || [];
      refResultsGrid.innerHTML = "";
      refResultsGrid.classList.remove("hidden");
      if (list.length === 0) {
        refResultsGrid.innerHTML = '<div class="jobs-empty" style="grid-column:span 2">未找到符合 CC0/CC-BY 协议的模型，换个英文或动物/物体关键词试试</div>';
        return;
      }
      for (const item of list) {
        const card = document.createElement("div");
        card.className = "ref-card";
        card.dataset.refId = item.id;
        card.title = item.attribution;
        card.innerHTML = `
          <img src="${item.thumbnailUrl}" alt="${item.title}" loading="lazy" />
          <div class="ref-card-meta">
            <div class="ref-card-title">${item.title}</div>
            <div class="ref-card-sub">
              <span class="ref-license-tag">${item.license}${item.supportsKitbash ? " · GLB" : ""}</span>
              <span>${item.provider}</span>
            </div>
          </div>
        `;
        card.addEventListener("click", () => {
          selectedReference = selectedReference?.id === item.id ? null : item;
          updateSelectedReferenceUi();
        });
        refResultsGrid.appendChild(card);
      }
      updateSelectedReferenceUi();
    } catch (err) {
      statusBox.classList.remove("hidden");
      statusText.textContent = `参考检索网络错误: ${String(err)}`;
    } finally {
      refSearchBtn.disabled = false;
      refSearchBtn.textContent = "检索";
    }
  });

  submitJobBtn.addEventListener("click", async () => {
    if (!saasApiAvailable) {
      statusBox.classList.remove("hidden");
      statusText.textContent = "请先运行 SaaS 服务端（npm run start 或 docker compose up）。";
      return;
    }

    const payload: Record<string, unknown> = {
      name: jobNameInput.value.trim() || (activeTab === "prompt" ? promptInput.value.trim().slice(0, 32) : "custom-sculta"),
      preset: currentPreset,
    };

    if (activeTab === "sculta") {
      if (!scultaInput.value.trim()) {
        statusBox.classList.remove("hidden");
        statusText.textContent = "请先输入 Sculta-Pipe 源码或点击“载入示例模板”。";
        return;
      }
      payload.scultaSource = scultaInput.value;
    } else {
      if (!promptInput.value.trim()) {
        statusBox.classList.remove("hidden");
        statusText.textContent = "请输入 3D 建模需求描述。";
        return;
      }
      payload.prompt = promptInput.value.trim();
      payload.interactive = hitlModeChk.checked;
      payload.remixMode = remixModeSelect.value === "kitbash" ? "kitbash" : "rebuild";
      if (selectedReference) {
        payload.referenceAsset = selectedReference;
      } else if (autoRefChk.checked) {
        payload.autoSearchReference = true;
      }
    }

    submitJobBtn.disabled = true;
    statusBox.classList.remove("hidden");
    statusText.textContent = "正在提交任务...";

    try {
      const res = await fetch("/api/v1/jobs/generate", {
        method: "POST",
        headers: getApiHeaders(),
        body: JSON.stringify(payload),
      });
      const data = (await res.json()) as { job?: SaasJobDto; error?: string };
      if (!res.ok || !data.job) {
        statusText.textContent = `提交失败: ${data.error || res.statusText}`;
        return;
      }
      statusText.textContent = `任务已入队: ${data.job.id}`;
      watchJobEvents(data.job.id, data.job.name, data.job.mode === "sculta" ? "sculta" : "prompt");
    } catch (err) {
      statusText.textContent = `网络错误: ${String(err)}`;
    } finally {
      submitJobBtn.disabled = false;
    }
  });

  loadParentJobBtn.addEventListener("click", async () => {
    const parentId = loadParentJobBtn.dataset.parentJobId;
    if (!parentId || !saasApiAvailable) return;
    try {
      const res = await fetch(`/api/v1/jobs/${parentId}`, { headers: getApiHeaders() });
      if (!res.ok) return;
      const data = (await res.json()) as { job?: SaasJobDto };
      if (data.job) {
        await loadJobIntoViewport(data.job, false);
      }
    } catch {
      // Ignore network error
    }
  });

  submitEditBtn.addEventListener("click", async () => {
    if (!saasApiAvailable || !activeLoadedJob) return;
    const instruction = editInstructionInput.value.trim();
    if (!instruction) {
      statusBox.classList.remove("hidden");
      statusText.textContent = "请输入增量修改指令（如：把围巾改成深蓝色、头顶加一顶帽子）。";
      editInstructionInput.focus();
      return;
    }

    submitEditBtn.disabled = true;
    statusBox.classList.remove("hidden");
    statusText.textContent = `正在基于 ${activeLoadedJob.name} 提交二次修改...`;

    try {
      const res = await fetch(`/api/v1/jobs/${activeLoadedJob.id}/edit`, {
        method: "POST",
        headers: getApiHeaders(),
        body: JSON.stringify({
          instruction,
          interactive: hitlModeChk.checked,
          preset: currentPreset,
        }),
      });
      const data = (await res.json()) as { job?: SaasJobDto; error?: string };
      if (!res.ok || !data.job) {
        statusText.textContent = `二次修改提交失败: ${data.error || res.statusText}`;
        return;
      }
      editInstructionInput.value = "";
      statusText.textContent = `二次修改任务已入队: ${data.job.name} (${data.job.id})`;
      watchJobEvents(data.job.id, data.job.name, "prompt");
      void refreshJobs();
    } catch (err) {
      statusText.textContent = `网络错误: ${String(err)}`;
    } finally {
      submitEditBtn.disabled = false;
    }
  });

  // ---- DCC Workbench Activity Rail, Outliner, Raycaster Picking, Gizmo & Hotkeys ----
  const RAIL_TITLES: Record<string, string> = {
    create: "AI 3D 创作台",
    outliner: "场景大纲 Outliner",
    history: "资产与版本历史",
    settings: "SaaS API 与快捷键",
  };
  let activeRailPanel = "create";

  const activateRailPanel = (panelName: string, forceOpen = false) => {
    const isSame = activeRailPanel === panelName;
    if (!forceOpen && isSame && drawer.classList.contains("open")) {
      drawer.classList.remove("open");
      document.querySelectorAll<HTMLButtonElement>("[data-rail-panel]").forEach((b) => b.classList.remove("active"));
      return;
    }
    activeRailPanel = panelName;
    drawer.classList.add("open");
    leftPanelTitle.textContent = RAIL_TITLES[panelName] || "AI 3D 创作台";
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
    const prefix = `针对部件 ${entry.name}：`;
    // If HITL Visual QA gate is currently open, inject directly into the Visual QA feedback box!
    if (!hitlGateCard.classList.contains("hidden") && !hitlVisualView.classList.contains("hidden")) {
      if (!hitlVisualFeedback.value.includes(entry.name)) {
        hitlVisualFeedback.value = `${prefix}${hitlVisualFeedback.value}`.trim();
      }
      hitlVisualFeedback.focus();
      return;
    }
    activateRailPanel("create", true);
    if (!editFollowupBox.classList.contains("hidden")) {
      if (!editInstructionInput.value.includes(entry.name)) {
        editInstructionInput.value = `${prefix}${editInstructionInput.value}`.trim();
      }
      editInstructionInput.focus();
    } else {
      setSaasTab("prompt");
      if (!promptInput.value.includes(entry.name)) {
        promptInput.value = `${prefix}${promptInput.value}`.trim();
      }
      promptInput.focus();
    }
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
    controls.enabled = true;
  };

  const enterKitbashAlignMode = async (job: SaasJobDto) => {
    if (!job.artifacts["ref.glb"] || !job.artifacts["addons.glb"]) return;
    exitKitbashAlignMode();
    kitbashAlignJob = job;
    isKitbashAlignActive = true;
    statusText.textContent = "正在进入 Kitbash 配件对齐模式...";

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
        controls.enabled = !ev.value;
      });
      tc.attach(addonsWrapper);
      scene.add(tc.getHelper());
      transformControls = tc;

      setTransformMode("translate");
      kitbashAlignBar.classList.remove("hidden");
      statusText.textContent = "拖拽三轴手柄对齐配件（W 移动 / E 旋转 / R 缩放），满意后点击「✓ 应用合并 GLB」";
    } catch (err) {
      statusText.textContent = `无法进入对齐模式: ${String(err)}`;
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
        statusText.textContent = `对齐合并失败: ${data.error || res.statusText}`;
        return;
      }
      exitKitbashAlignMode();
      activeLoadedJob = data.job;
      const url = withApiKeyQuery(data.modelUrl || data.job.artifacts["model.glb"]);
      const rigUrl = data.job.artifacts["rig.json"] ? withApiKeyQuery(data.job.artifacts["rig.json"]) : undefined;
      await loadAsset(url, rigUrl, { animateBuildUp: false });
      statusText.textContent = `✓ 已按人工对齐坐标重新合并 ${data.job.name} 的 GLB`;
      void refreshJobs();
    } catch (err) {
      statusText.textContent = `网络错误: ${String(err)}`;
    } finally {
      alignApplyBtn.disabled = false;
      alignApplyBtn.textContent = "✓ 应用合并 GLB";
    }
  });

  // ---- HITL Checkpoints 1 & 2: Plan/Reference Confirmation & v1 Visual QA Gate ----
  let activeHitlJob: SaasJobDto | null = null;
  let hitlSelectedArchetype: ModelArchetype = "biped";
  let hitlSelectedCandidate: CcReferenceDto | null = null;

  const hideHitlCheckpoint = () => {
    activeHitlJob = null;
    hitlGateCard.classList.add("hidden");
    hitlPlanView.classList.add("hidden");
    hitlVisualView.classList.add("hidden");
  };

  const renderHitlCheckpoint = (job: SaasJobDto) => {
    if (!job.checkpoint) return;
    activeHitlJob = job;
    // Temporarily hide live-process-panel while HITL gate occupies the bottom viewport slot (zero overlap!)
    livePanel.classList.add("hidden");
    hitlGateCard.classList.remove("hidden");
    hitlGateTitle.textContent = job.checkpoint.title;

    if (job.checkpoint.kind === "plan_confirm" && job.checkpoint.plan) {
      const plan = job.checkpoint.plan;
      hitlPlanView.classList.remove("hidden");
      hitlVisualView.classList.add("hidden");
      hitlSelectedArchetype = plan.archetype;
      hitlPlanPrompt.value = plan.prompt;
      hitlPlanRemixMode.value = plan.remixMode || "rebuild";

      document.querySelectorAll<HTMLButtonElement>("[data-hitl-arch]").forEach((b) => {
        b.classList.toggle("active", b.dataset.hitlArch === hitlSelectedArchetype);
      });

      hitlSelectedCandidate =
        plan.candidates.find((c) => c.id === plan.selectedReferenceId) ?? null;

      const renderCandGrid = () => {
        hitlPlanCandidates.innerHTML = "";
        const noneCard = document.createElement("button");
        noneCard.type = "button";
        noneCard.className = `hitl-cand-card${hitlSelectedCandidate === null ? " selected" : ""}`;
        noneCard.innerHTML = `<div class="hitl-cand-none">✨ 纯 AI 原创</div><div class="hitl-cand-meta">不使用外部参考</div>`;
        noneCard.addEventListener("click", () => {
          hitlSelectedCandidate = null;
          renderCandGrid();
        });
        hitlPlanCandidates.appendChild(noneCard);

        for (const cand of plan.candidates.slice(0, 5)) {
          const card = document.createElement("button");
          card.type = "button";
          card.className = `hitl-cand-card${hitlSelectedCandidate?.id === cand.id ? " selected" : ""}`;
          card.innerHTML = `
            <img src="${cand.thumbnailUrl}" alt="${cand.title}" />
            <div class="hitl-cand-meta">${cand.license} · ${cand.title}</div>
          `;
          card.addEventListener("click", () => {
            hitlSelectedCandidate = cand;
            if (cand.supportsKitbash) hitlPlanRemixMode.value = "kitbash";
            renderCandGrid();
          });
          hitlPlanCandidates.appendChild(card);
        }
      };
      renderCandGrid();
    } else if (job.checkpoint.kind === "visual_qa" && job.checkpoint.visualQa) {
      const vq = job.checkpoint.visualQa;
      hitlPlanView.classList.add("hidden");
      hitlVisualView.classList.remove("hidden");
      const thumbUrl = withApiKeyQuery(vq.previewUrl);
      hitlVisualThumb.src = thumbUrl;
      hitlVisualThumbLink.href = thumbUrl;
      hitlVisualStats.textContent = `WT=ok · ${vq.checkedParts} 部件 · ${vq.jointCount} 关节`;
      hitlVisualFeedback.value = "";
      // Ensure v1 3D model is interactively loaded on the stage for human inspection!
      if (vq.modelUrl) {
        void loadAsset(
          withApiKeyQuery(vq.modelUrl),
          vq.rigUrl ? withApiKeyQuery(vq.rigUrl) : undefined,
          { animateBuildUp: false },
        );
      }
    }
  };

  document.querySelectorAll<HTMLButtonElement>("[data-hitl-arch]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const a = btn.dataset.hitlArch as ModelArchetype;
      if (!a) return;
      hitlSelectedArchetype = a;
      document.querySelectorAll<HTMLButtonElement>("[data-hitl-arch]").forEach((b) => {
        b.classList.toggle("active", b.dataset.hitlArch === a);
      });
    });
  });

  const submitHitlResume = async (payload: Record<string, unknown>) => {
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
        statusText.textContent = `恢复任务失败: ${data.error || res.statusText}`;
        return;
      }
      hideHitlCheckpoint();
      if (data.job.status === "succeeded") {
        void loadJobIntoViewport(data.job, false);
        void refreshJobs();
      } else if (data.job.status === "queued" || data.job.status === "running") {
        watchJobEvents(jobId, jobName, "prompt");
      } else {
        void refreshJobs();
      }
    } catch (err) {
      statusText.textContent = `网络错误: ${String(err)}`;
    }
  };

  hitlConfirmPlanBtn.addEventListener("click", () => {
    void submitHitlResume({
      action: "confirm_plan",
      archetype: hitlSelectedArchetype,
      promptOverride: hitlPlanPrompt.value.trim(),
      referenceAsset: hitlSelectedCandidate,
      remixMode: hitlPlanRemixMode.value === "kitbash" ? "kitbash" : "rebuild",
    });
  });

  hitlApproveVisualBtn.addEventListener("click", () => {
    void submitHitlResume({ action: "approve_visual" });
  });

  hitlRefineVisualBtn.addEventListener("click", () => {
    const fb = hitlVisualFeedback.value.trim();
    if (!fb) {
      hitlVisualFeedback.focus();
      statusText.textContent = "请输入需要精修的具体意见，或点击「满意，直接交付」。";
      return;
    }
    void submitHitlResume({ action: "refine_visual", feedback: fb });
  });

  hitlCancelBtn.addEventListener("click", () => {
    void submitHitlResume({ action: "cancel" });
  });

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

    if (ev.key === "1") setCameraView("front");
    else if (ev.key === "3") setCameraView("side");
    else if (ev.key === "7") setCameraView("top");
    else if (ev.key === "0") setCameraView("iso");
    else if (ev.key === "f" || ev.key === "F") focusCameraOnObject(selectedMesh || autoRig?.root || null);
    else if (ev.key === "g" || ev.key === "G") setGridVisible(!gridVisible);
    else if (ev.key === "z" || ev.key === "Z") setWireframeMode(!wireframeEnabled);
    else if (ev.key === "r" || ev.key === "R") setManualTurntable(!manualTurntableActive);
    else if (ev.key === "Escape") selectPartMesh(null);
    else if (ev.code === "Space") {
      ev.preventDefault();
      setAnimationPaused(!animationPaused);
    }
  });

  // Auto-connect SaaS backend when served from SaaS server (skip on standalone Vite :5173 unless ?drawer=1 so qa:browser has zero console errors)
  if (window.location.port !== "5173" || params.get("drawer") === "1") {
    void detectSaasBackend();
  }

  // Expose deterministic QA handle for Playwright
  const currentRig = autoRig as AutoRigInstance | null;
  window.__NUWA_QA__ = {
    ready: true,
    jointCount: currentRig?.jointCount ?? 0,
    boundPartsCount: currentRig?.boundPartsCount ?? 0,
    meshCount,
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

  const animate = () => {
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
    if ((liveTurntableActive || manualTurntableActive) && currentCamMode !== "theatre") {
      const spin = liveTurntableActive ? 0.006 : 0.008;
      if (autoRig) autoRig.root.rotation.y += spin;
      if (liveDraft.active) liveDraft.root.rotation.y += spin;
    } else {
      if (autoRig && Math.abs(autoRig.root.rotation.y) > 0.001) {
        autoRig.root.rotation.y *= 0.88;
        if (Math.abs(autoRig.root.rotation.y) < 0.002) autoRig.root.rotation.y = 0;
      }
      if (liveDraft.active && Math.abs(liveDraft.root.rotation.y) > 0.001) {
        liveDraft.root.rotation.y *= 0.88;
        if (Math.abs(liveDraft.root.rotation.y) < 0.002) liveDraft.root.rotation.y = 0;
      }
    }

    if (currentCamMode === "theatre") {
      const t = elapsed % theatreRig.durationSeconds;
      theatreRig.applyToCamera(camera, t);
    } else {
      controls.update();
    }

    updateAxisGizmo();
    renderer.render(scene, camera);
  };

  animate();

  const handleViewportResize = () => {
    const { width, height } = getStageSize();
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    renderer.setSize(width, height, false);
    renderer.render(scene, camera);
  };

  if (typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver(handleViewportResize);
    ro.observe(viewportStage);
  }
  window.addEventListener("resize", handleViewportResize);
}

initStudio().catch((err) => {
  console.error("[NuwaStudio] Failed to initialize:", err);
  const telemetryEl = document.getElementById("telemetry");
  if (telemetryEl) {
    telemetryEl.textContent = `Init error: ${String(err)}`;
    telemetryEl.style.color = "#ff7b7b";
  }
});
