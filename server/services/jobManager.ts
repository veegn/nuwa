import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import type { SaasConfig } from "../config.js";
import {
  compileScultaInJobDir,
  extractParentGeometryAnchors,
  renderScultaBackView,
  renderScultaBlueprintSvg,
  type RigMetadata,
  type SceneBounds,
  type ScultaCompileResult,
} from "./scultaCompiler.js";
import { runSandboxedPiModelingAgent, type JobTokenUsageSummary } from "./piAgentRunner.js";
import { renderJobVideoAndCovers } from "./videoRenderer.js";
import { prepareReferenceInJobDir, type CcReferenceAsset, type RemixMode } from "./referenceSearch.js";
import { routeArchetypeFromPrompt, type ModelArchetype } from "./archetypeRouter.js";
import { inspectGlbBounds, mergeBaseAndAddonsGlb, type AddonsTransformYUp } from "./glbKitbasher.js";
import { exportGlbFileToStl, exportGlbFileToUsdz } from "./meshExporter.js";
import {
  buildDeterministicStoryboard,
  generateDynamicStoryboard,
  normalizeStoryboardConfig,
  readStoryboardFile,
  writeStoryboardFile,
  type StoryboardConfig,
} from "./storyboardGenerator.js";
import {
  SqliteJobStore,
  type PersistedConversationMessage,
  type PersistedConversationRecord,
  type PersistentQueuedTask,
  type RecoverySummary,
  type TaskKind,
} from "./jobStore.js";
import {
  markStageResumed,
  runStagePipeline,
  type JobStageRecord,
  type PipelineStageDefinition,
} from "./modelingPipeline.js";
import {
  resolveReferenceViewKind,
  runIndependentVisualCritique,
  type VisualCritiqueResult,
} from "./visualCritic.js";

export type JobStatus = "queued" | "running" | "waiting_for_input" | "succeeded" | "failed" | "cancelled";
export type JobMode = "sculta" | "template" | "prompt" | "edit";
export type VideoStatus = "idle" | "queued" | "rendering" | "succeeded" | "failed" | "cancelled";

export interface PartMaterialOverrideRecord {
  preset?: "plush" | "clay" | "cyber-metal" | "blueprint";
  color?: string;
  roughness?: number;
  metalness?: number;
  emissive?: string;
  emissiveIntensity?: number;
  opacity?: number;
}

export interface HitlPlanCheckpointData {
  archetype: ModelArchetype;
  templateLabel: string;
  checklist: string[];
  prompt: string;
  candidates: CcReferenceAsset[];
  selectedReferenceId: string | null;
  remixMode: RemixMode;
}

export interface HitlVisualQaCheckpointData {
  iteration: number;
  previewUrl: string;
  modelUrl: string;
  rigUrl?: string;
  referenceThumbUrl?: string;
  visualCritique?: VisualCritiqueResult;
  checkedParts: number;
  jointCount: number;
  warnings: string[];
}

export interface HitlCheckpoint {
  kind: "plan_confirm" | "visual_qa";
  title: string;
  message: string;
  createdAt: string;
  plan?: HitlPlanCheckpointData;
  visualQa?: HitlVisualQaCheckpointData;
}

export interface ResumeJobInput {
  action: "confirm_plan" | "approve_visual" | "refine_visual" | "cancel";
  archetype?: ModelArchetype;
  promptOverride?: string;
  referenceAsset?: CcReferenceAsset | null;
  remixMode?: RemixMode;
  feedback?: string;
}

export interface JobEventEntry {
  ts: string;
  stage: string;
  message: string;
  data?: Record<string, unknown>;
}

export interface JobStreamChunk {
  ts: string;
  kind: "code" | "thought" | "status";
  content: string;
  parts?: string[];
  fullCode?: string;
}

export interface VersionComparisonReport {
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

function getVerifiedRefConsistency(job?: JobRecord | null): number | undefined {
  const vc = job?.telemetry?.visualCritique;
  if (!vc || vc.verificationStatus === "unverified" || vc.mode !== "vlm") return undefined;
  return typeof vc.scores?.referenceConsistency === "number"
    ? vc.scores.referenceConsistency
    : undefined;
}

function getVerifiedOverall(job?: JobRecord | null): number | undefined {
  const vc = job?.telemetry?.visualCritique;
  if (!vc || vc.verificationStatus === "unverified") return undefined;
  // When a reference asset exists, deterministic fallback overall is uncalibrated and must NOT outrank VLM scores
  if (job?.referenceAsset && vc.mode !== "vlm") return undefined;
  return typeof vc.scores?.overall === "number" ? vc.scores.overall : undefined;
}

function getJobLineageRankScore(job: JobRecord): number {
  const rc = getVerifiedRefConsistency(job);
  const overall = getVerifiedOverall(job);
  const rigScore = job.telemetry?.rigQa?.score ?? 70;
  const rigBonus = job.telemetry?.rigQa?.ok === false ? -6 : 4;
  // Verified VLM evaluations ALWAYS sit in a higher tier (+100) than unverified deterministic fallbacks
  if (typeof rc === "number" && typeof overall === "number") {
    return 100 + rc * 0.52 + overall * 0.38 + rigScore * 0.1 + rigBonus;
  }
  if (typeof overall === "number") {
    return 100 + overall * 0.8 + rigScore * 0.2 + rigBonus;
  }
  return rigScore * 0.6 + rigBonus;
}

/**
 * Pure Cross-Version Best-of-N & Regression Evaluator (exported for unit testing).
 * Compares the current job against its parent and the entire succeeded version lineage
 * to detect quality/consistency regressions and identify the highest-scoring version.
 */
export function evaluateVersionComparison(
  currentJob: JobRecord,
  parentJob: JobRecord | null,
  lineageJobs: JobRecord[],
): VersionComparisonReport | null {
  if (!parentJob && lineageJobs.length <= 1) return null;

  const succeededMap = new Map<string, JobRecord>();
  for (const item of lineageJobs) {
    if (item.status === "succeeded") succeededMap.set(item.id, item);
  }
  if (parentJob && parentJob.status === "succeeded") {
    succeededMap.set(parentJob.id, parentJob);
  }
  if (currentJob.status === "succeeded") {
    succeededMap.set(currentJob.id, currentJob);
  }
  const candidates = Array.from(succeededMap.values());
  if (candidates.length === 0) return null;

  const bestJob = [...candidates].sort((a, b) => {
    const diff = getJobLineageRankScore(b) - getJobLineageRankScore(a);
    if (Math.abs(diff) > 0.01) return diff;
    return (b.version ?? 1) - (a.version ?? 1);
  })[0];

  const baseRefJob = parentJob || (bestJob.id !== currentJob.id ? bestJob : null);
  if (!baseRefJob) return null;

  const parentOverall = getVerifiedOverall(baseRefJob);
  const currentOverall = getVerifiedOverall(currentJob);
  const overallDelta =
    typeof parentOverall === "number" && typeof currentOverall === "number"
      ? currentOverall - parentOverall
      : undefined;

  const parentRc = getVerifiedRefConsistency(baseRefJob);
  const currentRc = getVerifiedRefConsistency(currentJob);
  const rcDelta =
    typeof parentRc === "number" && typeof currentRc === "number"
      ? currentRc - parentRc
      : undefined;

  const parentRig = baseRefJob.telemetry?.rigQa?.score;
  const currentRig = currentJob.telemetry?.rigQa?.score;
  const rigDelta =
    typeof parentRig === "number" && typeof currentRig === "number"
      ? currentRig - parentRig
      : undefined;

  const regressionReasons: string[] = [];
  const baseVer = baseRefJob.version ?? 1;
  if (typeof rcDelta === "number" && rcDelta <= -3) {
    regressionReasons.push(
      `四视图一致性从 v${baseVer} 的 ${parentRc}/100 回退至 ${currentRc}/100 (${rcDelta})`,
    );
  }
  if (typeof overallDelta === "number" && overallDelta <= -4) {
    regressionReasons.push(
      `综合视觉分从 v${baseVer} 的 ${parentOverall}/100 回退至 ${currentOverall}/100 (${overallDelta})`,
    );
  }
  if (
    (typeof rigDelta === "number" && rigDelta <= -8) ||
    (baseRefJob.telemetry?.rigQa?.ok === true && currentJob.telemetry?.rigQa?.ok === false)
  ) {
    regressionReasons.push(
      `绑骨评分从 v${baseVer} 的 ${parentRig ?? "--"}/100 回退至 ${currentRig ?? "--"}/100`,
    );
  }

  // Also flag when an earlier ancestor in the lineage substantially outperforms the latest version
  const bestOverall = getVerifiedOverall(bestJob);
  const bestRc = getVerifiedRefConsistency(bestJob);
  if (bestJob.id !== currentJob.id && bestJob.id !== baseRefJob.id) {
    if (typeof bestRc === "number" && typeof currentRc === "number" && bestRc - currentRc >= 4) {
      regressionReasons.push(
        `低于历史最佳版本 v${bestJob.version ?? 1} 的四视图一致性 (${bestRc}/100 vs ${currentRc}/100)`,
      );
    } else if (
      typeof bestOverall === "number" &&
      typeof currentOverall === "number" &&
      bestOverall - currentOverall >= 5
    ) {
      regressionReasons.push(
        `低于历史最佳版本 v${bestJob.version ?? 1} 的综合视觉分 (${bestOverall}/100 vs ${currentOverall}/100)`,
      );
    }
  }

  const regressed = regressionReasons.length > 0;
  return {
    parentJobId: baseRefJob.id,
    parentVersion: baseVer,
    ...(typeof parentOverall === "number" ? { parentOverall } : {}),
    ...(typeof currentOverall === "number" ? { currentOverall } : {}),
    ...(typeof overallDelta === "number" ? { overallDelta } : {}),
    ...(typeof parentRc === "number" ? { parentReferenceConsistency: parentRc } : {}),
    ...(typeof currentRc === "number" ? { currentReferenceConsistency: currentRc } : {}),
    ...(typeof rcDelta === "number" ? { referenceConsistencyDelta: rcDelta } : {}),
    ...(typeof parentRig === "number" ? { parentRigScore: parentRig } : {}),
    ...(typeof currentRig === "number" ? { currentRigScore: currentRig } : {}),
    ...(typeof rigDelta === "number" ? { rigScoreDelta: rigDelta } : {}),
    regressed,
    regressionReasons,
    bestLineageJobId: bestJob.id,
    bestLineageVersion: bestJob.version ?? 1,
    ...(typeof bestOverall === "number" ? { bestLineageOverall: bestOverall } : {}),
    ...(typeof bestRc === "number" ? { bestLineageReferenceConsistency: bestRc } : {}),
  };
}

export interface JobRecord {
  id: string;
  tenantId: string;
  name: string;
  mode: JobMode;
  status: JobStatus;
  videoStatus: VideoStatus;
  preset: string;
  prompt?: string;
  templateId?: string;
  parentJobId?: string;
  rootJobId?: string;
  version?: number;
  editInstruction?: string;
  interactive?: boolean;
  checkpoint?: HitlCheckpoint | null;
  hitlPlanConfirmed?: boolean;
  hitlArchetypeOverride?: ModelArchetype;
  hitlVisualFeedback?: string;
  hitlVisualApproved?: boolean;
  addonsTransform?: AddonsTransformYUp;
  referenceAsset?: CcReferenceAsset;
  autoSearchReference?: boolean;
  remixMode?: RemixMode;
  effectiveRemixMode?: RemixMode;
  referenceConsistencyThreshold?: number;
  autoConsistencyRetryCount?: number;
  autoTriggeredByConsistency?: boolean;
  autoFollowUpJobId?: string;
  webhookUrl?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  elapsedMs?: number;
  summary?: string;
  error?: string;
  videoError?: string;
  telemetry?: {
    watertight: boolean;
    checkedParts: number;
    jointCount: number;
    rigQa?: {
      ok: boolean;
      score: number;
      unboundCount: number;
      isolatedCount?: number;
    };
    visualCritique?: VisualCritiqueResult;
    bestSnapshotRestored?: { iteration: number; compositeScore: number };
    rigAutoPatched?: string[];
    tokenUsage?: JobTokenUsageSummary;
    sceneBounds?: SceneBounds | null;
    partBoundsSummary?: string[];
    versionComparison?: VersionComparisonReport;
  };
  stages?: JobStageRecord[];
  mediaReport?: Record<string, unknown> | null;
  artifacts: Record<string, string>;
  events: JobEventEntry[];
}

export interface CreateJobInput {
  tenantId: string;
  name?: string;
  mode: JobMode;
  scultaSource?: string;
  templateId?: string;
  prompt?: string;
  interactive?: boolean;
  referenceAsset?: CcReferenceAsset;
  autoSearchReference?: boolean;
  remixMode?: RemixMode;
  referenceConsistencyThreshold?: number;
  preset?: string;
  webhookUrl?: string;
}

export interface CreateEditJobInput {
  tenantId: string;
  parentJobId: string;
  instruction: string;
  interactive?: boolean;
  name?: string;
  preset?: string;
  referenceConsistencyThreshold?: number;
  autoConsistencyRetryCount?: number;
  autoTriggeredByConsistency?: boolean;
  webhookUrl?: string;
}

const SAFE_ARTIFACT_FILES: Record<string, string> = {
  "model.glb": "model/gltf-binary",
  "model.stl": "model/stl",
  "model.usdz": "model/vnd.usdz+zip",
  "addons.glb": "model/gltf-binary",
  "ref.glb": "model/gltf-binary",
  "ref_thumb.jpg": "image/jpeg",
  "ref_thumb.png": "image/png",
  "ref_thumb.webp": "image/webp",
  "parent_preview.png": "image/png",
  "preview.png": "image/png",
  "preview_back.png": "image/png",
  "preview_v1.png": "image/png",
  "preview_v2.png": "image/png",
  "preview_v3.png": "image/png",
  "preview_v4.png": "image/png",
  "preview_v5.png": "image/png",
  "preview_v6.png": "image/png",
  "blueprint.svg": "image/svg+xml; charset=utf-8",
  "rig.json": "application/json; charset=utf-8",
  "materials.json": "application/json; charset=utf-8",
  "storyboard.json": "application/json; charset=utf-8",
  "source.sculta": "text/plain; charset=utf-8",
  "video.mp4": "video/mp4",
  "cover-16x9.png": "image/png",
  "cover-9x16.png": "image/png",
};

export function getArtifactContentType(filename: string): string | null {
  return SAFE_ARTIFACT_FILES[filename] || null;
}

export class SaasJobManager {
  private readonly emitter = new EventEmitter();
  private readonly store: SqliteJobStore<JobRecord>;
  private readonly activeAbortControllers = new Map<string, AbortController>();
  private readonly verifyInFlight = new Set<string>();
  private readonly verifyLastRunAt = new Map<string, number>();
  private activeModelCount = 0;
  private activeVideoCount = 0;
  private recoverySummary: RecoverySummary = {
    requeuedRunningTasks: 0,
    failedExceededAttempts: 0,
    requeuedOrphanJobs: 0,
  };
  private closed = false;

