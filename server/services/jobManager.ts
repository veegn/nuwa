import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import type { SaasConfig } from "../config.js";
import { compileScultaInJobDir } from "./scultaCompiler.js";
import { runSandboxedPiModelingAgent } from "./piAgentRunner.js";
import { renderJobVideoAndCovers } from "./videoRenderer.js";
import type { CcReferenceAsset, RemixMode } from "./referenceSearch.js";

export type JobStatus = "queued" | "running" | "succeeded" | "failed";
export type JobMode = "sculta" | "template" | "prompt" | "edit";
export type VideoStatus = "idle" | "queued" | "rendering" | "succeeded" | "failed";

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
  referenceAsset?: CcReferenceAsset;
  autoSearchReference?: boolean;
  remixMode?: RemixMode;
  effectiveRemixMode?: RemixMode;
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
  };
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
  referenceAsset?: CcReferenceAsset;
  autoSearchReference?: boolean;
  remixMode?: RemixMode;
  preset?: string;
  webhookUrl?: string;
}

export interface CreateEditJobInput {
  tenantId: string;
  parentJobId: string;
  instruction: string;
  name?: string;
  preset?: string;
  webhookUrl?: string;
}

const SAFE_ARTIFACT_FILES: Record<string, string> = {
  "model.glb": "model/gltf-binary",
  "addons.glb": "model/gltf-binary",
  "ref.glb": "model/gltf-binary",
  "ref_thumb.jpg": "image/jpeg",
  "ref_thumb.png": "image/png",
  "ref_thumb.webp": "image/webp",
  "parent_preview.png": "image/png",
  "preview.png": "image/png",
  "preview_v1.png": "image/png",
  "preview_v2.png": "image/png",
  "preview_v3.png": "image/png",
  "preview_v4.png": "image/png",
  "preview_v5.png": "image/png",
  "preview_v6.png": "image/png",
  "blueprint.svg": "image/svg+xml; charset=utf-8",
  "rig.json": "application/json; charset=utf-8",
  "source.sculta": "text/plain; charset=utf-8",
  "video.mp4": "video/mp4",
  "cover-16x9.png": "image/png",
  "cover-9x16.png": "image/png",
};

export function getArtifactContentType(filename: string): string | null {
  return SAFE_ARTIFACT_FILES[filename] || null;
}

interface QueuedTask {
  kind: "model" | "video";
  tenantId: string;
  jobId: string;
}

export class SaasJobManager {
  private readonly emitter = new EventEmitter();
  private readonly queue: QueuedTask[] = [];
  private activeCount = 0;

  constructor(
    private readonly config: SaasConfig,
    private readonly internalRenderToken?: string,
  ) {
    fs.mkdirSync(this.config.dataDir, { recursive: true });
    this.emitter.setMaxListeners(200);
  }

  getStats(): { activeJobs: number; queuedJobs: number; maxConcurrentJobs: number } {
    return {
      activeJobs: this.activeCount,
      queuedJobs: this.queue.length,
      maxConcurrentJobs: this.config.maxConcurrentJobs,
    };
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
    fs.writeFileSync(this.getJobFilePath(job.tenantId, job.id), `${JSON.stringify(job, null, 2)}\n`, "utf8");
  }

  getJob(tenantId: string, jobId: string): JobRecord | null {
    const file = this.getJobFilePath(tenantId, jobId);
    if (!fs.existsSync(file)) return null;
    try {
      return JSON.parse(fs.readFileSync(file, "utf8")) as JobRecord;
    } catch {
      return null;
    }
  }

  listJobs(tenantId: string, limit = 30): JobRecord[] {
    const safeTenant = tenantId.replace(/[^a-zA-Z0-9_-]/g, "");
    const jobsRoot = path.join(this.config.dataDir, "tenants", safeTenant, "jobs");
    if (!fs.existsSync(jobsRoot)) return [];

    const jobs: JobRecord[] = [];
    for (const entry of fs.readdirSync(jobsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const job = this.getJob(safeTenant, entry.name);
      if (job) jobs.push(job);
    }

    jobs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return jobs.slice(0, limit);
  }

  resolveArtifactPath(tenantId: string, jobId: string, filename: string): string | null {
    if (!SAFE_ARTIFACT_FILES[filename]) return null;
    const jobDir = this.getJobDir(tenantId, jobId);
    const fullPath = path.resolve(jobDir, filename);
    if (!fullPath.startsWith(path.resolve(jobDir) + path.sep)) return null;
    if (!fs.existsSync(fullPath)) return null;
    return fullPath;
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
  ): void {
    const chunk: JobStreamChunk = {
      ts: new Date().toISOString(),
      kind,
      content,
      parts,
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
      referenceAsset: input.referenceAsset,
      autoSearchReference: input.autoSearchReference,
      remixMode: input.remixMode,
      webhookUrl: input.webhookUrl,
      createdAt: now,
      updatedAt: now,
      artifacts: {},
      events: [],
    };

    this.emitProgress(job, "queued", `Job queued (${job.mode} mode)`);
    this.queue.push({ kind: "model", tenantId: input.tenantId, jobId: id });
    this.pumpQueue();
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
    const nextVersion = parentVersion + 1;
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
      referenceAsset: parent.referenceAsset,
      remixMode: hasKitbashBase ? "kitbash" : parent.remixMode,
      effectiveRemixMode: hasKitbashBase ? "kitbash" : parent.effectiveRemixMode,
      webhookUrl: input.webhookUrl,
      createdAt: now,
      updatedAt: now,
      artifacts: this.buildArtifactUrls(id, jobDir),
      events: [],
    };

    this.emitProgress(
      job,
      "queued",
      `二次编辑任务已入队：基于 ${parent.name} (v${parentVersion}) 生成 v${nextVersion}`,
      { parentJobId: parent.id, parentVersion, version: nextVersion },
    );
    this.queue.push({ kind: "model", tenantId: input.tenantId, jobId: id });
    this.pumpQueue();
    return { job };
  }

