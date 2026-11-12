import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Persistence } from "../src/persistence.ts";
import { renderStatus } from "../src/status.ts";

test("Persistence records requested video ids with each run", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "youtube-hdr-db-"));
  const dbPath = path.join(tempDir, "youtube-hdr.sqlite");
  const db = await Persistence.open(dbPath);

  try {
    const runId = db.createRun({
      startedAt: "2026-04-21T00:00:00.000Z",
      channelId: "auto",
      videoCount: 3,
      headless: false,
      requestedVideoIds: ["aaa111", "bbb222", "ccc333"],
    });

    db.saveVideoResult(runId, {
      videoId: "aaa111",
      publicCheckStatus: "incomplete",
      publicSignals: [],
      studioPath: "direct_editor",
      badgeState: "unknown",
      editorState: "save_submitted",
      finalStatus: "processing_after_save",
      summary: "done",
      timestamps: {
        startedAt: "2026-04-21T00:00:00.000Z",
        finishedAt: "2026-04-21T00:01:00.000Z",
      },
    });

    db.saveVideoResult(runId, {
      videoId: "bbb222",
      publicCheckStatus: "incomplete",
      publicSignals: [],
      studioPath: "direct_editor",
      badgeState: "unknown",
      editorState: "not_available",
      finalStatus: "automation_error",
      summary: "retry me",
      timestamps: {
        startedAt: "2026-04-21T00:01:00.000Z",
        finishedAt: "2026-04-21T00:02:00.000Z",
      },
    });

    assert.deepEqual(db.getLatestRun()?.requestedVideoIds, ["aaa111", "bbb222", "ccc333"]);
    assert.deepEqual(
      db.getVideoResults(runId).map((result) => result.videoId),
      ["aaa111", "bbb222"],
    );
  } finally {
    db.close();
  }
});

test("Persistence records and renders explicit run outcomes", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "youtube-hdr-run-outcomes-"));
  const dbPath = path.join(tempDir, "youtube-hdr.sqlite");
  const db = await Persistence.open(dbPath);

  const completedRunId = db.createRun({
    startedAt: "2026-08-29T00:00:00.000Z",
    channelId: "auto",
    videoCount: 0,
    headless: true,
    requestedVideoIds: [],
  });
  db.finishRun(completedRunId, "2026-08-29T00:01:00.000Z");

  const failedRunId = db.createRun({
    startedAt: "2026-08-29T00:02:00.000Z",
    channelId: "auto",
    videoCount: 1,
    headless: true,
    requestedVideoIds: ["abc123"],
  });
  db.failRun(failedRunId, "2026-08-29T00:03:00.000Z", "browser target crashed");

  const interruptedRunId = db.createRun({
    startedAt: "2026-08-29T00:04:00.000Z",
    channelId: "auto",
    videoCount: 1,
    headless: true,
    requestedVideoIds: ["def456"],
  });
  assert.equal(db.finishInterruptedRuns("2026-08-29T00:05:00.000Z"), 1);

  assert.equal(db.getRun(completedRunId)?.status, "completed");
  assert.equal(db.getRun(failedRunId)?.status, "failed");
  assert.equal(db.getRun(failedRunId)?.errorSummary, "browser target crashed");
  assert.equal(db.getRun(interruptedRunId)?.status, "interrupted");
  db.close();

  const status = await renderStatus(dbPath, false);
  assert.match(status, /status=failed/);
  assert.match(status, /run_error=browser target crashed/);
  assert.match(status, /status=interrupted/);
});