  constructor(
    private readonly config: SaasConfig,
    private readonly internalRenderToken?: string,
  ) {
    fs.mkdirSync(this.config.dataDir, { recursive: true });
    this.emitter.setMaxListeners(200);
    this.store = new SqliteJobStore<JobRecord>(this.config.dataDir);
    this.migrateLegacyDiskJobs();
    this.recoverOnStartup();
  }

  close(): void {
    this.closed = true;
    for (const ctrl of this.activeAbortControllers.values()) {
      try {
        ctrl.abort();
      } catch {
        // Ignore
      }
    }
    this.activeAbortControllers.clear();
    this.store.close();
  }

  getRecoverySummary(): RecoverySummary {
    return { ...this.recoverySummary };
  }

  getStats(): {
    activeJobs: number;
    activeModelJobs: number;
    activeVideoJobs: number;
    queuedJobs: number;
    queuedModelJobs: number;
    queuedVideoJobs: number;
    maxConcurrentJobs: number;
    maxConcurrentVideoJobs: number;
    queueIsolation: boolean;
    durableQueue: boolean;
    recoveredOnBoot: RecoverySummary;
  } {
    return {
      activeJobs: this.activeModelCount + this.activeVideoCount,
      activeModelJobs: this.activeModelCount,
      activeVideoJobs: this.activeVideoCount,
      queuedJobs: this.closed ? 0 : this.store.countQueuedTasks(),
      queuedModelJobs: this.closed ? 0 : this.store.countQueuedTasks("model"),
      queuedVideoJobs: this.closed ? 0 : this.store.countQueuedTasks("video"),
      maxConcurrentJobs: this.config.maxConcurrentJobs,
      maxConcurrentVideoJobs: this.config.maxConcurrentVideoJobs,
      queueIsolation: true,
      durableQueue: true,
      recoveredOnBoot: { ...this.recoverySummary },
    };
  }

  /**
   * Import any pre-existing `<dataDir>/tenants/<tenant>/jobs/<job>/job.json` files not yet in SQLite
   * so upgrading from legacy JSON-only storage preserves full job history cleanly.
   */
  private migrateLegacyDiskJobs(): void {
    const tenantsRoot = path.join(this.config.dataDir, "tenants");
    if (!fs.existsSync(tenantsRoot)) return;
    try {
      for (const tenantEntry of fs.readdirSync(tenantsRoot, { withFileTypes: true })) {
        if (!tenantEntry.isDirectory()) continue;
        const jobsRoot = path.join(tenantsRoot, tenantEntry.name, "jobs");
        if (!fs.existsSync(jobsRoot)) continue;
        for (const jobEntry of fs.readdirSync(jobsRoot, { withFileTypes: true })) {
          if (!jobEntry.isDirectory()) continue;
          const existing = this.store.getJob(tenantEntry.name, jobEntry.name);
          if (existing) continue;
          const file = path.join(jobsRoot, jobEntry.name, "job.json");
          if (!fs.existsSync(file)) continue;
          try {
            const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as JobRecord;
            if (parsed?.id && parsed?.tenantId) {
              this.store.saveJob(parsed);
            }
          } catch {
            // Skip corrupt legacy file
          }
        }
      }
    } catch {
      // Non-fatal
    }
  }

  /**
   * Recover interrupted `running` tasks and orphaned `queued`/`running` jobs after a server restart.
   */
  private recoverOnStartup(): void {
    const { summary, requeuedJobs, abandonedJobs } = this.store.recoverInterruptedTasks(3);
    this.recoverySummary = summary;

    for (const item of requeuedJobs) {
      const job = this.getJob(item.tenantId, item.jobId);
      if (!job) continue;
      if (item.kind === "model") {
        job.status = "queued";
        if (Array.isArray(job.stages)) {
          job.stages = job.stages.map((st) =>
            st.status === "running" ? { ...st, status: "pending", error: undefined } : st,
          );
        }
        this.emitProgress(
          job,
          "recovered",
          `服务重启后已自动恢复排队并准备从断点续跑（第 ${item.attempts + 1} 次尝试）`,
          { kind: item.kind, previousAttempts: item.attempts },
        );
      } else {
        job.videoStatus = "queued";
        this.emitProgress(job, "recovered", "服务重启后已自动恢复视频渲染队列", {
          kind: item.kind,
          previousAttempts: item.attempts,
        });
      }
    }

    for (const item of abandonedJobs) {
      const job = this.getJob(item.tenantId, item.jobId);
      if (!job) continue;
      if (item.kind === "model") {
        job.status = "failed";
        job.error = `Task exceeded maximum restart recovery attempts (${item.attempts}).`;
        this.emitProgress(job, "failed", job.error);
      } else {
        job.videoStatus = "failed";
        job.videoError = `Video task exceeded maximum restart recovery attempts (${item.attempts}).`;
        this.emitProgress(job, "video_failed", job.videoError);
      }
    }

    if (this.store.countQueuedTasks() > 0) {
      setImmediate(() => {
        if (!this.closed) this.pumpQueue();
      });
    }
  }

  private enqueueDurableTask(kind: TaskKind, tenantId: string, jobId: string): void {
    if (this.closed) return;
    this.store.enqueueTask(kind, tenantId, jobId);
    this.pumpQueue();
  }

  getJobDir(tenantId: string, jobId: string): string {
    const safeTenant = tenantId.replace(/[^a-zA-Z0-9_-]/g, "");
    const safeJob = jobId.replace(/[^a-zA-Z0-9_-]/g, "");
    return path.join(this.config.dataDir, "tenants", safeTenant, "jobs", safeJob);
  }

  private getJobFilePath(tenantId: string, jobId: string): string {
    return path.join(this.getJobDir(tenantId, jobId), "job.json");
  }

  private saveJob(job: JobRecord): void {
    const dir = this.getJobDir(job.tenantId, job.id);
    fs.mkdirSync(dir, { recursive: true });
    job.updatedAt = new Date().toISOString();
    if (!this.closed) {
      this.store.saveJob(job);
    }
    fs.writeFileSync(this.getJobFilePath(job.tenantId, job.id), `${JSON.stringify(job, null, 2)}\n`, "utf8");
  }

  getJob(tenantId: string, jobId: string): JobRecord | null {
    if (!this.closed) {
      const fromDb = this.store.getJob(tenantId, jobId);
      if (fromDb) return fromDb;
    }
    const file = this.getJobFilePath(tenantId, jobId);
    if (!fs.existsSync(file)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as JobRecord;
      if (!this.closed && parsed?.id) this.store.saveJob(parsed);
      return parsed;
    } catch {
      return null;
    }
  }

  listJobs(tenantId: string, limit = 30): JobRecord[] {
    const safeTenant = tenantId.replace(/[^a-zA-Z0-9_-]/g, "");
    if (!this.closed) {
      return this.store.listJobs(safeTenant, limit);
    }
    return [];
  }

