import path from "node:path";
import { ensureDir } from "./fs-utils.ts";
import { Persistence } from "./persistence.ts";
import { runPublicCheck } from "./publicCheck.ts";
import { RunLock } from "./runLock.ts";
import { StudioSession } from "./studioWorker.ts";
import type { RunConfig, StudioRunPolicy, SubmissionHold, VideoResult } from "./types.ts";

export async function runBatch(config: RunConfig): Promise<{
  runId: number;
  results: VideoResult[];
}> {
  await ensureDir(path.dirname(config.dbPath));
  if (config.profileDir) {
    await ensureDir(config.profileDir);
  }
  if (config.diagnosticsDir) {
    await ensureDir(config.diagnosticsDir);
  }

  const runLock = await RunLock.acquire(config.dbPath);
  let db: Persistence;
  try {
    db = await Persistence.open(runLock.databasePath);
  } catch (error) {
    runLock.release();
    throw error;
  }
  let runId: number | undefined;
  let retryHold: SubmissionHold | null = null;
  const results: VideoResult[] = [];
  let studioSession: StudioSession | null = null;
  try {
    db.finishInterruptedRuns(new Date().toISOString());
    if (config.retryUnverified) {
      if (config.videoIds.length !== 1) {
        throw new Error("An unverified submission retry requires exactly one video.");
      }
      if (config.headless) {
        throw new Error("An unverified submission retry requires a visible browser.");
      }
      retryHold = db.getSubmissionHold(config.videoIds[0]);
      if (!retryHold || !db.getRun(retryHold.sourceRunId)?.finishedAt) {
        throw new Error(
          `Video ${config.videoIds[0]} does not have a finished submission hold to retry.`,
        );
      }
      const identityHold = db.getIdentityVerificationHold();
      if (identityHold && retryHold.videoId !== identityHold.videoId) {
        throw new Error(
          `Account identity verification is held by video ${identityHold.videoId}; recover that hold before retrying ${retryHold.videoId}.`,
        );
      }
      if (
        retryHold.reason === "identity_verification_required" &&
        (config.browserName !== "chromium" || !config.browserConnectUrl)
      ) {
        throw new Error(
          "Identity-verification retries require attaching to a visible, user-launched Google Chrome. Start Chrome with --remote-debugging-port=9222, the configured --user-data-dir, --password-store=basic, and --use-mock-keychain; then pass --browser-connect-url http://127.0.0.1:9222.",
        );
      }
    }

    const startedAt = new Date().toISOString();
    runId = db.createRun({
      startedAt,
      channelId: config.channelId ?? "auto",
      videoCount: config.videoIds.length,
      headless: config.headless,
      requestedVideoIds: config.videoIds,
    });
    const activeRunId = runId;

    for (const videoId of config.videoIds) {
      const videoStartedAt = new Date().toISOString();
      const publicResult = await runPublicCheck(videoId);
      const existingHold = db.getSubmissionHold(videoId);
      const submissionBlock = existingHold ?? db.getIdentityVerificationHold();

      let result: VideoResult;
      if (publicResult.status === "hdr_present") {
        result = {
          videoId,
          publicCheckStatus: publicResult.status,
          publicSignals: publicResult.signals,
          studioPath: "skipped",
          badgeState: "unknown",
          editorState: "not_entered",
          finalStatus: "hdr_present_public",
          summary: publicResult.summary,
          timestamps: {
            startedAt: videoStartedAt,
            finishedAt: new Date().toISOString(),
          },
        };
      } else {
        studioSession ??= await StudioSession.open({
          channelId: config.channelId,
          browserName: config.browserName,
          browserExecutablePath: config.browserExecutablePath,
          profileDir: config.profileDir,
          browserConnectUrl: config.browserConnectUrl,
          headless: config.headless,
          timeoutMs: config.timeoutMs,
          diagnosticsDir: config.diagnosticsDir,
          requireUserLaunchedBrowser: retryHold?.reason === "identity_verification_required",
        });
        let acquiredSubmissionHold = false;
        let submissionStartedByRun = false;
        let policy: StudioRunPolicy;
        if (config.retryUnverified) {
          policy = {
            mode: "submit",
            beginSubmission: () => {
              submissionStartedByRun = db.tryStartHeldSubmissionRetry({
                previousHold: retryHold!,
                startedAt: new Date().toISOString(),
                runId: activeRunId,
              });
              return submissionStartedByRun;
            },
          };
        } else if (submissionBlock) {
          policy = {
            mode: "observe_only",
            holdReason: submissionBlock.reason,
            heldVideoId: submissionBlock.videoId,
          };
        } else {
          policy = {
            mode: "submit",
            beginSubmission: () => {
              const heldAt = new Date().toISOString();
              acquiredSubmissionHold = db.tryAcquireSubmissionHold({
                videoId,
                reason: "submission_started",
                heldAt,
                sourceRunId: activeRunId,
              });
              submissionStartedByRun = acquiredSubmissionHold;
              return acquiredSubmissionHold;
            },
          };
        }
        const studioResult = await studioSession.run(videoId, policy);
        result = {
          videoId,
          publicCheckStatus: publicResult.status,
          publicSignals: publicResult.signals,
          studioPath: studioResult.studioPath,
          badgeState: studioResult.badgeState,
          editorState: studioResult.editorState,
          finalStatus: studioResult.finalStatus,
          summary: `${publicResult.summary} ${studioResult.summary}`.trim(),
          timestamps: {
            startedAt: videoStartedAt,
            finishedAt: new Date().toISOString(),
          },
        };

        db.saveVideoResult(activeRunId, result);
        results.push(result);

        if (
          result.finalStatus === "processing_pending_edits" ||
          result.finalStatus === "processing_after_save" ||
          result.finalStatus === "hdr_present_studio"
        ) {
          if (submissionStartedByRun) {
            db.clearSubmissionHoldOwnedByRun(videoId, activeRunId);
          } else if (existingHold) {
            db.clearFinishedSubmissionHoldIfMatches(existingHold);
          }
        } else if (result.finalStatus === "studio_identity_verification_required") {
          db.recordSubmissionHoldOutcome({
            videoId,
            reason: "identity_verification_required",
            heldAt: result.timestamps.finishedAt,
            sourceRunId: activeRunId,
          });
        } else if (result.finalStatus === "submission_outcome_unknown") {
          db.recordSubmissionHoldOutcome({
            videoId,
            reason: "save_outcome_unknown",
            heldAt: result.timestamps.finishedAt,
            sourceRunId: activeRunId,
          });
        } else if (result.finalStatus === "studio_save_rejected") {
          if (submissionStartedByRun) {
            db.clearSubmissionHoldOwnedByRun(videoId, activeRunId);
          }
        } else if (result.finalStatus === "studio_confirmation_failed") {
          if (retryHold) {
            db.restoreSubmissionRetry({
              previousHold: retryHold,
              retryRunId: activeRunId,
            });
          } else if (acquiredSubmissionHold) {
            db.clearSubmissionHoldOwnedByRun(videoId, activeRunId);
          }
        }
        continue;
      }

      db.saveVideoResult(activeRunId, result);
      results.push(result);
      if (existingHold) {
        db.clearFinishedSubmissionHoldIfMatches(existingHold);
      }
    }

    return { runId: activeRunId, results };
  } finally {
    try {
      if (runId !== undefined) {
        db.finishRun(runId, new Date().toISOString());
      }
    } finally {
      try {
        await studioSession?.close();
      } finally {
        try {
          db.close();
        } finally {
          runLock.release();
        }
      }
    }
  }
}
