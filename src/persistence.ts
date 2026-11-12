import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { ensureDir } from "./fs-utils.ts";
import { IDENTITY_HOLD_REASONS, isIdentityHoldReason } from "./types.ts";
import type {
  RunRecord,
  RunStatus,
  SubmissionHold,
  SubmissionHoldReason,
  VideoResult,
} from "./types.ts";

export class Persistence {
  readonly #db: DatabaseSync;

  private constructor(db: DatabaseSync) {
    this.#db = db;
    const submissionHoldsTableExisted = Boolean(
      this.#db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'submission_holds'")
        .get(),
    );
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        channel_id TEXT NOT NULL,
        video_count INTEGER NOT NULL,
        headless INTEGER NOT NULL,
        requested_video_ids_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'in_progress',
        error_summary TEXT
      );
      CREATE TABLE IF NOT EXISTS video_results (
        run_id INTEGER NOT NULL,
        video_id TEXT NOT NULL,
        public_check_status TEXT NOT NULL,
        public_signals_json TEXT NOT NULL,
        studio_path TEXT NOT NULL,
        badge_state TEXT NOT NULL,
        editor_state TEXT NOT NULL,
        final_status TEXT NOT NULL,
        summary TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT NOT NULL,
        PRIMARY KEY (run_id, video_id),
        FOREIGN KEY (run_id) REFERENCES runs(id)
      );
    `);

    const runColumns = new Set(
      this.#db
        .prepare("PRAGMA table_info(runs)")
        .all()
        .map((row) => String(row.name)),
    );
    const statusMigrationNeeded = !runColumns.has("status");
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      if (!runColumns.has("requested_video_ids_json")) {
        this.#db.exec(
          "ALTER TABLE runs ADD COLUMN requested_video_ids_json TEXT NOT NULL DEFAULT '[]'",
        );
      }
      if (statusMigrationNeeded) {
        this.#db.exec(
          "ALTER TABLE runs ADD COLUMN status TEXT NOT NULL DEFAULT 'in_progress'",
        );
      }
      if (!runColumns.has("error_summary")) {
        this.#db.exec("ALTER TABLE runs ADD COLUMN error_summary TEXT");
      }
      if (statusMigrationNeeded) {
        this.#db.exec(`
          UPDATE runs
          SET
            status = CASE
              WHEN finished_at IS NULL THEN 'in_progress'
              WHEN (
                SELECT COUNT(*)
                FROM video_results
                WHERE video_results.run_id = runs.id
              ) = video_count THEN 'completed'
              ELSE 'failed'
            END,
            error_summary = CASE
              WHEN finished_at IS NOT NULL AND (
                SELECT COUNT(*)
                FROM video_results
                WHERE video_results.run_id = runs.id
              ) < video_count
              THEN 'Legacy run ended before every requested video produced a result.'
              ELSE NULL
            END
        `);
      }
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }

    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#db.exec(`
        CREATE TABLE IF NOT EXISTS submission_holds (
          video_id TEXT PRIMARY KEY,
          reason TEXT NOT NULL,
          first_held_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          source_run_id INTEGER NOT NULL
        );
      `);
      if (!submissionHoldsTableExisted) {
        this.#db.exec(`
          WITH ranked_unverified AS (
            SELECT
              video_id,
              run_id,
              final_status,
              finished_at,
              ROW_NUMBER() OVER (
                PARTITION BY video_id
                ORDER BY finished_at DESC, run_id DESC
              ) AS recency
            FROM video_results
            WHERE final_status IN (
              'save_submitted_unverified',
              'submission_outcome_unknown',
              'studio_identity_verification_required'
            )
          )
          INSERT OR IGNORE INTO submission_holds (
            video_id, reason, first_held_at, updated_at, source_run_id
          )
          SELECT
            unverified.video_id,
            CASE unverified.final_status
              WHEN 'studio_identity_verification_required' THEN 'identity_verification_required'
              ELSE 'save_outcome_unknown'
            END,
            unverified.finished_at,
            unverified.finished_at,
            unverified.run_id
          FROM ranked_unverified AS unverified
          WHERE unverified.recency = 1
          AND NOT EXISTS (
            SELECT 1
            FROM video_results AS resolved
            WHERE resolved.video_id = unverified.video_id
              AND resolved.started_at > unverified.finished_at
              AND resolved.final_status IN (
                'hdr_present_public',
                'hdr_present_studio',
                'processing_pending_edits',
                'processing_after_save'
              )
          );
        `);
      }
      this.#db.exec("COMMIT");
    } catch (error) {
      try {
        this.#db.exec("ROLLBACK");
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          "Submission hold migration failed and could not be rolled back.",
        );
      }
      throw error;
    }
  }

  static async open(dbPath: string): Promise<Persistence> {
    await ensureDir(path.dirname(dbPath));
    const db = new DatabaseSync(dbPath);
    try {
      return new Persistence(db);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  close(): void {
    this.#db.close();
  }

  createRun(input: {
    startedAt: string;
    channelId: string;
    videoCount: number;
    headless: boolean;
    requestedVideoIds: string[];
  }): number {
    const statement = this.#db.prepare(`
      INSERT INTO runs (started_at, channel_id, video_count, headless, requested_video_ids_json)
      VALUES (?, ?, ?, ?, ?)
    `);
    const result = statement.run(
      input.startedAt,
      input.channelId,
      input.videoCount,
      input.headless ? 1 : 0,
      JSON.stringify(input.requestedVideoIds),
    );
    return Number(result.lastInsertRowid);
  }

  finishRun(runId: number, finishedAt: string): void {
    this.#db
      .prepare(`
        UPDATE runs
        SET finished_at = ?, status = 'completed', error_summary = NULL
        WHERE id = ?
      `)
      .run(finishedAt, runId);
  }

  failRun(runId: number, finishedAt: string, errorSummary: string): void {
    this.#db
      .prepare(`
        UPDATE runs
        SET finished_at = ?, status = 'failed', error_summary = ?
        WHERE id = ?
      `)
      .run(finishedAt, errorSummary, runId);
  }

  finishInterruptedRuns(recoveredAt: string): number {
    const result = this.#db
      .prepare(`
        UPDATE runs
        SET
          finished_at = ?,
          status = 'interrupted',
          error_summary = 'The previous process ended before it finalized this run.'
        WHERE finished_at IS NULL
      `)
      .run(recoveredAt);
    return Number(result.changes);
  }

  saveVideoResult(runId: number, result: VideoResult): void {
    const statement = this.#db.prepare(`
      INSERT OR REPLACE INTO video_results (
        run_id, video_id, public_check_status, public_signals_json, studio_path,
        badge_state, editor_state, final_status, summary, started_at, finished_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    statement.run(
      runId,
      result.videoId,
      result.publicCheckStatus,
      JSON.stringify(result.publicSignals),
      result.studioPath,
      result.badgeState,
      result.editorState,
      result.finalStatus,
      result.summary,
      result.timestamps.startedAt,
      result.timestamps.finishedAt,
    );
  }

