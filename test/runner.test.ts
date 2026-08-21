import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Persistence } from "../src/persistence.ts";
import { runBatch } from "../src/runner.ts";

test("identity verification retries require an attached user-launched browser", async () => {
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
      browserName: "chromium",
      browserExecutablePath: "/usr/bin/google-chrome",
      profileDir: path.join(tempDir, "profile"),
      dbPath,
      headless: false,
      timeoutMs: 1_000,
      retryUnverified: true,
    }),
    /require attaching to a visible, user-launched Google Chrome/,
  );

  const reopened = await Persistence.open(dbPath);
  assert.equal(reopened.getRuns().length, 1);
  assert.equal(reopened.getSubmissionHold("abc123")?.reason, "identity_verification_required");
  reopened.close();
});