  resolveArtifactPath(tenantId: string, jobId: string, filename: string): string | null {
    if (!SAFE_ARTIFACT_FILES[filename]) return null;
    const jobDir = this.getJobDir(tenantId, jobId);
    const fullPath = path.resolve(jobDir, filename);
    if (!fullPath.startsWith(path.resolve(jobDir) + path.sep)) return null;

    // On-demand lazy export for 3D Printing Binary STL & Apple AR USDZ from compiled `model.glb`
    if (filename === "model.stl" || filename === "model.usdz") {
      const glbPath = path.join(jobDir, "model.glb");
      if (!fs.existsSync(glbPath)) return null;
      const needsRegen =
        !fs.existsSync(fullPath) ||
        fs.statSync(fullPath).mtimeMs < fs.statSync(glbPath).mtimeMs;
      if (needsRegen) {
        try {
          if (filename === "model.stl") {
            exportGlbFileToStl(glbPath, fullPath, 100);
          } else {
            exportGlbFileToUsdz(glbPath, fullPath);
          }
        } catch (err) {
          console.warn(`[JobManager] Lazy ${filename} export failed for ${jobId}:`, err);
          return null;
        }
      }
    }

    if (!fs.existsSync(fullPath)) return null;
    return fullPath;
  }

  /**
   * Lazily render & cache `blueprint.svg` on download if missing or stale vs `source.sculta`.
   */
  async ensureBlueprintArtifact(tenantId: string, jobId: string): Promise<string | null> {
    const jobDir = this.getJobDir(tenantId, jobId);
    const sourcePath = path.join(jobDir, "source.sculta");
    const svgPath = path.join(jobDir, "blueprint.svg");
    if (!fs.existsSync(sourcePath)) {
      return fs.existsSync(svgPath) ? svgPath : null;
    }
    const needsRegen =
      !fs.existsSync(svgPath) ||
      fs.statSync(svgPath).mtimeMs < fs.statSync(sourcePath).mtimeMs;
    if (!needsRegen) return svgPath;
    const generated = await renderScultaBlueprintSvg({
      jobDir,
      scultaBin: this.config.scultaBin,
      timeoutMs: 25000,
    });
    return generated || (fs.existsSync(svgPath) ? svgPath : null);
  }

  subscribe(tenantId: string, jobId: string, listener: (event: JobEventEntry, job: JobRecord) => void): () => void {
    const channel = `${tenantId}:${jobId}`;
    this.emitter.on(channel, listener);
    return () => {
      this.emitter.off(channel, listener);
    };
  }

  subscribeStream(
    tenantId: string,
    jobId: string,
    listener: (chunk: JobStreamChunk) => void,
  ): () => void {
    const channel = `stream:${tenantId}:${jobId}`;
    this.emitter.on(channel, listener);
    return () => {
      this.emitter.off(channel, listener);
    };
  }

  private emitStream(
    job: JobRecord,
    kind: JobStreamChunk["kind"],
    content: string,
    parts?: string[],
    fullCode?: string,
  ): void {
    const chunk: JobStreamChunk = {
      ts: new Date().toISOString(),
      kind,
      content,
      parts,
      fullCode,
    };
    this.emitter.emit(`stream:${job.tenantId}:${job.id}`, chunk);
  }

  private emitProgress(job: JobRecord, stage: string, message: string, data?: Record<string, unknown>): void {
    const entry: JobEventEntry = {
      ts: new Date().toISOString(),
      stage,
      message,
      data,
    };
    // Keep artifact URLs fresh on live preview/reference/edit milestones so clients can hot-load mid-generation
    if (
      stage === "preview_ready" ||
      stage === "reference_ready" ||
      stage === "edit_base_ready" ||
      stage === "kitbash_merge"
    ) {
      job.artifacts = this.buildArtifactUrls(job.id, this.getJobDir(job.tenantId, job.id));
    }
    job.events.push(entry);
    if (job.events.length > 80) job.events.splice(0, job.events.length - 80);
    this.saveJob(job);
    this.emitter.emit(`${job.tenantId}:${job.id}`, entry, job);
  }

  private buildArtifactUrls(jobId: string, jobDir: string): Record<string, string> {
    const urls: Record<string, string> = {};
    for (const filename of Object.keys(SAFE_ARTIFACT_FILES)) {
      if (fs.existsSync(path.join(jobDir, filename))) {
        urls[filename] = `/api/v1/jobs/${jobId}/artifacts/${filename}`;
      }
    }
    // Advertise lazy-generated 3D print STL, AR USDZ & orthographic SVG blueprint URLs
    if (urls["model.glb"]) {
      urls["model.stl"] = `/api/v1/jobs/${jobId}/artifacts/model.stl`;
      urls["model.usdz"] = `/api/v1/jobs/${jobId}/artifacts/model.usdz`;
    }
    if (urls["source.sculta"] && !urls["blueprint.svg"]) {
      urls["blueprint.svg"] = `/api/v1/jobs/${jobId}/artifacts/blueprint.svg`;
    }
    return urls;
  }

  /**
   * Load built-in `.sculta` templates from `sculta/*.sculta`.
   */
  listTemplates(): Array<{ id: string; name: string; filename: string; bytes: number }> {
    if (!fs.existsSync(this.config.scultaDir)) return [];
    return fs
      .readdirSync(this.config.scultaDir)
      .filter((f) => f.endsWith(".sculta"))
      .map((f) => {
        const id = f.replace(/\.sculta$/, "");
        const full = path.join(this.config.scultaDir, f);
        return {
          id,
          name: id
            .split(/[-_]/)
            .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
            .join(" "),
          filename: f,
          bytes: fs.statSync(full).size,
        };
      });
  }

  readTemplateSource(templateId: string): string | null {
    const safeId = templateId.replace(/[^a-zA-Z0-9_-]/g, "");
    const full = path.join(this.config.scultaDir, `${safeId}.sculta`);
    if (!fs.existsSync(full)) return null;
    return fs.readFileSync(full, "utf8");
  }

  createJob(input: CreateJobInput): JobRecord {
    const id = `job_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
    const now = new Date().toISOString();
    const jobDir = this.getJobDir(input.tenantId, id);
    fs.mkdirSync(jobDir, { recursive: true });

    // Persist source input if provided
    if (input.scultaSource) {
      fs.writeFileSync(path.join(jobDir, "source.sculta"), input.scultaSource, "utf8");
    } else if (input.mode === "template" && input.templateId) {
      const tpl = this.readTemplateSource(input.templateId);
      if (tpl) {
        fs.writeFileSync(path.join(jobDir, "source.sculta"), tpl, "utf8");
      }
    }

    const job: JobRecord = {
      id,
      tenantId: input.tenantId,
      name: (input.name || input.templateId || "custom-3d-asset").slice(0, 80),
      mode: input.mode,
      status: "queued",
      videoStatus: "idle",
      preset: input.preset || "plush",
      prompt: input.prompt,
      templateId: input.templateId,
      rootJobId: id,
      version: 1,
      interactive: Boolean(input.interactive && input.mode === "prompt"),
      checkpoint: null,
      referenceAsset: input.referenceAsset,
      autoSearchReference: input.autoSearchReference,
      remixMode: input.remixMode,
      referenceConsistencyThreshold:
        typeof input.referenceConsistencyThreshold === "number" &&
        Number.isFinite(input.referenceConsistencyThreshold)
          ? Math.max(0, Math.min(95, Math.round(input.referenceConsistencyThreshold)))
          : this.config.referenceConsistencyThreshold ?? 50,
      autoConsistencyRetryCount: 0,
      webhookUrl: input.webhookUrl,
      createdAt: now,
      updatedAt: now,
      artifacts: {},
      events: [],
    };

    this.emitProgress(job, "queued", `Job queued (${job.mode} mode)`);
    this.enqueueDurableTask("model", input.tenantId, id);
    return job;
  }

  /**
   * Fork an already-succeeded job into an immutable new version (`v(N+1)`) for incremental AI editing.
   * Copies parent `source.sculta`, `preview.png` -> `parent_preview.png`, and any Kitbash `ref.glb`
   * inside the same tenant boundary so the parent version stays untouched for rollback/comparison.
   */
  createEditJob(input: CreateEditJobInput): { job?: JobRecord; error?: string; statusCode?: number } {
    const parent = this.getJob(input.tenantId, input.parentJobId);
    if (!parent) {
      return { error: "Parent job not found", statusCode: 404 };
    }
    if (parent.status !== "succeeded") {
      return { error: "Parent job must be in `succeeded` status before editing.", statusCode: 400 };
    }

    const parentDir = this.getJobDir(input.tenantId, parent.id);
    const parentSourcePath = path.join(parentDir, "source.sculta");
    if (!fs.existsSync(parentSourcePath)) {
      return { error: "Parent job has no parametric source.sculta to edit.", statusCode: 400 };
    }

    const instruction = input.instruction.trim();
    if (!instruction) {
      return { error: "Missing edit `instruction`.", statusCode: 400 };
    }

    const id = `job_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
    const now = new Date().toISOString();
    const jobDir = this.getJobDir(input.tenantId, id);
    fs.mkdirSync(jobDir, { recursive: true });

    // 1. Copy parent parametric source as starting point for surgical Pi edits
    fs.copyFileSync(parentSourcePath, path.join(jobDir, "source.sculta"));

    // 2. Copy parent quad preview so Pi can visually inspect before & after
    const parentPreviewPath = path.join(parentDir, "preview.png");
    if (fs.existsSync(parentPreviewPath)) {
      fs.copyFileSync(parentPreviewPath, path.join(jobDir, "parent_preview.png"));
    }

    // 3. Preserve CC Kitbash base GLB & reference thumbnails if parent used Kitbash mode
    const parentRefGlb = path.join(parentDir, "ref.glb");
    const hasKitbashBase = parent.effectiveRemixMode === "kitbash" && fs.existsSync(parentRefGlb);
    if (hasKitbashBase) {
      fs.copyFileSync(parentRefGlb, path.join(jobDir, "ref.glb"));
    }
    for (const thumbName of ["ref_thumb.jpg", "ref_thumb.png", "ref_thumb.webp"]) {
      const srcThumb = path.join(parentDir, thumbName);
      if (fs.existsSync(srcThumb)) {
        fs.copyFileSync(srcThumb, path.join(jobDir, thumbName));
      }
    }

    const parentVersion = parent.version ?? 1;
    const lineage = this.getJobLineage(input.tenantId, parent.id);
    const maxLineageVersion = lineage
      ? lineage.versions.reduce((max, item) => Math.max(max, item.version ?? 1), parentVersion)
      : parentVersion;
    const nextVersion = maxLineageVersion + 1;
    const baseName = parent.name.replace(/\s*\(v\d+\)\s*$/i, "").trim() || "edited-asset";
    const resolvedName = (input.name?.trim() || `${baseName} (v${nextVersion})`).slice(0, 80);

    const job: JobRecord = {
      id,
      tenantId: input.tenantId,
      name: resolvedName,
      mode: "edit",
      status: "queued",
      videoStatus: "idle",
      preset: input.preset || parent.preset || "plush",
      prompt: instruction,
      editInstruction: instruction,
      parentJobId: parent.id,
      rootJobId: parent.rootJobId || parent.id,
      version: nextVersion,
      interactive: Boolean(input.interactive),
      checkpoint: null,
      referenceAsset: parent.referenceAsset,
      remixMode: hasKitbashBase ? "kitbash" : parent.remixMode,
      effectiveRemixMode: hasKitbashBase ? "kitbash" : parent.effectiveRemixMode,
      referenceConsistencyThreshold:
        typeof input.referenceConsistencyThreshold === "number" &&
        Number.isFinite(input.referenceConsistencyThreshold)
          ? Math.max(0, Math.min(95, Math.round(input.referenceConsistencyThreshold)))
          : parent.referenceConsistencyThreshold ?? this.config.referenceConsistencyThreshold ?? 50,
      autoConsistencyRetryCount:
        typeof input.autoConsistencyRetryCount === "number"
          ? input.autoConsistencyRetryCount
          : parent.autoConsistencyRetryCount ?? 0,
      autoTriggeredByConsistency: Boolean(input.autoTriggeredByConsistency),
      webhookUrl: input.webhookUrl,
      createdAt: now,
      updatedAt: now,
      artifacts: this.buildArtifactUrls(id, jobDir),
      events: [],
    };

    this.emitProgress(
      job,
      "queued",
      `二次编辑任务已入队：基于 ${baseName} (v${parentVersion}) 生成 v${nextVersion}`,
      { parentJobId: parent.id, parentVersion, version: nextVersion },
    );
    this.enqueueDurableTask("model", input.tenantId, id);
    return { job };
  }