test("Persistence acquires, updates, preserves, and clears submission holds", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "youtube-hdr-hold-"));
  const dbPath = path.join(tempDir, "youtube-hdr.sqlite");
  let db = await Persistence.open(dbPath);

  assert.equal(db.getSubmissionHold("abc123"), null);
  assert.equal(db.tryAcquireSubmissionHold({
    videoId: "abc123",
    reason: "submission_started",
    heldAt: "2026-08-14T00:00:00.000Z",
    sourceRunId: 10,
  }), true);
  assert.equal(db.tryAcquireSubmissionHold({
    videoId: "abc123",
    reason: "submission_started",
    heldAt: "2026-08-14T00:00:01.000Z",
    sourceRunId: 11,
  }), false);

  assert.equal(db.recordSubmissionHoldOutcome({
    videoId: "abc123",
    reason: "identity_verification_required",
    heldAt: "2026-08-14T00:01:00.000Z",
    sourceRunId: 10,
  }), true);
  assert.deepEqual(db.getSubmissionHold("abc123"), {
    videoId: "abc123",
    reason: "identity_verification_required",
    firstHeldAt: "2026-08-14T00:00:00.000Z",
    updatedAt: "2026-08-14T00:01:00.000Z",
    sourceRunId: 10,
  });
  assert.deepEqual(db.getIdentityVerificationHold(), db.getSubmissionHold("abc123"));

  db.close();
  db = await Persistence.open(dbPath);
  assert.equal(db.getSubmissionHolds().length, 1);
  assert.equal(db.clearSubmissionHoldOwnedByRun("abc123", 10), true);
  assert.equal(db.getSubmissionHold("abc123"), null);
  assert.equal(db.getIdentityVerificationHold(), null);
  db.close();
});

test("Persistence lets only one manual retry cross the submission boundary", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "youtube-hdr-retry-claim-"));
  const dbPath = path.join(tempDir, "youtube-hdr.sqlite");
  const db = await Persistence.open(dbPath);

  const sourceRunId = db.createRun({
    startedAt: "2026-08-14T00:00:00.000Z",
    channelId: "auto",
    videoCount: 1,
    headless: true,
    requestedVideoIds: ["abc123"],
  });
  db.finishRun(sourceRunId, "2026-08-14T00:01:00.000Z");
  assert.equal(db.tryAcquireSubmissionHold({
    videoId: "abc123",
    reason: "save_outcome_unknown",
    heldAt: "2026-08-14T00:00:30.000Z",
    sourceRunId,
  }), true);
  const previousHold = db.getSubmissionHold("abc123")!;
  const firstRetryRunId = db.createRun({
    startedAt: "2026-08-14T00:02:00.000Z",
    channelId: "auto",
    videoCount: 1,
    headless: false,
    requestedVideoIds: ["abc123"],
  });
  const secondRetryRunId = db.createRun({
    startedAt: "2026-08-14T00:03:00.000Z",
    channelId: "auto",
    videoCount: 1,
    headless: false,
    requestedVideoIds: ["abc123"],
  });

  assert.equal(db.tryStartHeldSubmissionRetry({
    previousHold,
    startedAt: "2026-08-14T00:02:30.000Z",
    runId: firstRetryRunId,
  }), true);
  assert.equal(db.tryStartHeldSubmissionRetry({
    previousHold,
    startedAt: "2026-08-14T00:02:31.000Z",
    runId: secondRetryRunId,
  }), false);
  assert.equal(db.getSubmissionHold("abc123")?.reason, "submission_started");
  assert.equal(db.getSubmissionHold("abc123")?.sourceRunId, firstRetryRunId);

  assert.equal(db.restoreSubmissionRetry({
    previousHold,
    retryRunId: firstRetryRunId,
  }), true);
  assert.deepEqual(db.getSubmissionHold("abc123"), previousHold);
  db.close();
});

test("Persistence refuses to retry a hold owned by an unfinished run", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "youtube-hdr-active-hold-"));
  const dbPath = path.join(tempDir, "youtube-hdr.sqlite");
  const db = await Persistence.open(dbPath);

  const sourceRunId = db.createRun({
    startedAt: "2026-08-14T00:00:00.000Z",
    channelId: "auto",
    videoCount: 1,
    headless: true,
    requestedVideoIds: ["abc123"],
  });
  assert.equal(db.tryAcquireSubmissionHold({
    videoId: "abc123",
    reason: "submission_started",
    heldAt: "2026-08-14T00:00:30.000Z",
    sourceRunId,
  }), true);
  const previousHold = db.getSubmissionHold("abc123")!;
  const retryRunId = db.createRun({
    startedAt: "2026-08-14T00:02:00.000Z",
    channelId: "auto",
    videoCount: 1,
    headless: false,
    requestedVideoIds: ["abc123"],
  });

  assert.equal(db.tryStartHeldSubmissionRetry({
    previousHold,
    startedAt: "2026-08-14T00:02:00.000Z",
    runId: retryRunId,
  }), false);
  assert.deepEqual(db.getSubmissionHold("abc123"), previousHold);
  db.close();
});