  enqueueVideoRender(tenantId: string, jobId: string): JobRecord | null {
    const job = this.getJob(tenantId, jobId);
    if (!job || job.status !== "succeeded") return null;
    if (job.videoStatus === "queued" || job.videoStatus === "rendering") return job;

    job.videoStatus = "queued";
    job.videoError = undefined;
    this.emitProgress(job, "video_queued", "1080p Remotion video + cover render queued");
    this.queue.push({ kind: "video", tenantId, jobId });
    this.pumpQueue();
    return job;
  }

  private pumpQueue(): void {
    while (this.activeCount < this.config.maxConcurrentJobs && this.queue.length > 0) {
      const next = this.queue.shift();
      if (!next) break;
      this.activeCount++;
      this.executeTask(next)
        .catch((err) => {
          console.error("[JobManager] Unhandled worker error:", err);
        })
        .finally(() => {
          this.activeCount--;
          this.pumpQueue();
        });
    }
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

  private async executeTask(task: QueuedTask): Promise<void> {
    const job = this.getJob(task.tenantId, task.jobId);
    if (!job) return;
    const jobDir = this.getJobDir(task.tenantId, task.jobId);

    if (task.kind === "video") {
      job.videoStatus = "rendering";
      this.emitProgress(job, "video_rendering", "Starting Remotion 3D video render...");

      const base = `http://127.0.0.1:${this.config.port}`;
      const tokenQuery = this.internalRenderToken
        ? `?internalToken=${encodeURIComponent(this.internalRenderToken)}&tenantId=${encodeURIComponent(job.tenantId)}`
        : "";
      const modelUrl = `${base}/api/v1/jobs/${job.id}/artifacts/model.glb${tokenQuery}`;
      const rigUrl = `${base}/api/v1/jobs/${job.id}/artifacts/rig.json${tokenQuery}`;

      const res = await renderJobVideoAndCovers({
        jobDir,
        modelUrl,
        rigUrl,
        title: job.name,
        config: this.config,
        onProgress: (stage, message) => this.emitProgress(job, stage, message),
      });

      job.artifacts = this.buildArtifactUrls(job.id, jobDir);
      job.mediaReport = res.mediaReport;

      if (res.ok) {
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
        const editContext =
          job.mode === "edit" && job.parentJobId
            ? {
                parentJobId: job.parentJobId,
                parentName: parentJob?.name || job.parentJobId,
                parentVersion: (job.version ?? 2) - 1,
                nextVersion: job.version ?? 2,
                parentPrompt: parentJob?.prompt,
                parentPreviewFilename: fs.existsSync(path.join(jobDir, "parent_preview.png"))
                  ? "parent_preview.png"
                  : undefined,
                preservedKitbashGlbPath:
                  job.effectiveRemixMode === "kitbash" && fs.existsSync(path.join(jobDir, "ref.glb"))
                    ? path.join(jobDir, "ref.glb")
                    : undefined,
              }
            : undefined;

        const result = await runSandboxedPiModelingAgent({
          jobId: job.id,
          jobDir,
          jobName: job.name,
          prompt: job.editInstruction || job.prompt || "Build a cute stylized 3D plush companion in A-Pose",
          baseScultaSource: baseTemplate,
          editContext,
          referenceAsset: job.mode === "edit" ? undefined : job.referenceAsset,
          autoSearchReference: job.mode === "edit" ? false : job.autoSearchReference,
          remixMode: job.remixMode,
          config: this.config,
          onProgress: (stage, message, data) => this.emitProgress(job, stage, message, data),
          onStream: (kind, content, parts) => this.emitStream(job, kind, content, parts),
        });

        job.elapsedMs = Date.now() - startedAt;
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
          };
        }

        if (result.ok) {
          job.status = "succeeded";
          job.summary = result.summary;
          job.completedAt = new Date().toISOString();
          this.emitProgress(job, "succeeded", "3D model generated and verified watertight (WT=ok NM=0 B=0)");
        } else {
          job.status = "failed";
          job.error = result.error || "Pi modeling job failed";
          this.emitProgress(job, "failed", job.error);
        }
      } else {
        // Direct `.sculta` or template compilation via external sculta-3d CLI subprocess
        const sourcePath = path.join(jobDir, "source.sculta");
        if (!fs.existsSync(sourcePath)) {
          throw new Error("Missing .sculta source code or invalid templateId");
        }
        const source = fs.readFileSync(sourcePath, "utf8");
        this.emitProgress(job, "compiling", "Compiling Sculta-Pipe geometry & checking watertightness...");
        const compile = await compileScultaInJobDir({
          jobDir,
          jobName: job.name,
          scultaSource: source,
          scultaBin: this.config.scultaBin,
          timeoutMs: this.config.jobTimeoutMs,
        });

        job.elapsedMs = Date.now() - startedAt;
        job.artifacts = this.buildArtifactUrls(job.id, jobDir);
        job.telemetry = {
          watertight: compile.ok,
          checkedParts: compile.watertight.checkedParts,
          jointCount: compile.jointCount,
        };

        if (compile.ok) {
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
          job.error = compile.stderr || compile.stdout || `Sculta exited with code ${compile.exitCode}`;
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