  tryAcquireSubmissionHold(input: {
    videoId: string;
    reason: SubmissionHoldReason;
    heldAt: string;
    sourceRunId: number;
  }): boolean {
    const result = this.#db
      .prepare(`
        INSERT INTO submission_holds (
          video_id, reason, first_held_at, updated_at, source_run_id
        ) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(video_id) DO NOTHING
      `)
      .run(input.videoId, input.reason, input.heldAt, input.heldAt, input.sourceRunId);
    return Number(result.changes) === 1;
  }

  recordSubmissionHoldOutcome(input: {
    videoId: string;
    reason: Exclude<SubmissionHoldReason, "submission_started">;
    heldAt: string;
    sourceRunId: number;
  }): boolean {
    const updated = this.#db
      .prepare(`
        UPDATE submission_holds
        SET reason = ?, updated_at = ?
        WHERE video_id = ? AND reason IN ('submission_started', 'identity_recovery_started') AND source_run_id = ?
      `)
      .run(input.reason, input.heldAt, input.videoId, input.sourceRunId);
    if (Number(updated.changes) === 1) {
      return true;
    }

    return this.tryAcquireSubmissionHold({
      videoId: input.videoId,
      reason: input.reason,
      heldAt: input.heldAt,
      sourceRunId: input.sourceRunId,
    });
  }

  tryStartHeldSubmissionRetry(input: {
    previousHold: SubmissionHold;
    startedAt: string;
    runId: number;
  }): boolean {
    const result = this.#db
      .prepare(`
        UPDATE submission_holds
        SET reason = ?, updated_at = ?, source_run_id = ?
        WHERE video_id = ?
          AND reason = ?
          AND first_held_at = ?
          AND updated_at = ?
          AND source_run_id = ?
          AND EXISTS (
            SELECT 1 FROM runs
            WHERE id = ? AND finished_at IS NOT NULL
          )
      `)
      .run(
        isIdentityHoldReason(input.previousHold.reason) ? "identity_recovery_started" : "submission_started",
        input.startedAt,
        input.runId,
        input.previousHold.videoId,
        input.previousHold.reason,
        input.previousHold.firstHeldAt,
        input.previousHold.updatedAt,
        input.previousHold.sourceRunId,
        input.previousHold.sourceRunId,
      );
    return Number(result.changes) === 1;
  }

  restoreSubmissionRetry(input: {
    previousHold: SubmissionHold;
    retryRunId: number;
  }): boolean {
    const result = this.#db
      .prepare(`
        UPDATE submission_holds
        SET reason = ?, first_held_at = ?, updated_at = ?, source_run_id = ?
        WHERE video_id = ?
          AND reason IN ('submission_started', 'identity_recovery_started')
          AND source_run_id = ?
      `)
      .run(
        input.previousHold.reason,
        input.previousHold.firstHeldAt,
        input.previousHold.updatedAt,
        input.previousHold.sourceRunId,
        input.previousHold.videoId,
        input.retryRunId,
      );
    return Number(result.changes) === 1;
  }

