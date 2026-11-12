import path from "node:path";
import { ensureDir } from "./fs-utils.ts";
import { Persistence } from "./persistence.ts";
import { runPublicCheck } from "./publicCheck.ts";
import { RunLock } from "./runLock.ts";
import { StudioSession } from "./studioWorker.ts";
import { isIdentityHoldReason } from "./types.ts";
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
  let runFailure: string | null = null;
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
        isIdentityHoldReason(retryHold.reason) &&
        config.browserName !== "chromium"
      ) {
        throw new Error(
          "Identity-verification retries require visible Google Chrome.",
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
      const identityHold = db.getIdentityVerificationHold();
      const submissionBlock = existingHold ?? identityHold;
      const automaticRetry = !config.retryUnverified && config.headless && config.browserName === "chromium" &&
        existingHold?.reason === "identity_save_rejected" && existingHold.sourceRunId !== activeRunId &&
        identityHold?.videoId === videoId;
      const heldRetry = config.retryUnverified ? retryHold : automaticRetry ? existingHold : null;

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
          requireUserLaunchedBrowser: Boolean(retryHold && isIdentityHoldReason(retryHold.reason)),
        });
        let acquiredSubmissionHold = false;
        let submissionStartedByRun = false;
        let policy: StudioRunPolicy;
        if (heldRetry) {
          if (automaticRetry) console.log(`${new Date().toISOString()} [studio:${videoId}] retrying_confirmed_identity_rejection`);
          policy = {
            mode: "submit",
            beginSubmission: () => {
              submissionStartedByRun = db.tryStartHeldSubmissionRetry({
                previousHold: heldRetry,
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
        if (studioResult.finalStatus === "studio_identity_verification_required") {
          // End this attempt and any pending preflight. A proven rejection may be
          // retried once on a later scheduled run, never in an immediate loop.
          await studioSession.close();
          studioSession = null;
        }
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
            reason: studioResult.identitySaveRejected ? "identity_save_rejected" : "identity_verification_required",
            heldAt: result.timestamps.finishedAt,
            sourceRunId: activeRunId,
          });
        } else if (result.finalStatus === "submission_outcome_unknown") {
          db.recordSubmissionHoldOutcome({
            videoId,
            reason: heldRetry && isIdentityHoldReason(heldRetry.reason) ? "identity_recovery_started" : "save_outcome_unknown",
            heldAt: result.timestamps.finishedAt,
            sourceRunId: activeRunId,
          });
        } else if (result.finalStatus === "studio_save_rejected") {
          if (submissionStartedByRun) {
            db.clearSubmissionHoldOwnedByRun(videoId, activeRunId);
          }
        } else if (result.finalStatus === "studio_confirmation_failed") {
          if (heldRetry) {
            db.restoreSubmissionRetry({
              previousHold: heldRetry,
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
  } catch (error) {
    runFailure = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    const batchBodySucceeded = runFailure === null;
    let closeError: unknown;
    try {
      await studioSession?.close();
    } catch (error) {
      closeError = error;
      const message = error instanceof Error ? error.message : String(error);
      if (batchBodySucceeded) {
        runFailure = `Studio session cleanup failed: ${message}`;
      } else {
        console.warn(`Studio session cleanup also failed: ${message}`);
      }
    }
    try {
      try {
        if (runId !== undefined) {
          const finishedAt = new Date().toISOString();
          if (runFailure === null) {
            db.finishRun(runId, finishedAt);
          } else {
            db.failRun(runId, finishedAt, runFailure);
          }
        }
      } finally {
        db.close();
      }
    } finally {
      runLock.release();
    }
    if (batchBodySucceeded && closeError !== undefined) {
      throw closeError;
    }
  }
}