  enqueueVideoRender(tenantId: string, jobId: string): JobRecord | null {
    const job = this.getJob(tenantId, jobId);
    if (!job || job.status !== "succeeded") return null;
    if (job.videoStatus === "queued" || job.videoStatus === "rendering") return job;

    job.videoStatus = "queued";
    job.videoError = undefined;
    this.emitProgress(job, "video_queued", "1080p Remotion video + cover render queued");
    this.enqueueDurableTask("video", tenantId, jobId);
    return job;
  }

  /**
   * Resume a HITL job paused in `waiting_for_input` (either Plan/Reference confirmation or v1 Visual QA).
   */
  resumeJob(
    tenantId: string,
    jobId: string,
    input: ResumeJobInput,
  ): { job?: JobRecord; error?: string; statusCode?: number } {
    const job = this.getJob(tenantId, jobId);
    if (!job) return { error: "Job not found", statusCode: 404 };
    if (job.status !== "waiting_for_input" || !job.checkpoint) {
      return { error: `Job is not waiting for input (current status: ${job.status}).`, statusCode: 400 };
    }

    if (input.action === "cancel") {
      job.status = "failed";
      job.error = "Cancelled by user during interactive review.";
      job.checkpoint = null;
      this.emitProgress(job, "failed", "用户取消了当前协作任务");
      return { job };
    }

    if (job.checkpoint.kind === "plan_confirm") {
      if (input.action !== "confirm_plan") {
        return { error: "Expected action `confirm_plan` or `cancel` for plan_confirm checkpoint.", statusCode: 400 };
      }
      if (input.archetype) job.hitlArchetypeOverride = input.archetype;
      if (input.promptOverride && input.promptOverride.trim()) {
        job.prompt = input.promptOverride.trim();
      }
      if (input.referenceAsset === null) {
        job.referenceAsset = undefined;
        job.autoSearchReference = false;
      } else if (input.referenceAsset) {
        job.referenceAsset = input.referenceAsset;
        job.autoSearchReference = false;
      }
      if (input.remixMode) {
        job.remixMode = input.remixMode;
      }
      job.hitlPlanConfirmed = true;
      job.checkpoint = null;
      job.status = "queued";
      if (Array.isArray(job.stages)) {
        job.stages = markStageResumed(job.stages, "plan", {
          summary: `Confirmed (${job.hitlArchetypeOverride || "auto"})`,
          resetDownstream: true,
        });
      }
      this.emitProgress(
        job,
        "plan_confirmed",
        `方案已人工确认 (${job.hitlArchetypeOverride || "auto"} · ${job.referenceAsset ? `参考: ${job.referenceAsset.title}` : "纯 AI 原创"})，开始 3D 雕塑...`,
      );
      this.enqueueDurableTask("model", tenantId, jobId);
      return { job };
    }

    if (job.checkpoint.kind === "visual_qa") {
      if (input.action === "approve_visual") {
        job.hitlVisualApproved = true;
        job.checkpoint = null;
        job.status = "succeeded";
        job.completedAt = new Date().toISOString();
        if (Array.isArray(job.stages)) {
          const now = new Date().toISOString();
          job.stages = job.stages.map((st) =>
            st.id === "build" || st.id === "publish"
              ? { ...st, status: "succeeded", completedAt: now, summary: st.summary || "Approved by human QA" }
              : st.status === "pending"
                ? { ...st, status: "skipped", completedAt: now, summary: "Skipped after human v1 approval" }
                : st,
          );
        }
        job.artifacts = this.buildArtifactUrls(job.id, this.getJobDir(tenantId, jobId));
        this.computeAndAttachVersionComparison(job);
        this.emitProgress(job, "succeeded", "人工视觉验收通过，已正式交付最终 3D 模型！");
        void this.notifyWebhook(job, "job.succeeded");
        return { job };
      }

      if (input.action === "refine_visual") {
        const fb = (input.feedback || "").trim();
        if (!fb) {
          return { error: "Provide non-empty `feedback` when choosing `refine_visual`.", statusCode: 400 };
        }
        job.hitlVisualFeedback = fb;
        job.checkpoint = null;
        job.status = "queued";
        if (Array.isArray(job.stages)) {
          // Keep `plan` and `reference` succeeded; reset authoring & downstream stages for surgical refinement!
          job.stages = markStageResumed(job.stages, "reference", {
            resetStageIds: ["author", "build", "critique", "refine", "rig", "publish"],
          });
        }
        this.emitProgress(job, "visual_feedback_received", `已接收人工纠偏意见：「${fb.slice(0, 60)}」，开始定向精修...`);
        this.enqueueDurableTask("model", tenantId, jobId);
        return { job };
      }

      return { error: "Expected `approve_visual`, `refine_visual`, or `cancel` for visual_qa checkpoint.", statusCode: 400 };
    }

    return { error: "Unknown checkpoint state.", statusCode: 400 };
  }

