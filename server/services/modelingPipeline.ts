export type PipelineStageId =
  | "plan"
  | "reference"
  | "author"
  | "build"
  | "critique"
  | "refine"
  | "rig"
  | "publish";

export type PipelineStageStatus =
  | "pending"
  | "running"
  | "waiting_for_input"
  | "succeeded"
  | "skipped"
  | "failed";

export interface JobStageRecord {
  id: PipelineStageId;
  label: string;
  status: PipelineStageStatus;
  attempt: number;
  startedAt?: string;
  completedAt?: string;
  elapsedMs?: number;
  summary?: string;
  error?: string;
  output?: Record<string, unknown>;
}

export interface PipelineStageDefinition<TCtx, TCheckpoint = unknown> {
  id: PipelineStageId;
  label: string;
  /**
   * Return `true` or a descriptive string to mark the stage skipped (without running).
   * Return `false` to execute the stage.
   */
  shouldSkip?: (ctx: TCtx) => boolean | string;
  run: (ctx: TCtx) => Promise<{
    summary?: string;
    output?: Record<string, unknown>;
  } | void>;
  /**
   * Optional generic HITL hook evaluated right after `run()` finishes.
   * Returning a non-null checkpoint pauses the pipeline at this stage and releases the worker lock.
   */
  hitlCheckpoint?: (
    ctx: TCtx,
    result: { summary?: string; output?: Record<string, unknown> } | void,
  ) => TCheckpoint | null;
}

export interface PipelineRunResult<TCheckpoint = unknown> {
  status: "completed" | "paused" | "failed";
  pausedStageId?: PipelineStageId;
  checkpoint?: TCheckpoint;
  failedStageId?: PipelineStageId;
  error?: string;
  stages: JobStageRecord[];
}

export function initStageRecords(
  stageDefs: Array<{ id: PipelineStageId; label: string }>,
  existing?: JobStageRecord[],
): JobStageRecord[] {
  const existingMap = new Map((existing || []).map((s) => [s.id, s]));
  return stageDefs.map((def) => {
    const prev = existingMap.get(def.id);
    if (prev) return { ...prev, label: def.label };
    return {
      id: def.id,
      label: def.label,
      status: "pending",
      attempt: 0,
    };
  });
}

/**
 * Mark a specific stage as succeeded (e.g. after HITL user approval) and optionally reset downstream stages to pending.
 */
export function markStageResumed(
  stages: JobStageRecord[],
  stageId: PipelineStageId,
  options?: {
    summary?: string;
    resetDownstream?: boolean;
    resetStageIds?: PipelineStageId[];
  },
): JobStageRecord[] {
  const now = new Date().toISOString();
  let passedTarget = false;
  const resetSet = new Set(options?.resetStageIds || []);

  return stages.map((st) => {
    if (st.id === stageId) {
      passedTarget = true;
      return {
        ...st,
        status: "succeeded",
        completedAt: now,
        summary: options?.summary || st.summary,
      };
    }
    if ((options?.resetDownstream && passedTarget) || resetSet.has(st.id)) {
      return {
        ...st,
        status: "pending",
        error: undefined,
      };
    }
    return st;
  });
}

/**
 * Composable, checkpoint-resumable Stage Pipeline Runner.
 *
 * - Persists per-stage state before and after every transition.
 * - Automatically skips stages already recorded as `succeeded` (crash recovery & HITL resume).
 * - Supports generic HITL pause at any stage via `stage.hitlCheckpoint(...)`.
 */
export async function runStagePipeline<TCtx, TCheckpoint = unknown>(options: {
  stages: Array<PipelineStageDefinition<TCtx, TCheckpoint>>;
  existingStages?: JobStageRecord[];
  ctx: TCtx;
  onPersist: (stages: JobStageRecord[]) => void;
  onStageEvent?: (
    event: "stage_started" | "stage_completed" | "stage_skipped" | "stage_paused" | "stage_failed",
    stage: JobStageRecord,
  ) => void;
}): Promise<PipelineRunResult<TCheckpoint>> {
  const records = initStageRecords(options.stages, options.existingStages);
  options.onPersist(records);

  for (let i = 0; i < options.stages.length; i++) {
    const def = options.stages[i];
    const rec = records[i];

    // Resume-safe: already completed stage is preserved without re-running
    if (rec.status === "succeeded") {
      continue;
    }

    const skipDecision = def.shouldSkip ? def.shouldSkip(options.ctx) : false;
    if (skipDecision) {
      rec.status = "skipped";
      rec.completedAt = new Date().toISOString();
      rec.summary = typeof skipDecision === "string" ? skipDecision : "Skipped";
      options.onPersist(records);
      options.onStageEvent?.("stage_skipped", rec);
      continue;
    }

    const stageStart = Date.now();
    rec.status = "running";
    rec.attempt += 1;
    rec.startedAt = new Date().toISOString();
    rec.error = undefined;
    options.onPersist(records);
    options.onStageEvent?.("stage_started", rec);

    try {
      const stageOut = await def.run(options.ctx);
      rec.elapsedMs = (rec.elapsedMs || 0) + (Date.now() - stageStart);
      if (stageOut?.summary) rec.summary = stageOut.summary;
      if (stageOut?.output) rec.output = stageOut.output;

      const checkpoint = def.hitlCheckpoint ? def.hitlCheckpoint(options.ctx, stageOut) : null;
      if (checkpoint) {
        rec.status = "waiting_for_input";
        options.onPersist(records);
        options.onStageEvent?.("stage_paused", rec);
        return {
          status: "paused",
          pausedStageId: def.id,
          checkpoint,
          stages: records,
        };
      }

      rec.status = "succeeded";
      rec.completedAt = new Date().toISOString();
      options.onPersist(records);
      options.onStageEvent?.("stage_completed", rec);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      rec.status = "failed";
      rec.elapsedMs = (rec.elapsedMs || 0) + (Date.now() - stageStart);
      rec.completedAt = new Date().toISOString();
      rec.error = errMsg;
      options.onPersist(records);
      options.onStageEvent?.("stage_failed", rec);
      return {
        status: "failed",
        failedStageId: def.id,
        error: errMsg,
        stages: records,
      };
    }
  }

  return {
    status: "completed",
    stages: records,
  };
}
