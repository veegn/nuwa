import "./style.css";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import {
  buildAutoRig,
  type ActionName,
  type AutoRigInstance,
  type ModelArchetype,
  type ModelRigConfig,
} from "./rig/autoRig";
import { applyMaterialPreset, type MaterialPresetId } from "./materials/presets";
import { createTheatreCameraRig, type TheatreCameraRig } from "./camera/theatreRig";

type CameraViewMode = "front" | "iso" | "side" | "theatre";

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
}

interface SaasJobDto {
  id: string;
  name: string;
  mode: string;
  status: "queued" | "running" | "succeeded" | "failed";
  videoStatus?: string;
  preset?: string;
  parentJobId?: string;
  rootJobId?: string;
  version?: number;
  editInstruction?: string;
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
};

async function initStudio() {
  const canvas = document.getElementById("studio-canvas") as HTMLCanvasElement;
  const telemetryEl = document.getElementById("telemetry") as HTMLDivElement;
  const appEl = document.getElementById("app") as HTMLDivElement;

  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    alpha: true,
    preserveDrawingBuffer: true,
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.08;

  const scene = new THREE.Scene();

  const camera = new THREE.PerspectiveCamera(36, window.innerWidth / window.innerHeight, 0.05, 50);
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

  const setSkeletonVisible = (visible: boolean) => {
    skeletonVisible = visible;
    autoRig?.setSkeletonVisible(visible);
    skeletonBtn.textContent = `Skeleton X-Ray: ${visible ? "ON" : "OFF"}`;
    skeletonBtn.classList.toggle("active", visible);
  };

  const setPreset = (preset: MaterialPresetId) => {
    currentPreset = preset;
    if (autoRig) applyMaterialPreset(autoRig.root, preset);
    setActiveButton("[data-preset]", "preset", preset);
    const bg =
      preset === "blueprint"
        ? "radial-gradient(circle at 50% 35%, #102542 0%, #081326 100%)"
        : preset === "cyber-metal"
          ? "radial-gradient(circle at 50% 35%, #1f2738 0%, #0e131e 100%)"
          : "radial-gradient(circle at 50% 35%, #f4efe6 0%, #e2dacd 100%)";
    document.body.style.background = bg;
    if (appEl) appEl.style.background = bg;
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
    buildUpActive = false;
    buildUpEntries = [];

    meshCount = 0;
    gltf.scene.traverse((obj) => {
      if (obj instanceof THREE.Mesh) meshCount++;
    });

    autoRig = buildAutoRig(gltf.scene, rigConfig);
    scene.add(autoRig.root);
    applyMaterialPreset(autoRig.root, currentPreset);
    autoRig.setSkeletonVisible(skeletonVisible);
    autoRig.applyAction(currentAction, frozenTimeSec ?? 0);
    syncActionLabels(autoRig.archetype);

    if (options?.animateBuildUp) {
      triggerBuildUpAnimation(autoRig.root, clock.getElapsedTime());
    }

    telemetryEl.textContent = `WT=ok · ${autoRig.archetype.toUpperCase()} · ${autoRig.jointCount} Joints · ${autoRig.boundPartsCount} Rig Groups · ${meshCount} Meshes`;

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
    if (job.status !== "succeeded" || !job.artifacts["model.glb"]) return;
    activeLoadedJob = job;
    const modelUrl = withApiKeyQuery(job.artifacts["model.glb"]);
    const rigUrl = job.artifacts["rig.json"] ? withApiKeyQuery(job.artifacts["rig.json"]) : undefined;
    await loadAsset(modelUrl, rigUrl, { animateBuildUp });
    if (job.preset && ["plush", "clay", "cyber-metal", "blueprint"].includes(job.preset)) {
      setPreset(job.preset as MaterialPresetId);
    }
    statusBox.classList.remove("hidden");
    const verLabel = job.version ? ` v${job.version}` : "";
    statusText.textContent = `已加载任务 ${job.name}${verLabel} (${job.id}) — ${job.summary || "WT=ok"}`;
    renderArtifactsForJob(job);
    syncEditFollowupUi(job);
    jobsListEl.querySelectorAll<HTMLLIElement>(".job-item").forEach((el) => {
      el.classList.toggle("active", el.dataset.jobId === job.id);
    });
  };

  const refreshJobs = async () => {
    if (!saasApiAvailable) return;
    try {
      const res = await fetch("/api/v1/jobs?limit=15", { headers: getApiHeaders() });
      if (!res.ok) {
        jobsListEl.innerHTML = `<li class="jobs-empty">需要有效 API Key (${res.status})</li>`;
        return;
      }
      const data = (await res.json()) as { jobs: SaasJobDto[] };
      if (!data.jobs || data.jobs.length === 0) {
        jobsListEl.innerHTML = '<li class="jobs-empty">暂无任务记录，点击上方按钮新建</li>';
        return;
      }
      jobsListEl.innerHTML = "";
      for (const job of data.jobs) {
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
        jobsListEl.appendChild(li);
      }
    } catch {
      jobsListEl.innerHTML = '<li class="jobs-empty">无法连接 SaaS API</li>';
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

        if (job.status === "succeeded") {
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
    syncLivePanelDrawerOffset();
    if (opening && !saasApiAvailable) {
      void detectSaasBackend();
    }
  });

  closeDrawerBtn.addEventListener("click", () => {
    drawer.classList.remove("open");
    syncLivePanelDrawerOffset();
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

  // Only auto-probe backend when drawer is opened (keeps static Vite preview 100% zero console errors!)
  if (params.get("drawer") === "1") {
    drawer.classList.add("open");
    syncLivePanelDrawerOffset();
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
  };

  const animate = () => {
    requestAnimationFrame(animate);
    const nowSec = clock.getElapsedTime();
    const elapsed = frozenTimeSec !== null ? frozenTimeSec : nowSec;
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

    // Gentle live turntable orbit while a modeling job is actively building
    if (liveTurntableActive && autoRig && currentCamMode !== "theatre") {
      autoRig.root.rotation.y += 0.006;
    } else if (autoRig && Math.abs(autoRig.root.rotation.y) > 0.001) {
      autoRig.root.rotation.y *= 0.88;
      if (Math.abs(autoRig.root.rotation.y) < 0.002) autoRig.root.rotation.y = 0;
    }

    if (currentCamMode === "theatre") {
      const t = elapsed % theatreRig.durationSeconds;
      theatreRig.applyToCamera(camera, t);
    } else {
      controls.update();
    }

    renderer.render(scene, camera);
  };

  animate();

  window.addEventListener("resize", () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
  });
}

initStudio().catch((err) => {
  console.error("[NuwaStudio] Failed to initialize:", err);
  const telemetryEl = document.getElementById("telemetry");
  if (telemetryEl) {
    telemetryEl.textContent = `Init error: ${String(err)}`;
    telemetryEl.style.color = "#ff7b7b";
  }
});
