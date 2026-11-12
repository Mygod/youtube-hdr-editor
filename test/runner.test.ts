import test from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Persistence } from "../src/persistence.ts";
import { runBatch } from "../src/runner.ts";
import { StudioSession } from "../src/studioWorker.ts";
import type { RunConfig, StudioResult, StudioRunOptions, StudioRunPolicy } from "../src/types.ts";

test("identity verification retries reject browser engines without interactive Chrome recovery", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "youtube-hdr-identity-retry-"));
  const dbPath = path.join(tempDir, "youtube-hdr.sqlite");
  const db = await Persistence.open(dbPath);
  const sourceRunId = db.createRun({
    startedAt: "2026-08-21T00:00:00.000Z",
    channelId: "auto",
    videoCount: 1,
    headless: true,
    requestedVideoIds: ["abc123"],
  });
  db.finishRun(sourceRunId, "2026-08-21T00:01:00.000Z");
  assert.equal(db.tryAcquireSubmissionHold({
    videoId: "abc123",
    reason: "identity_verification_required",
    heldAt: "2026-08-21T00:00:30.000Z",
    sourceRunId,
  }), true);
  db.close();

  await assert.rejects(
    runBatch({
      videoIds: ["abc123"],
      browserName: "firefox",
      browserExecutablePath: "/usr/bin/firefox",
      profileDir: path.join(tempDir, "profile"),
      dbPath,
      headless: false,
      timeoutMs: 1_000,
      retryUnverified: true,
    }),
    /require visible Google Chrome/,
  );

  const reopened = await Persistence.open(dbPath);
  assert.equal(reopened.getRuns().length, 1);
  assert.equal(reopened.getSubmissionHold("abc123")?.reason, "identity_verification_required");
  reopened.close();
});

test("runBatch marks a created run failed when the batch aborts", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "youtube-hdr-failed-run-"));
  const dbPath = path.join(tempDir, "youtube-hdr.sqlite");
  const originalPath = process.env.PATH;

  process.env.PATH = "";
  try {
    await assert.rejects(
      runBatch({
        videoIds: ["abc123"],
        browserName: "chromium",
        browserExecutablePath: "/usr/bin/google-chrome",
        profileDir: path.join(tempDir, "profile"),
        dbPath,
        headless: true,
        timeoutMs: 1_000,
        retryUnverified: false,
      }),
      /spawn yt-dlp ENOENT/,
    );
  } finally {
    if (originalPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = originalPath;
    }
  }

  const db = await Persistence.open(dbPath);
  const run = db.getLatestRun();
  assert.equal(run?.status, "failed");
  assert.match(run?.errorSummary ?? "", /spawn yt-dlp ENOENT/);
  db.close();
});

async function batchFixture(context: TestContext): Promise<RunConfig> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "youtube-hdr-auto-recovery-"));
  await fs.writeFile(path.join(tempDir, "yt-dlp"), '#!/bin/sh\nprintf \'{"formats":[{"vcodec":"vp9","height":1080}]}\\n\'\n', { mode: 0o755 });
  const originalPath = process.env.PATH;
  process.env.PATH = tempDir;
  context.after(async () => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    await fs.rm(tempDir, { recursive: true, force: true });
  });
  return {
    videoIds: ["abc123", "def456"], browserName: "chromium", browserExecutablePath: "/usr/bin/google-chrome",
    profileDir: path.join(tempDir, "profile"), dbPath: path.join(tempDir, "youtube-hdr.sqlite"),
    headless: true, timeoutMs: 1_000, retryUnverified: false,
  };
}

for (const scenario of [
  { name: "confirmed identity rejection", finalStatus: "studio_identity_verification_required", evidence: true, recover: true, reason: "identity_save_rejected" },
  { name: "identity prompt without rejection evidence", finalStatus: "studio_identity_verification_required", evidence: false, recover: false, reason: "identity_verification_required" },
  { name: "legacy identity prompt", finalStatus: "studio_identity_verification_required", evidence: undefined, recover: false, reason: "identity_verification_required" },
  { name: "ambiguous save", finalStatus: "submission_outcome_unknown", evidence: true, recover: false, reason: "save_outcome_unknown" },
] as const) {
  test(`scheduled recovery handles ${scenario.name}`, async (context) => {
    const config = await batchFixture(context);
    let batch = 0;
    const policies: string[][] = [[], []];
    let attempts = 0;
    context.mock.method(StudioSession, "open", async (options: StudioRunOptions) => {
      assert.equal(options.headless, true);
      assert.equal(options.requireUserLaunchedBrowser, false);
      return {
        run: async (videoId: string, policy: StudioRunPolicy): Promise<StudioResult> => {
          policies[batch].push(policy.mode);
          if (policy.mode === "submit") {
            assert.equal(policy.beginSubmission(), true);
            if (videoId === "abc123") attempts++;
          }
          return {
            studioPath: "direct_editor", badgeState: "unknown", editorState: "not_entered",
            finalStatus: policy.mode === "observe_only" ? "submission_suppressed" :
              videoId === "abc123" && batch === 0 ? scenario.finalStatus : "processing_after_save",
            identitySaveRejected: scenario.evidence, summary: "fixture", diagnostics: [],
          };
        },
        close: async () => {},
      } as unknown as StudioSession;
    });
    const first = await runBatch(config);
    let db = await Persistence.open(config.dbPath);
    assert.equal(db.getRun(first.runId)?.status, "completed");
    assert.equal(db.getSubmissionHold("abc123")?.reason, scenario.reason);
    assert.equal(attempts, 1, "no retry in the original batch");
    db.close();

    batch++;
    const second = await runBatch(config);
    db = await Persistence.open(config.dbPath);
    try {
      assert.equal(db.getRun(second.runId)?.status, "completed");
      assert.equal(db.getSubmissionHold("abc123") === null, scenario.recover);
      assert.equal(attempts, scenario.recover ? 2 : 1);
      assert.deepEqual(policies[0], ["submit", scenario.reason === "save_outcome_unknown" ? "submit" : "observe_only"]);
      assert.deepEqual(policies[1], scenario.recover ? ["submit", "submit"] :
        ["observe_only", scenario.reason === "save_outcome_unknown" ? "submit" : "observe_only"]);
    } finally { db.close(); }
  });
}