test("an interrupted identity recovery keeps the account gate across database restarts", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "youtube-hdr-identity-recovery-"));
  const dbPath = path.join(tempDir, "youtube-hdr.sqlite");
  let db = await Persistence.open(dbPath);
  const sourceRunId = db.createRun({
    startedAt: "2026-11-10T00:00:00.000Z", channelId: "auto", videoCount: 1,
    headless: true, requestedVideoIds: ["abc123"],
  });
  db.tryAcquireSubmissionHold({
    videoId: "abc123", reason: "identity_save_rejected", sourceRunId,
    heldAt: "2026-11-10T00:00:30.000Z",
  });
  db.finishRun(sourceRunId, "2026-11-10T00:01:00.000Z");
  const previousHold = db.getIdentityVerificationHold()!;
  const retryRunId = db.createRun({
    startedAt: "2026-11-10T00:10:00.000Z", channelId: "auto", videoCount: 1,
    headless: true, requestedVideoIds: ["abc123"],
  });
  assert.equal(db.tryStartHeldSubmissionRetry({
    previousHold, runId: retryRunId, startedAt: "2026-11-10T00:10:30.000Z",
  }), true);
  assert.equal(db.getIdentityVerificationHold()?.reason, "identity_recovery_started");
  assert.equal(db.recordSubmissionHoldOutcome({
    videoId: "abc123", reason: "identity_save_rejected", sourceRunId,
    heldAt: "2026-11-10T00:10:40.000Z",
  }), false, "stale rejection must not authorize another retry");
  db.close();

  db = await Persistence.open(dbPath);
  try {
    db.finishInterruptedRuns("2026-11-10T00:20:00.000Z");
    assert.equal(db.getRun(retryRunId)?.status, "interrupted");
    assert.equal(db.getIdentityVerificationHold()?.reason, "identity_recovery_started");
    assert.equal(db.getIdentityVerificationHold()?.sourceRunId, retryRunId);
    assert.equal(db.restoreSubmissionRetry({ previousHold, retryRunId: sourceRunId }), false);
    assert.equal(db.clearSubmissionHoldOwnedByRun("abc123", sourceRunId), false);
  } finally {
    db.close();
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test("Persistence recovers interrupted runs before creating a retry run", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "youtube-hdr-recovery-"));
  const dbPath = path.join(tempDir, "youtube-hdr.sqlite");
  const db = await Persistence.open(dbPath);

  const completedRunId = db.createRun({
    startedAt: "2026-08-14T00:00:00.000Z",
    channelId: "auto",
    videoCount: 1,
    headless: true,
    requestedVideoIds: ["done"],
  });
  db.finishRun(completedRunId, "2026-08-14T00:01:00.000Z");
  const interruptedRunId = db.createRun({
    startedAt: "2026-08-14T00:02:00.000Z",
    channelId: "auto",
    videoCount: 1,
    headless: true,
    requestedVideoIds: ["abc123"],
  });
  assert.equal(db.tryAcquireSubmissionHold({
    videoId: "abc123",
    reason: "submission_started",
    heldAt: "2026-08-14T00:02:30.000Z",
    sourceRunId: interruptedRunId,
  }), true);
  const previousHold = db.getSubmissionHold("abc123")!;

  assert.equal(db.finishInterruptedRuns("2026-08-14T00:03:00.000Z"), 1);
  assert.equal(db.getRun(completedRunId)?.finishedAt, "2026-08-14T00:01:00.000Z");
  assert.equal(db.getRun(interruptedRunId)?.finishedAt, "2026-08-14T00:03:00.000Z");

  const retryRunId = db.createRun({
    startedAt: "2026-08-14T00:04:00.000Z",
    channelId: "auto",
    videoCount: 1,
    headless: false,
    requestedVideoIds: ["abc123"],
  });
  assert.equal(db.tryStartHeldSubmissionRetry({
    previousHold,
    startedAt: "2026-08-14T00:04:30.000Z",
    runId: retryRunId,
  }), true);
  assert.equal(db.getRun(retryRunId)?.finishedAt, null);
  db.close();
});