  clearSubmissionHoldOwnedByRun(videoId: string, sourceRunId: number): boolean {
    const result = this.#db
      .prepare("DELETE FROM submission_holds WHERE video_id = ? AND source_run_id = ?")
      .run(videoId, sourceRunId);
    return Number(result.changes) === 1;
  }

  clearFinishedSubmissionHoldIfMatches(hold: SubmissionHold): boolean {
    const result = this.#db
      .prepare(`
        DELETE FROM submission_holds
        WHERE video_id = ?
          AND reason = ?
          AND first_held_at = ?
          AND updated_at = ?
          AND source_run_id = ?
          AND EXISTS (
            SELECT 1 FROM runs
            WHERE id = ? AND finished_at IS NOT NULL
          )
      `)
      .run(
        hold.videoId,
        hold.reason,
        hold.firstHeldAt,
        hold.updatedAt,
        hold.sourceRunId,
        hold.sourceRunId,
      );
    return Number(result.changes) === 1;
  }

  getSubmissionHold(videoId: string): SubmissionHold | null {
    const row = this.#db
      .prepare(`
        SELECT video_id, reason, first_held_at, updated_at, source_run_id
        FROM submission_holds
        WHERE video_id = ?
      `)
      .get(videoId);
    return row ? mapSubmissionHold(row) : null;
  }

  getIdentityVerificationHold(): SubmissionHold | null {
    const row = this.#db
      .prepare(`
        SELECT video_id, reason, first_held_at, updated_at, source_run_id
        FROM submission_holds
        WHERE reason IN (?, ?, ?)
        ORDER BY first_held_at ASC, video_id ASC
        LIMIT 1
      `)
      .get(...IDENTITY_HOLD_REASONS);
    return row ? mapSubmissionHold(row) : null;
  }

  getSubmissionHolds(): SubmissionHold[] {
    return this.#db
      .prepare(`
        SELECT video_id, reason, first_held_at, updated_at, source_run_id
        FROM submission_holds
        ORDER BY first_held_at ASC, video_id ASC
      `)
      .all()
      .map(mapSubmissionHold);
  }

  getRuns(limit?: number): RunRecord[] {
    const query = `
      SELECT id, started_at, finished_at, status, error_summary,
             channel_id, video_count, headless, requested_video_ids_json
      FROM runs
      ORDER BY id DESC
      ${limit ? `LIMIT ${limit}` : ""}
    `;
    return this.#db
      .prepare(query)
      .all()
      .map((row) => ({
        id: Number(row.id),
        startedAt: String(row.started_at),
        finishedAt: row.finished_at ? String(row.finished_at) : null,
        status: String(row.status) as RunStatus,
        errorSummary: row.error_summary ? String(row.error_summary) : null,
        channelId: String(row.channel_id),
        videoCount: Number(row.video_count),
        headless: Boolean(row.headless),
        requestedVideoIds: parseRequestedVideoIds(row.requested_video_ids_json),
      }));
  }

  getLatestRun(): RunRecord | null {
    return this.getRuns(1)[0] ?? null;
  }

  getRun(runId: number): RunRecord | null {
    const row = this.#db
      .prepare(`
        SELECT id, started_at, finished_at, status, error_summary,
               channel_id, video_count, headless, requested_video_ids_json
        FROM runs
        WHERE id = ?
      `)
      .get(runId);
    if (!row) {
      return null;
    }
    return {
      id: Number(row.id),
      startedAt: String(row.started_at),
      finishedAt: row.finished_at ? String(row.finished_at) : null,
      status: String(row.status) as RunStatus,
      errorSummary: row.error_summary ? String(row.error_summary) : null,
      channelId: String(row.channel_id),
      videoCount: Number(row.video_count),
      headless: Boolean(row.headless),
      requestedVideoIds: parseRequestedVideoIds(row.requested_video_ids_json),
    };
  }

  getVideoResults(runId: number): VideoResult[] {
    return this.#db
      .prepare(`
        SELECT *
        FROM video_results
        WHERE run_id = ?
        ORDER BY finished_at ASC, video_id ASC
      `)
      .all(runId)
      .map(mapVideoResult);
  }

}

function mapVideoResult(row: Record<string, unknown>): VideoResult {
  return {
    videoId: String(row.video_id),
    publicCheckStatus: row.public_check_status,
    publicSignals: JSON.parse(String(row.public_signals_json)),
    studioPath: row.studio_path,
    badgeState: row.badge_state,
    editorState: row.editor_state,
    finalStatus: row.final_status,
    summary: String(row.summary),
    timestamps: {
      startedAt: String(row.started_at),
      finishedAt: String(row.finished_at),
    },
  } as VideoResult;
}

function mapSubmissionHold(row: Record<string, unknown>): SubmissionHold {
  return {
    videoId: String(row.video_id),
    reason: String(row.reason) as SubmissionHoldReason,
    firstHeldAt: String(row.first_held_at),
    updatedAt: String(row.updated_at),
    sourceRunId: Number(row.source_run_id),
  };
}

function parseRequestedVideoIds(value: unknown): string[] {
  if (typeof value !== "string" || value.trim() === "") {
    return [];
  }

  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "");
  } catch {
    return [];
  }
}
