import { Persistence } from "./persistence.ts";
import type { RunRecord, VideoResult } from "./types.ts";

export async function renderStatus(dbPath: string, latest: boolean): Promise<string> {
  const db = await Persistence.open(dbPath);
  try {
    const runs = db.getRuns(latest ? 1 : 10);
    const holds = db.getSubmissionHolds();
    if (runs.length === 0 && holds.length === 0) {
      return "No runs recorded yet.";
    }

    const blocks: string[] = [];
    if (holds.length > 0) {
      blocks.push([
        "Submission holds",
        ...holds.map(
          (hold) =>
            `  ${hold.videoId} reason=${hold.reason} since=${hold.firstHeldAt} updated=${hold.updatedAt} run=${hold.sourceRunId}`,
        ),
      ].join("\n"));
    }
    for (const run of runs) {
      blocks.push(renderRunBlock(run, db.getVideoResults(run.id)));
    }
    return blocks.join("\n\n");
  } finally {
    db.close();
  }
}

function renderRunBlock(run: RunRecord, videoResults: VideoResult[]): string {
  const header = [
    `Run #${run.id}`,
    `started=${run.startedAt}`,
    `finished=${run.finishedAt ?? "in_progress"}`,
    `status=${run.status}`,
    `channel=${run.channelId}`,
    `videos=${run.videoCount}`,
    `headless=${run.headless}`,
  ].join(" ");

  const lines = videoResults.map(
    (result) =>
      `  ${result.videoId} public=${result.publicCheckStatus} studio=${result.studioPath} badge=${result.badgeState} editor=${result.editorState} final=${result.finalStatus}`,
  );

  return [header, ...(run.errorSummary ? [`  run_error=${run.errorSummary}`] : []), ...lines].join("\n");
}