test("Persistence never lets stale observers or outcomes mutate a newer hold owner", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "youtube-hdr-hold-owner-"));
  const dbPath = path.join(tempDir, "youtube-hdr.sqlite");
  const db = await Persistence.open(dbPath);

  const oldRunId = db.createRun({
    startedAt: "2026-08-14T00:00:00.000Z",
    channelId: "auto",
    videoCount: 1,
    headless: true,
    requestedVideoIds: ["abc123"],
  });
  db.finishRun(oldRunId, "2026-08-14T00:01:00.000Z");
  assert.equal(db.tryAcquireSubmissionHold({
    videoId: "abc123",
    reason: "save_outcome_unknown",
    heldAt: "2026-08-14T00:00:30.000Z",
    sourceRunId: oldRunId,
  }), true);
  const staleSnapshot = db.getSubmissionHold("abc123")!;
  assert.equal(db.clearFinishedSubmissionHoldIfMatches(staleSnapshot), true);

  const newRunId = db.createRun({
    startedAt: "2026-08-14T00:02:00.000Z",
    channelId: "auto",
    videoCount: 1,
    headless: false,
    requestedVideoIds: ["abc123"],
  });
  assert.equal(db.tryAcquireSubmissionHold({
    videoId: "abc123",
    reason: "submission_started",
    heldAt: "2026-08-14T00:02:30.000Z",
    sourceRunId: newRunId,
  }), true);
  const newOwner = db.getSubmissionHold("abc123")!;

  assert.equal(db.clearFinishedSubmissionHoldIfMatches(staleSnapshot), false);
  assert.equal(db.clearSubmissionHoldOwnedByRun("abc123", oldRunId), false);
  assert.equal(db.recordSubmissionHoldOutcome({
    videoId: "abc123",
    reason: "save_outcome_unknown",
    heldAt: "2026-08-14T00:03:00.000Z",
    sourceRunId: oldRunId,
  }), false);
  assert.deepEqual(db.getSubmissionHold("abc123"), newOwner);

  assert.equal(db.recordSubmissionHoldOutcome({
    videoId: "abc123",
    reason: "identity_verification_required",
    heldAt: "2026-08-14T00:03:30.000Z",
    sourceRunId: newRunId,
  }), true);
  assert.deepEqual(db.getSubmissionHold("abc123"), {
    ...newOwner,
    reason: "identity_verification_required",
    updatedAt: "2026-08-14T00:03:30.000Z",
  });
  assert.equal(
    db.clearFinishedSubmissionHoldIfMatches(db.getSubmissionHold("abc123")!),
    false,
  );
  assert.equal(db.clearSubmissionHoldOwnedByRun("abc123", newRunId), true);
  db.close();
});

