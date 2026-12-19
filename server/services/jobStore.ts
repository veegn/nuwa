import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type TaskKind = "model" | "video";

export interface PersistentQueuedTask {
  seq: number;
  kind: TaskKind;
  tenantId: string;
  jobId: string;
  state: "queued" | "running";
  attempts: number;
  enqueuedAt: string;
  startedAt?: string | null;
}

export interface RecoverySummary {
  requeuedRunningTasks: number;
  failedExceededAttempts: number;
  requeuedOrphanJobs: number;
}

/**
 * Lightweight ACID SQLite store (built on Node's native `node:sqlite`, zero external native deps)
 * persisting both multi-tenant `JobRecord` snapshots and the durable FIFO `task_queue`.
 *
 * Designed for low-RAM single-node SaaS deployments (WAL journal mode + restart crash recovery).
 */
export class SqliteJobStore<TJob extends {
  id: string;
  tenantId: string;
  status: string;
  videoStatus: string;
  createdAt: string;
  updatedAt: string;
}> {
  private readonly db: DatabaseSync;
  readonly dbPath: string;

  constructor(dataDir: string, dbFilename = "nuwa-jobs.sqlite") {
    fs.mkdirSync(dataDir, { recursive: true });
    this.dbPath = path.join(dataDir, dbFilename);
    this.db = new DatabaseSync(this.dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        status TEXT NOT NULL,
        video_status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_jobs_tenant_created
        ON jobs (tenant_id, created_at DESC);

      CREATE INDEX IF NOT EXISTS idx_jobs_status
        ON jobs (status);

      CREATE TABLE IF NOT EXISTS task_queue (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        job_id TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'queued',
        attempts INTEGER NOT NULL DEFAULT 0,
        enqueued_at TEXT NOT NULL,
        started_at TEXT,
        UNIQUE(kind, tenant_id, job_id)
      );

      CREATE INDEX IF NOT EXISTS idx_task_queue_state_seq
        ON task_queue (state, seq ASC);
    `);
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // Already closed
    }
  }

  saveJob(job: TJob): void {
    const stmt = this.db.prepare(`
      INSERT INTO jobs (id, tenant_id, status, video_status, created_at, updated_at, payload_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        tenant_id = excluded.tenant_id,
        status = excluded.status,
        video_status = excluded.video_status,
        updated_at = excluded.updated_at,
        payload_json = excluded.payload_json
    `);
    stmt.run(
      job.id,
      job.tenantId,
      job.status,
      job.videoStatus,
      job.createdAt,
      job.updatedAt,
      JSON.stringify(job),
    );
  }

  getJob(tenantId: string, jobId: string): TJob | null {
    const row = this.db
      .prepare(`SELECT payload_json FROM jobs WHERE id = ? AND tenant_id = ?`)
      .get(jobId, tenantId) as { payload_json?: string } | undefined;
    if (!row?.payload_json) return null;
    try {
      return JSON.parse(row.payload_json) as TJob;
    } catch {
      return null;
    }
  }

  listJobs(tenantId: string, limit = 30): TJob[] {
    const rows = this.db
      .prepare(
        `SELECT payload_json FROM jobs WHERE tenant_id = ? ORDER BY created_at DESC LIMIT ?`,
      )
      .all(tenantId, Math.max(1, limit)) as Array<{ payload_json: string }>;
    const out: TJob[] = [];
    for (const r of rows) {
      try {
        out.push(JSON.parse(r.payload_json) as TJob);
      } catch {
        // Skip corrupt row
      }
    }
    return out;
  }

  listJobsByStatus(statuses: string[]): TJob[] {
    if (statuses.length === 0) return [];
    const placeholders = statuses.map(() => "?").join(", ");
    const rows = this.db
      .prepare(`SELECT payload_json FROM jobs WHERE status IN (${placeholders})`)
      .all(...statuses) as Array<{ payload_json: string }>;
    const out: TJob[] = [];
    for (const r of rows) {
      try {
        out.push(JSON.parse(r.payload_json) as TJob);
      } catch {
        // Skip corrupt row
      }
    }
    return out;
  }

  listVideoJobsByStatus(statuses: string[]): TJob[] {
    if (statuses.length === 0) return [];
    const placeholders = statuses.map(() => "?").join(", ");
    const rows = this.db
      .prepare(`SELECT payload_json FROM jobs WHERE video_status IN (${placeholders})`)
      .all(...statuses) as Array<{ payload_json: string }>;
    const out: TJob[] = [];
    for (const r of rows) {
      try {
        out.push(JSON.parse(r.payload_json) as TJob);
      } catch {
        // Skip corrupt row
      }
    }
    return out;
  }

  enqueueTask(kind: TaskKind, tenantId: string, jobId: string): boolean {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO task_queue (kind, tenant_id, job_id, state, attempts, enqueued_at)
         VALUES (?, ?, ?, 'queued', 0, ?)`,
      )
      .run(kind, tenantId, jobId, now);
    return Number(res.changes) > 0;
  }

  /**
   * Atomically claim the next FIFO queued task and transition it to `running`.
   */
  claimNextTask(): PersistentQueuedTask | null {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare(
          `SELECT seq, kind, tenant_id, job_id, state, attempts, enqueued_at, started_at
           FROM task_queue
           WHERE state = 'queued'
           ORDER BY seq ASC
           LIMIT 1`,
        )
        .get() as
        | {
            seq: number;
            kind: TaskKind;
            tenant_id: string;
            job_id: string;
            state: "queued" | "running";
            attempts: number;
            enqueued_at: string;
            started_at: string | null;
          }
        | undefined;
      if (!row) {
        this.db.exec("COMMIT");
        return null;
      }
      const now = new Date().toISOString();
      const nextAttempts = row.attempts + 1;
      this.db
        .prepare(`UPDATE task_queue SET state = 'running', attempts = ?, started_at = ? WHERE seq = ?`)
        .run(nextAttempts, now, row.seq);
      this.db.exec("COMMIT");
      return {
        seq: row.seq,
        kind: row.kind,
        tenantId: row.tenant_id,
        jobId: row.job_id,
        state: "running",
        attempts: nextAttempts,
        enqueuedAt: row.enqueued_at,
        startedAt: now,
      };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  completeTask(kind: TaskKind, tenantId: string, jobId: string): void {
    this.db
      .prepare(`DELETE FROM task_queue WHERE kind = ? AND tenant_id = ? AND job_id = ?`)
      .run(kind, tenantId, jobId);
  }

  countQueuedTasks(): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM task_queue WHERE state = 'queued'`)
      .get() as { cnt?: number } | undefined;
    return Number(row?.cnt || 0);
  }

  countRunningTasks(): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM task_queue WHERE state = 'running'`)
      .get() as { cnt?: number } | undefined;
    return Number(row?.cnt || 0);
  }

  /**
   * Recover in-flight tasks and orphaned jobs after an unexpected process restart:
   * - Tasks left in `running` with `attempts < maxAttempts` are requeued cleanly.
   * - Tasks exceeding `maxAttempts` are removed and returned so the caller can mark the job failed.
   * - Jobs persisted in `running`/`queued` without a queue row are re-enqueued.
   */
  recoverInterruptedTasks(maxAttempts = 3): {
    summary: RecoverySummary;
    requeuedJobs: Array<{ kind: TaskKind; tenantId: string; jobId: string; attempts: number }>;
    abandonedJobs: Array<{ kind: TaskKind; tenantId: string; jobId: string; attempts: number }>;
  } {
    const requeuedJobs: Array<{ kind: TaskKind; tenantId: string; jobId: string; attempts: number }> = [];
    const abandonedJobs: Array<{ kind: TaskKind; tenantId: string; jobId: string; attempts: number }> = [];
    let requeuedOrphanJobs = 0;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const runningRows = this.db
        .prepare(
          `SELECT seq, kind, tenant_id, job_id, attempts FROM task_queue WHERE state = 'running' ORDER BY seq ASC`,
        )
        .all() as Array<{
        seq: number;
        kind: TaskKind;
        tenant_id: string;
        job_id: string;
        attempts: number;
      }>;

      for (const r of runningRows) {
        if (r.attempts >= maxAttempts) {
          this.db.prepare(`DELETE FROM task_queue WHERE seq = ?`).run(r.seq);
          abandonedJobs.push({
            kind: r.kind,
            tenantId: r.tenant_id,
            jobId: r.job_id,
            attempts: r.attempts,
          });
        } else {
          this.db
            .prepare(`UPDATE task_queue SET state = 'queued', started_at = NULL WHERE seq = ?`)
            .run(r.seq);
          requeuedJobs.push({
            kind: r.kind,
            tenantId: r.tenant_id,
            jobId: r.job_id,
            attempts: r.attempts,
          });
        }
      }

      // Also reconcile any job rows stuck in running/queued without a task_queue entry
      const now = new Date().toISOString();
      const orphanModelRows = this.db
        .prepare(
          `SELECT id, tenant_id FROM jobs
           WHERE status IN ('queued', 'running')
             AND NOT EXISTS (
               SELECT 1 FROM task_queue t
               WHERE t.kind = 'model' AND t.tenant_id = jobs.tenant_id AND t.job_id = jobs.id
             )`,
        )
        .all() as Array<{ id: string; tenant_id: string }>;

      for (const row of orphanModelRows) {
        const wasAbandoned = abandonedJobs.some(
          (a) => a.kind === "model" && a.tenantId === row.tenant_id && a.jobId === row.id,
        );
        if (wasAbandoned) continue;
        this.db
          .prepare(
            `INSERT OR IGNORE INTO task_queue (kind, tenant_id, job_id, state, attempts, enqueued_at)
             VALUES ('model', ?, ?, 'queued', 0, ?)`,
          )
          .run(row.tenant_id, row.id, now);
        requeuedOrphanJobs++;
        requeuedJobs.push({ kind: "model", tenantId: row.tenant_id, jobId: row.id, attempts: 0 });
      }

      const orphanVideoRows = this.db
        .prepare(
          `SELECT id, tenant_id FROM jobs
           WHERE video_status IN ('queued', 'rendering')
             AND NOT EXISTS (
               SELECT 1 FROM task_queue t
               WHERE t.kind = 'video' AND t.tenant_id = jobs.tenant_id AND t.job_id = jobs.id
             )`,
        )
        .all() as Array<{ id: string; tenant_id: string }>;

      for (const row of orphanVideoRows) {
        const wasAbandoned = abandonedJobs.some(
          (a) => a.kind === "video" && a.tenantId === row.tenant_id && a.jobId === row.id,
        );
        if (wasAbandoned) continue;
        this.db
          .prepare(
            `INSERT OR IGNORE INTO task_queue (kind, tenant_id, job_id, state, attempts, enqueued_at)
             VALUES ('video', ?, ?, 'queued', 0, ?)`,
          )
          .run(row.tenant_id, row.id, now);
        requeuedOrphanJobs++;
        requeuedJobs.push({ kind: "video", tenantId: row.tenant_id, jobId: row.id, attempts: 0 });
      }

      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    return {
      summary: {
        requeuedRunningTasks: requeuedJobs.length - requeuedOrphanJobs,
        failedExceededAttempts: abandonedJobs.length,
        requeuedOrphanJobs,
      },
      requeuedJobs,
      abandonedJobs,
    };
  }
}