test("repeated authentication rejections permit only one attempt per batch and keep the account held", async (context) => {
  const config = await batchFixture(context);
  // Even duplicate input cannot cause an immediate retry of this batch's rejection.
  config.videoIds = ["abc123", "abc123", "def456"];
  let attempts = 0;
  context.mock.method(StudioSession, "open", async (options: StudioRunOptions) => {
    assert.equal(options.headless, true);
    return {
      run: async (_videoId: string, policy: StudioRunPolicy): Promise<StudioResult> => {
        if (policy.mode === "submit") {
          assert.equal(policy.beginSubmission(), true);
          attempts++;
        }
        return {
          studioPath: "direct_editor", badgeState: "unknown", editorState: "identity_verification_required",
          finalStatus: policy.mode === "submit" ? "studio_identity_verification_required" : "submission_suppressed",
          identitySaveRejected: true, summary: "fixture", diagnostics: [],
        };
      },
      close: async () => {},
    } as unknown as StudioSession;
  });
  for (let batch = 1; batch <= 3; batch++) {
    const result = await runBatch(config);
    assert.equal(attempts, batch);
    const db = await Persistence.open(config.dbPath);
    try {
      assert.equal(db.getIdentityVerificationHold()?.reason, "identity_save_rejected");
      assert.equal(db.getIdentityVerificationHold()?.sourceRunId, result.runId);
      assert.equal(db.getSubmissionHold("def456"), null);
    } finally { db.close(); }
  }
});

for (const failure of ["unknown_response", "worker_crash", "cleanup_failure"] as const) {
  test(`automatic recovery preserves the account hold after ${failure}`, async (context) => {
    const config = await batchFixture(context);
    let batch = 0;
    let attempts = 0;
    context.mock.method(StudioSession, "open", async () => ({
      run: async (_videoId: string, policy: StudioRunPolicy): Promise<StudioResult> => {
        if (policy.mode === "submit") {
          assert.notEqual(batch, 2, "uncertain recovery must not submit again");
          assert.equal(policy.beginSubmission(), true);
          attempts++;
          if (batch === 1 && failure === "worker_crash") throw new Error("fixture worker crash");
        }
        return {
          studioPath: "direct_editor", badgeState: "unknown", editorState: "not_entered",
          finalStatus: policy.mode === "observe_only" ? "submission_suppressed" :
            batch === 1 && failure === "unknown_response" ? "submission_outcome_unknown" : "studio_identity_verification_required",
          identitySaveRejected: true, summary: "fixture", diagnostics: [],
        };
      },
      close: async () => {
        if (batch === 1 && failure === "cleanup_failure") throw new Error("fixture cleanup failure");
      },
    }) as unknown as StudioSession);
    await runBatch(config);
    batch++;
    if (failure === "unknown_response") await runBatch(config);
    else await assert.rejects(runBatch(config), /fixture (worker crash|cleanup failure)/);
    const db = await Persistence.open(config.dbPath);
    try {
      assert.equal(db.getIdentityVerificationHold()?.reason, "identity_recovery_started");
      assert.equal(db.getSubmissionHold("def456"), null);
    } finally { db.close(); }
    batch++;
    await runBatch(config);
    assert.equal(attempts, 2);
  });
}

test("a preparation failure preserves a proven rejection for the next scheduled recovery", async (context) => {
  const config = await batchFixture(context);
  let batch = 0;
  let attempts = 0;
  context.mock.method(StudioSession, "open", async () => ({
    run: async (_videoId: string, policy: StudioRunPolicy): Promise<StudioResult> => {
      if (policy.mode === "submit" && batch !== 1) {
        assert.equal(policy.beginSubmission(), true);
        attempts++;
      }
      return {
        studioPath: "direct_editor", badgeState: "unknown", editorState: "not_entered",
        finalStatus: policy.mode === "observe_only" ? "submission_suppressed" : batch === 0 ?
          "studio_identity_verification_required" : batch === 1 ? "studio_not_available" : "processing_after_save",
        identitySaveRejected: true, summary: "fixture", diagnostics: [],
      };
    },
    close: async () => {},
  }) as unknown as StudioSession);
  await runBatch(config);
  batch++;
  await runBatch(config);
  const db = await Persistence.open(config.dbPath);
  assert.equal(db.getIdentityVerificationHold()?.reason, "identity_save_rejected");
  db.close();
  batch++;
  await runBatch(config);
  assert.equal(attempts, 3, "one initial rejection, one recovery, one newly unblocked video");
});