test("Persistence backfills unresolved legacy submissions until a later decisive result", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "youtube-hdr-hold-migration-"));
  const dbPath = path.join(tempDir, "youtube-hdr.sqlite");
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      channel_id TEXT NOT NULL,
      video_count INTEGER NOT NULL,
      headless INTEGER NOT NULL,
      requested_video_ids_json TEXT NOT NULL DEFAULT '[]'
    );
    CREATE TABLE video_results (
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
      PRIMARY KEY (run_id, video_id)
    );
    INSERT INTO runs VALUES
      (1, '2026-08-14T00:00:00.000Z', '2026-08-14T00:01:00.000Z', 'auto', 4, 1, '[]'),
      (2, '2026-08-14T00:10:00.000Z', '2026-08-14T00:11:00.000Z', 'auto', 4, 1, '[]'),
      (3, '2026-08-14T00:20:00.000Z', '2026-08-14T00:23:00.000Z', 'auto', 2, 1, '[]'),
      (4, '2026-08-14T00:20:30.000Z', '2026-08-14T00:22:00.000Z', 'auto', 1, 1, '[]'),
      (5, '2026-08-14T00:23:00.000Z', '2026-08-14T00:24:00.000Z', 'auto', 1, 1, '[]');
    INSERT INTO video_results VALUES
      (1, 'held', 'no_hdr', '[]', 'direct_editor', 'unknown', 'save_submitted_unverified', 'save_submitted_unverified', 'unknown', '2026-08-14T00:00:00.000Z', '2026-08-14T00:00:10.000Z'),
      (2, 'held', 'no_hdr', '[]', 'direct_editor', 'unknown', 'save_submitted_unverified', 'save_submitted_unverified', 'unknown', '2026-08-14T00:10:00.000Z', '2026-08-14T00:10:10.000Z'),
      (1, 'resolved', 'no_hdr', '[]', 'direct_editor', 'unknown', 'save_submitted_unverified', 'save_submitted_unverified', 'unknown', '2026-08-14T00:00:00.000Z', '2026-08-14T00:00:20.000Z'),
      (2, 'resolved', 'no_hdr', '[]', 'direct_editor', 'unknown', 'not_entered', 'processing_pending_edits', 'processing', '2026-08-14T00:10:00.000Z', '2026-08-14T00:10:20.000Z'),
      (1, 'carried', 'no_hdr', '[]', 'direct_editor', 'unknown', 'save_submitted_unverified', 'save_submitted_unverified', 'unknown', '2026-08-14T00:00:00.000Z', '2026-08-14T00:00:30.000Z'),
      (2, 'carried', 'no_hdr', '[]', 'direct_editor', 'unknown', 'not_available', 'studio_not_available', 'inconclusive', '2026-08-14T00:10:00.000Z', '2026-08-14T00:10:30.000Z'),
      (3, 'overlap', 'no_hdr', '[]', 'direct_editor', 'unknown', 'save_submitted_unverified', 'save_submitted_unverified', 'unknown', '2026-08-14T00:20:00.000Z', '2026-08-14T00:23:00.000Z'),
      (4, 'overlap', 'no_hdr', '[]', 'direct_editor', 'unknown', 'not_entered', 'processing_pending_edits', 'processing', '2026-08-14T00:20:30.000Z', '2026-08-14T00:22:00.000Z'),
      (3, 'tied', 'no_hdr', '[]', 'direct_editor', 'unknown', 'save_submitted_unverified', 'save_submitted_unverified', 'unknown', '2026-08-14T00:20:00.000Z', '2026-08-14T00:23:00.000Z'),
      (5, 'tied', 'no_hdr', '[]', 'direct_editor', 'unknown', 'not_entered', 'processing_pending_edits', 'processing', '2026-08-14T00:23:00.000Z', '2026-08-14T00:24:00.000Z');
  `);
  legacy.close();

  let db = await Persistence.open(dbPath);
  assert.equal(db.getRun(1)?.status, "failed");
  assert.equal(
    db.getRun(1)?.errorSummary,
    "Legacy run ended before every requested video produced a result.",
  );
  assert.equal(db.getRun(3)?.status, "completed");
  assert.deepEqual(
    db.getSubmissionHolds().map((hold) => hold.videoId).sort(),
    ["carried", "held", "overlap", "tied"],
  );
  assert.equal(db.clearFinishedSubmissionHoldIfMatches(db.getSubmissionHold("held")!), true);
  assert.equal(db.clearFinishedSubmissionHoldIfMatches(db.getSubmissionHold("carried")!), true);
  assert.equal(db.clearFinishedSubmissionHoldIfMatches(db.getSubmissionHold("overlap")!), true);
  assert.equal(db.clearFinishedSubmissionHoldIfMatches(db.getSubmissionHold("tied")!), true);
  db.close();

  db = await Persistence.open(dbPath);
  assert.deepEqual(db.getSubmissionHolds(), []);
  db.close();
});