  /**
   * HITL Checkpoint 4: Persist human joint rebinding edits directly into `rig.json` AND `source.sculta`
   * (zero LLM cost, immediate < 20ms update).
   */
  rebindJobParts(
    tenantId: string,
    jobId: string,
    bindings: Record<string, string>,
  ): { job?: JobRecord; rigConfig?: Record<string, unknown>; error?: string; statusCode?: number } {
    const job = this.getJob(tenantId, jobId);
    if (!job) return { error: "Job not found", statusCode: 404 };
    const jobDir = this.getJobDir(tenantId, jobId);
    const rigPath = path.join(jobDir, "rig.json");
    if (!fs.existsSync(rigPath)) {
      return { error: "Job has no rig.json yet.", statusCode: 400 };
    }

    const entries = Object.entries(bindings).filter(
      ([part, joint]) => /^[a-zA-Z0-9_.-]+$/.test(part) && /^[a-z_]+$/.test(joint),
    );
    if (entries.length === 0) {
      return { error: "Provide at least one valid `{ partName: jointName }` mapping.", statusCode: 400 };
    }

    const rigConfig = JSON.parse(fs.readFileSync(rigPath, "utf8")) as Record<string, unknown>;
    const partToJoint =
      rigConfig.partToJoint && typeof rigConfig.partToJoint === "object"
        ? { ...(rigConfig.partToJoint as Record<string, string>) }
        : {};

    for (const [part, joint] of entries) {
      partToJoint[part] = joint;
    }
    rigConfig.partToJoint = partToJoint;
    fs.writeFileSync(rigPath, `${JSON.stringify(rigConfig, null, 2)}\n`, "utf8");

    // Also synchronize `# @bind <part> <joint>` comments in `source.sculta` so future forks inherit the fix!
    const sourcePath = path.join(jobDir, "source.sculta");
    if (fs.existsSync(sourcePath)) {
      let lines = fs.readFileSync(sourcePath, "utf8").split(/\r?\n/);
      for (const [part, joint] of entries) {
        const bindRe = new RegExp(`^#\\s*@bind\\s+${part.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\$&")}\\s+\\S+`);
        const idx = lines.findIndex((l) => bindRe.test(l.trim()));
        if (idx >= 0) {
          lines[idx] = `# @bind ${part} ${joint}`;
        } else {
          // Insert right after last @bind or @joint header comment
          let insertAt = 0;
          for (let i = 0; i < lines.length; i++) {
            if (/^#\s*@(archetype|joint|bind)\b/.test(lines[i].trim())) insertAt = i + 1;
          }
          lines.splice(insertAt, 0, `# @bind ${part} ${joint}`);
        }
      }
      fs.writeFileSync(sourcePath, lines.join("\n"), "utf8");
    }

    this.emitProgress(
      job,
      "rig_rebound",
      `人工更新绑骨映射：${entries.map(([p, j]) => `${p} → ${j}`).join(", ")}`,
      { bindings: Object.fromEntries(entries) },
    );
    return { job, rigConfig };
  }

  /**
   * HITL Checkpoint 3: Re-merge Kitbash `ref.glb` + `addons.glb` using user-adjusted Three.js TransformControls
   * position/rotation/scale (< 50ms pure-Node binary merge, zero LLM cost).
   */
  alignKitbashAddons(
    tenantId: string,
    jobId: string,
    transform: AddonsTransformYUp,
  ): { job?: JobRecord; modelUrl?: string; error?: string; statusCode?: number } {
    const job = this.getJob(tenantId, jobId);
    if (!job) return { error: "Job not found", statusCode: 404 };
    const jobDir = this.getJobDir(tenantId, jobId);
    const baseGlbPath = path.join(jobDir, "ref.glb");
    const addonsGlbPath = path.join(jobDir, "addons.glb");
    const outGlbPath = path.join(jobDir, "model.glb");

    if (!fs.existsSync(baseGlbPath) || !fs.existsSync(addonsGlbPath)) {
      return {
        error: "Kitbash alignment requires both `ref.glb` and `addons.glb` (only available on Kitbash jobs).",
        statusCode: 400,
      };
    }

    const bounds = inspectGlbBounds(baseGlbPath);
    mergeBaseAndAddonsGlb({
      baseGlbPath,
      addonsGlbPath,
      outGlbPath,
      bounds,
      baseNodeName: "body",
      addonsTransform: transform,
    });

    job.addonsTransform = transform;
    job.artifacts = this.buildArtifactUrls(job.id, jobDir);
    const cacheTag = Date.now();
    const modelUrl = `/api/v1/jobs/${job.id}/artifacts/model.glb?t=${cacheTag}`;
    this.emitProgress(job, "kitbash_aligned", "已按人工拖拽坐标重新对齐并合并 Kitbash GLB", {
      addonsTransform: transform,
      modelUrl,
    });
    return { job, modelUrl };
  }

  /**
   * Cancel a queued, waiting, or actively running model/video job immediately.
   */
  cancelJob(
    tenantId: string,
    jobId: string,
    kind?: TaskKind,
  ): { job?: JobRecord; cancelled: boolean; error?: string; statusCode?: number } {
    const job = this.getJob(tenantId, jobId);
    if (!job) return { cancelled: false, error: "Job not found", statusCode: 404 };

    let didCancel = false;
    const targetKinds: TaskKind[] = kind ? [kind] : ["model", "video"];

    for (const k of targetKinds) {
      const removed = this.store.cancelQueuedTask(tenantId, jobId, k);
      if (removed > 0) didCancel = true;

      const key = `${k}:${tenantId}:${jobId}`;
      const ctrl = this.activeAbortControllers.get(key);
      if (ctrl) {
        ctrl.abort();
        didCancel = true;
      }

      if (k === "model" && (job.status === "queued" || job.status === "running" || job.status === "waiting_for_input")) {
        job.status = "cancelled";
        job.checkpoint = null;
        job.error = "Cancelled by user.";
        didCancel = true;
      }
      if (k === "video" && (job.videoStatus === "queued" || job.videoStatus === "rendering")) {
        job.videoStatus = "cancelled";
        job.videoError = "Video render cancelled by user.";
        didCancel = true;
      }
    }

    if (!didCancel) {
      return {
        job,
        cancelled: false,
        error: `Job ${jobId} is not queued, running, or waiting for input (status=${job.status}, videoStatus=${job.videoStatus}).`,
        statusCode: 409,
      };
    }

    this.emitProgress(job, "cancelled", "任务已按用户请求立即取消", { kind: kind || "all" });
    return { job, cancelled: true };
  }

  /**
   * Return the complete immutable version lineage tree (`v1 -> v2 -> v3...`) for a job within the tenant.
   */
  getJobLineage(tenantId: string, jobId: string): { rootJobId: string; versions: JobRecord[] } | null {
    const current = this.getJob(tenantId, jobId);
    if (!current) return null;
    const rootId = current.rootJobId || current.id;
    const allTenantJobs = this.store.listJobsByTenantAll(tenantId, 200);
    const versions = allTenantJobs
      .filter((j) => (j.rootJobId || j.id) === rootId || j.id === rootId)
      .sort((a, b) => {
        const va = a.version ?? 1;
        const vb = b.version ?? 1;
        if (va !== vb) return va - vb;
        return a.createdAt.localeCompare(b.createdAt);
      });
    return { rootJobId: rootId, versions };
  }

  /**
   * Read persisted per-part PBR material overrides (`materials.json`).
   */
  getJobMaterials(tenantId: string, jobId: string): Record<string, PartMaterialOverrideRecord> | null {
    const job = this.getJob(tenantId, jobId);
    if (!job) return null;
    const matPath = path.join(this.getJobDir(tenantId, jobId), "materials.json");
    if (!fs.existsSync(matPath)) return {};
    try {
      return JSON.parse(fs.readFileSync(matPath, "utf8")) as Record<string, PartMaterialOverrideRecord>;
    } catch {
      return {};
    }
  }

  /**
   * Persist per-part material overrides (`materials.json`) cleanly inside the job directory.
   */
  updateJobMaterials(
    tenantId: string,
    jobId: string,
    overrides: Record<string, PartMaterialOverrideRecord | null>,
  ): { job?: JobRecord; materials?: Record<string, PartMaterialOverrideRecord>; error?: string; statusCode?: number } {
    const job = this.getJob(tenantId, jobId);
    if (!job) return { error: "Job not found", statusCode: 404 };
    const jobDir = this.getJobDir(tenantId, jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    const matPath = path.join(jobDir, "materials.json");

    const current = this.getJobMaterials(tenantId, jobId) || {};
    const validPresets = new Set(["plush", "clay", "cyber-metal", "blueprint"]);
    let updatedCount = 0;

    for (const [partName, rawOv] of Object.entries(overrides)) {
      if (!/^[a-zA-Z0-9_.-]{1,64}$/.test(partName)) continue;
      if (rawOv === null) {
        delete current[partName];
        updatedCount++;
        continue;
      }
      const clean: PartMaterialOverrideRecord = { ...(current[partName] || {}) };
      if (rawOv.preset && validPresets.has(rawOv.preset)) clean.preset = rawOv.preset;
      if (typeof rawOv.color === "string" && /^#[0-9a-fA-F]{6}$/.test(rawOv.color.trim())) {
        clean.color = rawOv.color.trim();
      }
      if (typeof rawOv.roughness === "number" && Number.isFinite(rawOv.roughness)) {
        clean.roughness = Math.max(0.02, Math.min(1, rawOv.roughness));
      }
      if (typeof rawOv.metalness === "number" && Number.isFinite(rawOv.metalness)) {
        clean.metalness = Math.max(0, Math.min(1, rawOv.metalness));
      }
      if (typeof rawOv.emissive === "string" && /^#[0-9a-fA-F]{6}$/.test(rawOv.emissive.trim())) {
        clean.emissive = rawOv.emissive.trim();
      }
      if (typeof rawOv.emissiveIntensity === "number" && Number.isFinite(rawOv.emissiveIntensity)) {
        clean.emissiveIntensity = Math.max(0, Math.min(4, rawOv.emissiveIntensity));
      }
      if (typeof rawOv.opacity === "number" && Number.isFinite(rawOv.opacity)) {
        clean.opacity = Math.max(0.1, Math.min(1, rawOv.opacity));
      }
      current[partName] = clean;
      updatedCount++;
    }

    if (updatedCount === 0) {
      return { error: "Provide at least one valid part material override.", statusCode: 400 };
    }

    fs.writeFileSync(matPath, `${JSON.stringify(current, null, 2)}\n`, "utf8");
    job.artifacts = this.buildArtifactUrls(job.id, jobDir);
    this.emitProgress(job, "materials_updated", `已更新 ${updatedCount} 个部件的独立 PBR 材质配置`, {
      materials: current,
    });
    return { job, materials: current };
  }

  /**
   * On-demand 4-View Reference Consistency Verification:
   * Runs the independent VLM critic comparing the job's original 4-view reference (`ref_thumb.*`)
   * against the compiled 3D model 4-view preview (`preview.png`), persists the report into
   * `job.telemetry.visualCritique`, and returns actionable mismatch details.
   */
  /**
   * Compute Cross-Version Best-of-N & regression report against parent + lineage and attach to `job.telemetry`.
   */
  private computeAndAttachVersionComparison(job: JobRecord): VersionComparisonReport | null {
    if (job.status !== "succeeded") return null;
    const parentJob = job.parentJobId ? this.getJob(job.tenantId, job.parentJobId) : null;
    const lineage = this.getJobLineage(job.tenantId, job.id);
    const comparison = evaluateVersionComparison(job, parentJob, lineage?.versions || [job]);
    if (!comparison) return null;
    job.telemetry = {
      ...job.telemetry,
      watertight: job.telemetry?.watertight ?? true,
      checkedParts: job.telemetry?.checkedParts ?? 1,
      jointCount: job.telemetry?.jointCount ?? 0,
      versionComparison: comparison,
    };
    if (comparison.regressed) {
      this.emitProgress(
        job,
        "version_regression_detected",
        `⚠ 跨版本防回退提醒：${comparison.regressionReasons.join("；")}（当前版本链最高分为 v${comparison.bestLineageVersion}，可一键切回）`,
        { versionComparison: comparison },
      );
    }
    return comparison;
  }

  /**
   * Automatically fork a targeted v(N+1) refinement job when verified VLM reference consistency
   * falls below the configured threshold (default 50/100), capped by `maxAutoConsistencyRetries`
   * to prevent unbounded loops.
   * Cross-Version Best-of-N: if the latest version regressed below an earlier version in the lineage,
   * automatically fork the next retry from the highest-scoring ancestor so degradation never compounds!
   */
  private maybeTriggerAutoConsistencyRefine(
    job: JobRecord,
    critique: VisualCritiqueResult | undefined,
    overrideThreshold?: number,
  ): JobRecord | null {
    const threshold =
      typeof overrideThreshold === "number" && Number.isFinite(overrideThreshold)
        ? Math.max(0, Math.min(95, Math.round(overrideThreshold)))
        : job.referenceConsistencyThreshold ?? this.config.referenceConsistencyThreshold ?? 50;
    if (threshold <= 0) return null;
    if (job.status !== "succeeded") return null;
    if (job.autoFollowUpJobId) return null;
    if (!critique || critique.mode !== "vlm" || critique.verificationStatus !== "verified") {
      return null;
    }
    const rc = critique.scores.referenceConsistency;
    if (typeof rc !== "number" || rc >= threshold) return null;

    const currentRetry = job.autoConsistencyRetryCount ?? 0;
    const maxRetries = this.config.maxAutoConsistencyRetries ?? 2;
    if (currentRetry >= maxRetries) {
      this.emitProgress(
        job,
        "auto_consistency_limit",
        `四视图一致性 ${rc}/100 低于门槛 ${threshold}/100，但已达自动精修上限 (${currentRetry}/${maxRetries})，请人工检查或点击「按差异精修」继续迭代。`,
        { referenceConsistency: rc, threshold, attempt: currentRetry, maxAttempts: maxRetries },
      );
      return null;
    }

    // Cross-Version Best-of-N base selection:
    // Preserve any explicit user edit directive (e.g. "去除底部的石座") so auto-refine NEVER silently reverts user intent!
    const manualEditDirective =
      job.mode === "edit" &&
      !job.autoTriggeredByConsistency &&
      job.editInstruction &&
      !/(一致性|参考图|四视图|对齐|重做|重构|consistency|align|rebuild)/i.test(job.editInstruction)
        ? job.editInstruction.trim()
        : undefined;

    // If current job regressed vs a better lineage version, fork from that best version
    // (for manual targeted edits, still carry the user's edit directive at highest priority!).
    let baseJobForFork = job;
    let rolledBackFromRegressed = false;
    const vcReport = job.telemetry?.versionComparison;
    if (vcReport?.regressed && vcReport.bestLineageJobId && vcReport.bestLineageJobId !== job.id) {
      const candidateBest = this.getJob(job.tenantId, vcReport.bestLineageJobId);
      const bestDir = candidateBest ? this.getJobDir(job.tenantId, candidateBest.id) : "";
      if (
        candidateBest &&
        candidateBest.status === "succeeded" &&
        fs.existsSync(path.join(bestDir, "source.sculta"))
      ) {
        baseJobForFork = candidateBest;
        rolledBackFromRegressed = true;
      }
    }

    const baseDir = this.getJobDir(job.tenantId, baseJobForFork.id);
    if (!fs.existsSync(path.join(baseDir, "source.sculta"))) return null;

    const baseCritique = rolledBackFromRegressed
      ? baseJobForFork.telemetry?.visualCritique || critique
      : critique;
    const diffs = Array.from(
      new Set([
        ...(baseCritique.referenceComparison?.mismatchedFeatures || []),
        ...(baseCritique.issues || []),
      ]),
    )
      .filter(Boolean)
      .slice(0, 6);
    const failedAttemptLessons = rolledBackFromRegressed
      ? Array.from(
          new Set([
            ...(critique.referenceComparison?.mismatchedFeatures || []),
            ...(critique.issues || []),
          ]),
        )
          .filter((d) => !diffs.includes(d))
          .slice(0, 3)
      : [];

    const nextAttempt = currentRetry + 1;
    const refLabel = critique.referenceKind === "single-view" ? "参考图" : "原 4 视图参考图";
    const instruction = [
      ...(manualEditDirective
        ? [
            `【最高优先级·必须保留用户编辑需求】${manualEditDirective}（如与旧参考图或旧底座/旧颜色冲突，一律以该用户编辑需求为准，严禁还原被用户要求删除或更改的内容！）`,
          ]
        : []),
      rolledBackFromRegressed
        ? `【自动一致性精修 #${nextAttempt}/${maxRetries} · 跨版本防回退】上一轮 v${job.version ?? 2} 回退至 ${rc}/100，已自动回退到历史最高分底稿 v${baseJobForFork.version ?? 1} (${vcReport?.bestLineageReferenceConsistency ?? "--"}/100) 重新精修以达到门槛 ${threshold}/100：`
        : `【自动一致性精修 #${nextAttempt}/${maxRetries}】当前模型与${refLabel}的一致性评分仅 ${rc}/100（低于门槛 ${threshold}/100），请对照 ref_thumb 进行结构级重构与对齐：`,
      ...(diffs.length > 0
        ? diffs.map((d, i) => `${i + 1}. ${d}`)
        : ["1. 重新雕塑核心躯干、翅膀/四肢与标志配件轮廓，确保正/侧/背三视图和配色与参考图高度一致。"]),
      ...(failedAttemptLessons.length > 0
        ? [
            `【避坑提醒】上一轮 v${job.version ?? 2} 失败的原因（切勿重犯）：${failedAttemptLessons.join("；")}`,
          ]
        : []),
    ].join("\n");

    const fork = this.createEditJob({
      tenantId: job.tenantId,
      parentJobId: baseJobForFork.id,
      instruction,
      interactive: false,
      preset: baseJobForFork.preset || job.preset,
      referenceConsistencyThreshold: threshold,
      autoConsistencyRetryCount: nextAttempt,
      autoTriggeredByConsistency: true,
    });
    if (!fork.job) return null;

    job.autoFollowUpJobId = fork.job.id;
    this.emitProgress(
      job,
      "auto_consistency_refine",
      rolledBackFromRegressed
        ? `一致性 ${rc}/100 低于门槛 ${threshold}/100 且较 v${baseJobForFork.version ?? 1} 回退，已自动从最佳版本 v${baseJobForFork.version ?? 1} 发起第 ${nextAttempt}/${maxRetries} 次精修 (${fork.job.id} · v${fork.job.version ?? 3})`
        : `一致性 ${rc}/100 低于门槛 ${threshold}/100，已自动发起第 ${nextAttempt}/${maxRetries} 次精修任务 (${fork.job.id} · v${fork.job.version ?? 2})`,
      {
        followUpJobId: fork.job.id,
        followUpVersion: fork.job.version ?? 2,
        forkedFromJobId: baseJobForFork.id,
        forkedFromVersion: baseJobForFork.version ?? 1,
        rolledBackFromRegressed,
        referenceConsistency: rc,
        threshold,
        attempt: nextAttempt,
        maxAttempts: maxRetries,
      },
    );
    return fork.job;
  }

  async verifyJobReferenceConsistency(
    tenantId: string,
    jobId: string,
    options?: {
      referenceConsistencyThreshold?: number;
      autoRefineIfBelow?: boolean;
    },
  ): Promise<{
    job?: JobRecord;
    critique?: VisualCritiqueResult;
    autoRefineJob?: JobRecord | null;
    referenceThumbUrl?: string;
    previewUrl?: string;
    previewBackUrl?: string;
    retryAfterSec?: number;
    error?: string;
    statusCode?: number;
  }> {
    const job = this.getJob(tenantId, jobId);
    if (!job) return { error: "Job not found", statusCode: 404 };
    const jobDir = this.getJobDir(tenantId, jobId);
    const previewPath = path.join(jobDir, "preview.png");
    if (!fs.existsSync(previewPath)) {
      return { error: "Job has no compiled preview.png yet.", statusCode: 400 };
    }

    const lockKey = `${tenantId}:${jobId}`;
    if (this.verifyInFlight.has(lockKey)) {
      return {
        error: "该任务正在执行一致性校验，请稍候片刻再试。",
        statusCode: 409,
      };
    }

    const cooldownMs = this.config.verifyReferenceCooldownMs ?? 15000;
    const lastRun = this.verifyLastRunAt.get(lockKey);
    if (cooldownMs > 0 && lastRun !== undefined) {
      const elapsed = Date.now() - lastRun;
      if (elapsed < cooldownMs) {
        const retryAfterSec = Math.max(1, Math.ceil((cooldownMs - elapsed) / 1000));
        return {
          error: `一致性复检过于频繁，请在 ${retryAfterSec} 秒后再试。`,
          retryAfterSec,
          statusCode: 429,
        };
      }
    }

    this.verifyInFlight.add(lockKey);
    try {
      let refThumbPath: string | undefined;
      for (const ext of ["png", "jpg", "webp"]) {
        const candidate = path.join(jobDir, `ref_thumb.${ext}`);
        if (fs.existsSync(candidate)) {
          refThumbPath = candidate;
          break;
        }
      }
      if (!refThumbPath && job.referenceAsset) {
        try {
          const prepared = await prepareReferenceInJobDir({
            asset: job.referenceAsset,
            jobDir,
            wantGlb: false,
            dataDir: this.config.dataDir,
          });
          refThumbPath = prepared.thumbPath;
        } catch {
          // Non-fatal: continue without ref thumb if external URL unavailable
        }
      }

      // Ensure an authentic orthographic back-view render exists so VLM never guesses back features
      let previewBackPath: string | undefined = path.join(jobDir, "preview_back.png");
      if (!fs.existsSync(previewBackPath)) {
        previewBackPath = await renderScultaBackView({
          jobDir,
          scultaBin: this.config.scultaBin,
          size: 512,
          timeoutMs: 20000,
        });
      }

      let archetype: ModelArchetype = job.hitlArchetypeOverride || "biped";
      const rigPath = path.join(jobDir, "rig.json");
      if (fs.existsSync(rigPath)) {
        try {
          const rig = JSON.parse(fs.readFileSync(rigPath, "utf8")) as { archetype?: ModelArchetype };
          if (rig.archetype) archetype = rig.archetype;
        } catch {
          // Ignore malformed rig.json
        }
      } else if (job.prompt) {
        archetype = routeArchetypeFromPrompt(job.prompt, process.cwd(), job.hitlArchetypeOverride).archetype;
      }

      const syntheticCompile: ScultaCompileResult = {
        ok: job.telemetry?.watertight ?? true,
        exitCode: 0,
        elapsedMs: job.elapsedMs || 0,
        stdout: "",
        stderr: "",
        jointCount: job.telemetry?.jointCount ?? 0,
        watertight: {
          checkedParts: job.telemetry?.checkedParts ?? 1,
          allWatertight: job.telemetry?.watertight ?? true,
          parts: [],
        },
        quality: {
          partCount: job.telemetry?.checkedParts ?? 1,
          distinctMaterials: 4,
          bounds: { minX: -0.3, maxX: 0.3, minY: -0.3, maxY: 0.3, minZ: 0, maxZ: 1.0 },
          warnings: [],
          severeWarnings: [],
        },
        rigQa: {
          ok: job.telemetry?.rigQa?.ok ?? true,
          score: job.telemetry?.rigQa?.score ?? 100,
          archetype,
          jointCount: job.telemetry?.jointCount ?? 0,
          boundParts: job.telemetry?.checkedParts ?? 1,
          totalParts: job.telemetry?.checkedParts ?? 1,
          unboundParts: [],
          warnings: [],
          severeWarnings: [],
          autoFixHints: [],
          checks: [],
        },
        files: {
          sourceSculta: path.join(jobDir, "source.sculta"),
          modelGlb: path.join(jobDir, "model.glb"),
          previewPng: previewPath,
          ...(previewBackPath ? { previewBackPng: previewBackPath } : {}),
          blueprintSvg: path.join(jobDir, "blueprint.svg"),
          rigJson: rigPath,
        },
      };

      const effectiveRefThreshold =
        typeof options?.referenceConsistencyThreshold === "number" &&
        Number.isFinite(options.referenceConsistencyThreshold)
          ? Math.max(0, Math.min(95, Math.round(options.referenceConsistencyThreshold)))
          : job.referenceConsistencyThreshold ?? this.config.referenceConsistencyThreshold ?? 50;
      if (typeof options?.referenceConsistencyThreshold === "number") {
        job.referenceConsistencyThreshold = effectiveRefThreshold;
      }

      const referenceKind = resolveReferenceViewKind(job.referenceAsset);
      const parentPreviewPath = fs.existsSync(path.join(jobDir, "parent_preview.png"))
        ? path.join(jobDir, "parent_preview.png")
        : undefined;
      const parentJobForVerify = job.parentJobId ? this.getJob(tenantId, job.parentJobId) : null;
      const preservedFeaturesForVerify =
        parentJobForVerify?.telemetry?.visualCritique?.referenceComparison?.matchedFeatures;
      const critique = await runIndependentVisualCritique({
        config: this.config,
        prompt: job.prompt || job.name,
        archetype,
        compileResult: syntheticCompile,
        previewPngPath: previewPath,
        previewBackPngPath: previewBackPath,
        parentPreviewPngPath: parentPreviewPath,
        referenceThumbPath: refThumbPath,
        referenceKind,
        referenceConsistencyThreshold: effectiveRefThreshold,
        editInstruction: job.editInstruction,
        preservedFeatures: preservedFeaturesForVerify,
      });

      this.verifyLastRunAt.set(lockKey, Date.now());

      job.artifacts = this.buildArtifactUrls(job.id, jobDir);
      job.telemetry = {
        ...job.telemetry,
        watertight: job.telemetry?.watertight ?? true,
        checkedParts: job.telemetry?.checkedParts ?? 1,
        jointCount: job.telemetry?.jointCount ?? 0,
        visualCritique: critique,
      };

      const rc = critique.scores.referenceConsistency;
      const verdictLabel =
        critique.verificationStatus === "unverified"
          ? "未校验"
          : critique.pass
            ? "PASS"
            : "需精修";
      const refPrefix = referenceKind === "turnaround-4view" ? "四视图" : "参考图";
      this.emitProgress(
        job,
        "visual_critique_done",
        `${refPrefix}一致性校验：总分 ${critique.scores.overall}/100${rc !== undefined ? ` · 原图一致 ${rc}/100 (门槛 ${effectiveRefThreshold})` : ""} (${verdictLabel})`,
        {
          mode: critique.mode,
          verificationStatus: critique.verificationStatus,
          referenceKind,
          referenceThreshold: effectiveRefThreshold,
          pass: critique.pass,
          overall: critique.scores.overall,
          referenceConsistency: rc,
          scores: critique.scores,
          referenceComparison: critique.referenceComparison,
          issues: critique.issues,
        },
      );

      this.computeAndAttachVersionComparison(job);

      const autoRefineJob =
        options?.autoRefineIfBelow !== false
          ? this.maybeTriggerAutoConsistencyRefine(job, critique, effectiveRefThreshold)
          : null;

      const refThumbFilename = refThumbPath ? path.basename(refThumbPath) : undefined;
      return {
        job,
        critique,
        autoRefineJob,
        referenceThumbUrl: refThumbFilename ? `/api/v1/jobs/${job.id}/artifacts/${refThumbFilename}` : undefined,
        previewUrl: `/api/v1/jobs/${job.id}/artifacts/preview.png`,
        previewBackUrl: previewBackPath ? `/api/v1/jobs/${job.id}/artifacts/preview_back.png` : undefined,
      };
    } finally {
      this.verifyInFlight.delete(lockKey);
    }
  }

  /**
   * Read or generate a subject-aware dynamic `storyboard.json` for Remotion video synthesis.
   */
  async getOrCreateStoryboard(
    tenantId: string,
    jobId: string,
    options?: { regenerate?: boolean; customInstruction?: string },
  ): Promise<{ storyboard?: StoryboardConfig; error?: string; statusCode?: number }> {
    const job = this.getJob(tenantId, jobId);
    if (!job) return { error: "Job not found", statusCode: 404 };
    const jobDir = this.getJobDir(tenantId, jobId);
    if (!options?.regenerate) {
      const existing = readStoryboardFile(jobDir);
      if (existing) return { storyboard: existing };
    }

    let archetype: ModelArchetype | undefined;
    let partNames: string[] = [];
    const rigPath = path.join(jobDir, "rig.json");
    if (fs.existsSync(rigPath)) {
      try {
        const rig = JSON.parse(fs.readFileSync(rigPath, "utf8")) as {
          archetype?: ModelArchetype;
          partToJoint?: Record<string, string>;
        };
        archetype = rig.archetype;
        partNames = Object.keys(rig.partToJoint || {});
      } catch {
        // Ignore malformed rig.json
      }
    }

    const storyboard = await generateDynamicStoryboard({
      config: this.config,
      title: job.name,
      prompt: job.prompt,
      archetype,
      preset: job.preset,
      partCount: job.telemetry?.checkedParts,
      jointCount: job.telemetry?.jointCount,
      rigScore: job.telemetry?.rigQa?.score,
      visualScore: job.telemetry?.visualCritique?.scores.overall,
      partNames,
      customInstruction: options?.customInstruction,
    });
    writeStoryboardFile(jobDir, storyboard);
    job.artifacts = this.buildArtifactUrls(job.id, jobDir);
    this.saveJob(job);
    return { storyboard };
  }

  /**
   * Update/customize a job's Remotion `storyboard.json` directly.
   */
  updateJobStoryboard(
    tenantId: string,
    jobId: string,
    patch: Record<string, unknown>,
  ): { job?: JobRecord; storyboard?: StoryboardConfig; error?: string; statusCode?: number } {
    const job = this.getJob(tenantId, jobId);
    if (!job) return { error: "Job not found", statusCode: 404 };
    const jobDir = this.getJobDir(tenantId, jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    const existing =
      readStoryboardFile(jobDir) ||
      buildDeterministicStoryboard({
        title: job.name,
        prompt: job.prompt,
        preset: job.preset,
        partCount: job.telemetry?.checkedParts,
        jointCount: job.telemetry?.jointCount,
        rigScore: job.telemetry?.rigQa?.score,
      });

    const normalized = normalizeStoryboardConfig(patch, existing);
    writeStoryboardFile(jobDir, normalized);
    job.artifacts = this.buildArtifactUrls(job.id, jobDir);
    this.emitProgress(job, "storyboard_updated", `已更新视频分镜脚本（${normalized.acts.length} 幕）`, {
      title: normalized.title,
      actCount: normalized.acts.length,
    });
    return { job, storyboard: normalized };
  }

  // ---- Persistent Conversation Memory Helpers ----
  getConversation(tenantId: string, conversationId: string): PersistedConversationRecord | null {
    if (this.closed) return null;
    return this.store.getConversation(tenantId, conversationId);
  }

  listConversations(tenantId: string, limit = 20): PersistedConversationRecord[] {
    if (this.closed) return [];
    return this.store.listConversations(tenantId, limit);
  }

  appendConversationMessages(
    tenantId: string,
    conversationId: string | undefined,
    activeJobId: string | null | undefined,
    entries: PersistedConversationMessage[],
  ): PersistedConversationRecord {
    const now = new Date().toISOString();
    const id =
      conversationId && /^[a-zA-Z0-9_-]{4,64}$/.test(conversationId)
        ? conversationId
        : `conv_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
    const existing = !this.closed ? this.store.getConversation(tenantId, id) : null;
    const firstUserText = entries.find((e) => e.role === "user")?.text;
    const record: PersistedConversationRecord = {
      id,
      tenantId,
      activeJobId: activeJobId !== undefined ? activeJobId : existing?.activeJobId ?? null,
      title: existing?.title || (firstUserText ? firstUserText.slice(0, 42) : "Nuwa 3D Session"),
      createdAt: existing?.createdAt || now,
      updatedAt: now,
      messages: [...(existing?.messages || []), ...entries].slice(-40),
    };
    if (!this.closed) {
      this.store.saveConversation(record);
    }
    return record;
  }

  private pumpQueue(): void {
    if (this.closed) return;

    // Isolated Model Queue (bounded by maxConcurrentJobs)
    while (this.activeModelCount < this.config.maxConcurrentJobs) {
      const next = this.store.claimNextTask("model");
      if (!next) break;
      this.activeModelCount++;
      this.runClaimedTask(next, () => {
        this.activeModelCount--;
      });
    }

    // Isolated Video Render Queue (bounded by maxConcurrentVideoJobs — never starves 3D modeling!)
    while (this.activeVideoCount < this.config.maxConcurrentVideoJobs) {
      const next = this.store.claimNextTask("video");
      if (!next) break;
      this.activeVideoCount++;
      this.runClaimedTask(next, () => {
        this.activeVideoCount--;
      });
    }
  }

  private runClaimedTask(next: PersistentQueuedTask, onRelease: () => void): void {
    const abortKey = `${next.kind}:${next.tenantId}:${next.jobId}`;
    const abortCtrl = new AbortController();
    this.activeAbortControllers.set(abortKey, abortCtrl);

    this.executeTask(next, abortCtrl.signal)
      .catch((err) => {
        console.error("[JobManager] Unhandled worker error:", err);
      })
      .finally(() => {
        this.activeAbortControllers.delete(abortKey);
        if (!this.closed) {
          this.store.completeTask(next.kind, next.tenantId, next.jobId);
        }
        onRelease();
        if (!this.closed) {
          this.pumpQueue();
        }
      });
  }

  private async notifyWebhook(job: JobRecord, eventType: string): Promise<void> {
    if (!job.webhookUrl) return;
    try {
      await fetch(job.webhookUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "Nuwa-Pi-3D-SaaS/0.2",
        },
        body: JSON.stringify({
          event: eventType,
          jobId: job.id,
          tenantId: job.tenantId,
          status: job.status,
          videoStatus: job.videoStatus,
          telemetry: job.telemetry,
          artifacts: job.artifacts,
          error: job.error || job.videoError,
        }),
        signal: AbortSignal.timeout(8000),
      });
    } catch (err) {
      console.warn(`[JobManager] Webhook delivery failed for ${job.id}:`, err);
    }
  }

  private async executeTask(task: PersistentQueuedTask, abortSignal?: AbortSignal): Promise<void> {
    const job = this.getJob(task.tenantId, task.jobId);
    if (!job) return;
    if (abortSignal?.aborted) return;
    const jobDir = this.getJobDir(task.tenantId, task.jobId);

    if (task.kind === "video") {
      if (job.videoStatus === "cancelled") return;
      job.videoStatus = "rendering";
      this.emitProgress(job, "video_rendering", "Generating dynamic storyboard & starting Remotion 3D render...");

      const base = `http://127.0.0.1:${this.config.port}`;
      const tokenQuery = this.internalRenderToken
        ? `?internalToken=${encodeURIComponent(this.internalRenderToken)}&tenantId=${encodeURIComponent(job.tenantId)}`
        : "";
      const modelUrl = `${base}/api/v1/jobs/${job.id}/artifacts/model.glb${tokenQuery}`;
      const rigUrl = `${base}/api/v1/jobs/${job.id}/artifacts/rig.json${tokenQuery}`;
      const hasMaterials = fs.existsSync(path.join(jobDir, "materials.json"));
      const materialsUrl = hasMaterials
        ? `${base}/api/v1/jobs/${job.id}/artifacts/materials.json${tokenQuery}`
        : undefined;

      const sbRes = await this.getOrCreateStoryboard(job.tenantId, job.id);

      const res = await renderJobVideoAndCovers({
        jobDir,
        modelUrl,
        rigUrl,
        materialsUrl,
        title: job.name,
        storyboard: sbRes.storyboard,
        config: this.config,
        abortSignal,
        onProgress: (stage, message) => this.emitProgress(job, stage, message),
      });

      job.artifacts = this.buildArtifactUrls(job.id, jobDir);
      job.mediaReport = res.mediaReport;

      if (res.cancelled || abortSignal?.aborted) {
        job.videoStatus = "cancelled";
        job.videoError = "Video render cancelled by user.";
        this.emitProgress(job, "video_cancelled", "视频渲染已取消");
      } else if (res.ok) {
        job.videoStatus = "succeeded";
        this.emitProgress(job, "video_succeeded", "1080p video, covers, and audio loudness QA passed!");
      } else {
        job.videoStatus = "failed";
        job.videoError = res.error;
        this.emitProgress(job, "video_failed", res.error || "Video render failed");
      }
      await this.notifyWebhook(job, res.ok ? "video.succeeded" : "video.failed");
      return;
    }

    // Model generation / compile task
    if (job.status === "cancelled") return;
    job.status = "running";
    const startedAt = Date.now();
    this.emitProgress(job, "running", `Executing ${job.mode} pipeline in isolated workspace`);

    try {
      if (job.mode === "prompt" || job.mode === "edit") {
        const baseTemplate =
          job.mode === "prompt" && job.templateId
            ? this.readTemplateSource(job.templateId) ?? undefined
            : undefined;
        const parentJob =
          job.mode === "edit" && job.parentJobId
            ? this.getJob(job.tenantId, job.parentJobId)
            : null;

        // Determine if this execution is resuming from HITL Visual QA feedback (surgical edit on v1 source!)
        const isVisualFeedbackResume = Boolean(
          job.hitlVisualFeedback && fs.existsSync(path.join(jobDir, "source.sculta")),
        );

        const buildParentAnchors = (anchorDir: string, anchorJob?: JobRecord | null) => {
          const srcPath = path.join(anchorDir, "source.sculta");
          const srcText = fs.existsSync(srcPath) ? fs.readFileSync(srcPath, "utf8") : "";
          let rigJson: Partial<RigMetadata> | null = null;
          const rigPath = path.join(anchorDir, "rig.json");
          if (fs.existsSync(rigPath)) {
            try {
              rigJson = JSON.parse(fs.readFileSync(rigPath, "utf8")) as Partial<RigMetadata>;
            } catch {
              rigJson = null;
            }
          }
          return extractParentGeometryAnchors({
            scultaSource: srcText,
            partBoundsSummary: anchorJob?.telemetry?.partBoundsSummary,
            sceneBounds: anchorJob?.telemetry?.sceneBounds,
            rigJson,
            glbPath: path.join(anchorDir, "model.glb"),
          });
        };

        const parentJobDir = parentJob ? this.getJobDir(job.tenantId, parentJob.id) : jobDir;
        const editContext = isVisualFeedbackResume
          ? {
              parentJobId: job.id,
              parentName: job.name,
              parentVersion: 1,
              nextVersion: 2,
              parentPrompt: job.prompt,
              parentPreviewFilename: fs.existsSync(path.join(jobDir, "preview.png")) ? "preview.png" : undefined,
              preservedKitbashGlbPath:
                job.effectiveRemixMode === "kitbash" && fs.existsSync(path.join(jobDir, "ref.glb"))
                  ? path.join(jobDir, "ref.glb")
                  : undefined,
              parentMatchedFeatures:
                job.telemetry?.visualCritique?.referenceComparison?.matchedFeatures ||
                job.checkpoint?.visualQa?.visualCritique?.referenceComparison?.matchedFeatures,
              parentGeometryAnchors: buildParentAnchors(jobDir, job),
              parentScoreSummary: {
                overall: job.telemetry?.visualCritique?.scores?.overall,
                referenceConsistency: job.telemetry?.visualCritique?.scores?.referenceConsistency,
                rigScore: job.telemetry?.rigQa?.score,
              },
            }
          : job.mode === "edit" && job.parentJobId
            ? {
                parentJobId: job.parentJobId,
                parentName: parentJob?.name || job.parentJobId,
                parentVersion: parentJob?.version ?? Math.max(1, (job.version ?? 2) - 1),
                nextVersion: job.version ?? 2,
                parentPrompt: parentJob?.prompt,
                parentPreviewFilename: fs.existsSync(path.join(jobDir, "parent_preview.png"))
                  ? "parent_preview.png"
                  : undefined,
                preservedKitbashGlbPath:
                  job.effectiveRemixMode === "kitbash" && fs.existsSync(path.join(jobDir, "ref.glb"))
                    ? path.join(jobDir, "ref.glb")
                    : undefined,
                parentMatchedFeatures:
                  parentJob?.telemetry?.visualCritique?.referenceComparison?.matchedFeatures,
                parentGeometryAnchors: buildParentAnchors(parentJobDir, parentJob),
                parentScoreSummary: {
                  overall: parentJob?.telemetry?.visualCritique?.scores?.overall,
                  referenceConsistency:
                    parentJob?.telemetry?.visualCritique?.scores?.referenceConsistency,
                  rigScore: parentJob?.telemetry?.rigQa?.score,
                },
              }
            : undefined;

        const shouldPauseForPlan = Boolean(
          job.interactive && job.mode === "prompt" && !job.hitlPlanConfirmed,
        );
        const shouldPauseForVisualQa = Boolean(
          job.interactive && !job.hitlVisualApproved && !job.hitlVisualFeedback,
        );

        const result = await runSandboxedPiModelingAgent({
          jobId: job.id,
          jobDir,
          jobName: job.name,
          prompt:
            job.hitlVisualFeedback ||
            job.editInstruction ||
            job.prompt ||
            "Build a cute stylized 3D plush companion in A-Pose",
          baseScultaSource: baseTemplate,
          editContext,
          archetypeOverride: job.hitlArchetypeOverride,
          pauseForPlanConfirm: shouldPauseForPlan,
          pauseForHumanVisualQa: shouldPauseForVisualQa,
          // Preserve referenceAsset metadata across HITL resume & secondary edits so VLM keeps
          // accurate `referenceKind` (4-view vs single-view) and Pi continues referencing `ref_thumb.*`.
          referenceAsset: job.referenceAsset,
          autoSearchReference:
            job.mode === "edit" || isVisualFeedbackResume || job.hitlPlanConfirmed
              ? false
              : job.autoSearchReference,
          remixMode: job.remixMode,
          referenceConsistencyThreshold:
            job.referenceConsistencyThreshold ?? this.config.referenceConsistencyThreshold ?? 50,
          existingStages: job.stages,
          config: this.config,
          abortSignal,
          internalRenderToken: this.internalRenderToken,
          tenantId: job.tenantId,
          onStagesUpdate: (stages) => {
            job.stages = stages;
            this.saveJob(job);
          },
          onProgress: (stage, message, data) => this.emitProgress(job, stage, message, data),
          onStream: (kind, content, parts, fullCode) => this.emitStream(job, kind, content, parts, fullCode),
        });

        job.elapsedMs = (job.elapsedMs || 0) + (Date.now() - startedAt);
        job.stages = result.stages;
        job.artifacts = this.buildArtifactUrls(job.id, jobDir);
        if (result.referenceUsed) {
          job.referenceAsset = result.referenceUsed.asset;
          job.effectiveRemixMode = result.referenceUsed.effectiveMode;
        }
        if (result.compileResult) {
          job.telemetry = {
            watertight: result.compileResult.ok,
            checkedParts: result.compileResult.watertight.checkedParts,
            jointCount: result.compileResult.jointCount,
            rigQa: {
              ok: result.compileResult.rigQa.ok,
              score: result.compileResult.rigQa.score,
              unboundCount: result.compileResult.rigQa.unboundParts.length,
              isolatedCount: result.compileResult.rigQa.isolatedParts?.length ?? 0,
            },
            visualCritique: result.visualCritique,
            bestSnapshotRestored: result.bestSnapshotRestored,
            rigAutoPatched: result.rigAutoPatched,
            tokenUsage: result.tokenUsage,
            sceneBounds: result.compileResult.quality.bounds,
            partBoundsSummary: result.compileResult.quality.partBoundsSummary,
          };
        }

        // ---- Generic Stage HITL Checkpoint Pause (non-blocking worker release!) ----
        if (result.waitingForCheckpoint && result.checkpoint) {
          job.status = "waiting_for_input";
          job.checkpoint = result.checkpoint;
          this.emitProgress(job, "waiting_for_input", result.checkpoint.message, {
            checkpoint: result.checkpoint,
            pausedStageId: result.pausedStageId,
          });
          return;
        }

        if (result.cancelled || abortSignal?.aborted) {
          job.status = "cancelled";
          job.checkpoint = null;
          job.error = "Cancelled by user.";
          this.emitProgress(job, "cancelled", "建模任务已取消");
        } else if (result.ok) {
          job.status = "succeeded";
          job.checkpoint = null;
          job.summary = result.summary;
          job.completedAt = new Date().toISOString();
          // Compute Cross-Version Best-of-N comparison BEFORE auto-refine & terminal `succeeded` SSE frame
          this.computeAndAttachVersionComparison(job);
          // Trigger auto-refine BEFORE emitting `succeeded` so `job.autoFollowUpJobId` is already present on the terminal SSE frame!
          this.maybeTriggerAutoConsistencyRefine(job, result.visualCritique);
          this.emitProgress(job, "succeeded", "3D model generated and verified watertight (WT=ok NM=0 B=0)");
        } else {
          job.status = "failed";
          job.checkpoint = null;
          job.error = result.error || "Pi modeling job failed";
          this.emitProgress(job, "failed", job.error);
        }
      } else {
        // Direct `.sculta` or template compilation executed through the unified Stage Pipeline
        const sourcePath = path.join(jobDir, "source.sculta");
        if (!fs.existsSync(sourcePath)) {
          throw new Error("Missing .sculta source code or invalid templateId");
        }
        const source = fs.readFileSync(sourcePath, "utf8");
        const directCtx: { compile: ScultaCompileResult | null } = { compile: null };
        const directStages: Array<PipelineStageDefinition<typeof directCtx>> = [
          {
            id: "build",
            label: "水密编译与四视图出图",
            run: async (c) => {
              this.emitProgress(job, "compiling", "Compiling Sculta-Pipe geometry & checking watertightness...");
              c.compile = await compileScultaInJobDir({
                jobDir,
                jobName: job.name,
                scultaSource: source,
                scultaBin: this.config.scultaBin,
                timeoutMs: this.config.jobTimeoutMs,
              });
              if (!c.compile.ok) {
                throw new Error(c.compile.stderr || c.compile.stdout || `Sculta exited with code ${c.compile.exitCode}`);
              }
              return {
                summary: `Compiled ${c.compile.watertight.checkedParts} watertight parts in ${c.compile.elapsedMs}ms`,
                output: {
                  checkedParts: c.compile.watertight.checkedParts,
                  jointCount: c.compile.jointCount,
                  elapsedMs: c.compile.elapsedMs,
                },
              };
            },
          },
          {
            id: "rig",
            label: "动作绑骨校验 (Rig QA)",
            run: async (c) => {
              const rigQa = c.compile?.rigQa;
              return {
                summary: rigQa ? `Rig QA ${rigQa.score}/100 (${rigQa.ok ? "PASS" : "WARN"})` : "No rig data",
                output: rigQa
                  ? { ok: rigQa.ok, score: rigQa.score, unboundCount: rigQa.unboundParts.length }
                  : undefined,
              };
            },
          },
          {
            id: "publish",
            label: "资产发布",
            run: async () => {
              job.artifacts = this.buildArtifactUrls(job.id, jobDir);
              return { summary: "Published GLB, preview.png, blueprint.svg & rig.json" };
            },
          },
        ];

        const pipeRes = await runStagePipeline({
          stages: directStages,
          existingStages: job.stages,
          ctx: directCtx,
          onPersist: (stages) => {
            job.stages = stages;
            this.saveJob(job);
          },
        });

        const compile = directCtx.compile;
        job.elapsedMs = (job.elapsedMs || 0) + (Date.now() - startedAt);
        job.stages = pipeRes.stages;
        job.artifacts = this.buildArtifactUrls(job.id, jobDir);
        if (compile) {
          job.telemetry = {
            watertight: compile.ok,
            checkedParts: compile.watertight.checkedParts,
            jointCount: compile.jointCount,
            rigQa: {
              ok: compile.rigQa.ok,
              score: compile.rigQa.score,
              unboundCount: compile.rigQa.unboundParts.length,
            },
            sceneBounds: compile.quality.bounds,
            partBoundsSummary: compile.quality.partBoundsSummary,
          };
        }

        if (pipeRes.status === "completed" && compile?.ok) {
          job.status = "succeeded";
          job.completedAt = new Date().toISOString();
          job.summary = `Compiled ${compile.watertight.checkedParts} watertight parts and ${compile.jointCount} joints in ${compile.elapsedMs}ms.`;
          this.emitProgress(job, "succeeded", job.summary, {
            elapsedMs: compile.elapsedMs,
            checkedParts: compile.watertight.checkedParts,
            jointCount: compile.jointCount,
          });
        } else {
          job.status = "failed";
          job.error =
            pipeRes.error || compile?.stderr || compile?.stdout || `Sculta exited with code ${compile?.exitCode ?? 1}`;
          this.emitProgress(job, "failed", job.error);
        }
      }
    } catch (err) {
      job.status = "failed";
      job.elapsedMs = Date.now() - startedAt;
      job.error = err instanceof Error ? err.message : String(err);
      this.emitProgress(job, "failed", job.error);
    }

    await this.notifyWebhook(job, job.status === "succeeded" ? "job.succeeded" : "job.failed");
  }
}
