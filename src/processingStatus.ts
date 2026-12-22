import type { Page, Request, Response } from "playwright-core";

/**
 * Studio's editor turns interactive seconds before it learns whether an earlier edit is
 * still processing: it sets ytve-app[is-processing] only after this request returns
 * (measured 0.5-3 s later on 2026-12-21). Reading the DOM alone therefore cannot prove
 * that a video is idle; this tracker records Studio's authoritative answer instead.
 */
export const PROCESSING_STATUS_PATH = "/youtubei/v1/video_editor/get_video_processing_status";

/** Statuses that mean no edit is in flight; Studio's own UI treats them as editable. */
const IDLE_STATUSES = new Set([
  "VIDEO_PROCESSING_STATUS_EDITED",
  "VIDEO_PROCESSING_STATUS_UNEDITED",
  "VIDEO_PROCESSING_STATUS_READY",
  "VIDEO_PROCESSING_STATUS_REVERTED",
  "VIDEO_PROCESSING_STATUS_FAILED",
]);

/**
 * Statuses that mean YouTube is still working on the last edit. NON_PRIMARY_ASSETS is
 * deliberately busy: a new trim restarts processing, which could discard secondary
 * renditions (such as higher resolutions or HDR) that are still being produced.
 */
const BUSY_STATUSES = new Set([
  "VIDEO_PROCESSING_STATUS_PROCESSING",
  "VIDEO_PROCESSING_STATUS_PROCESSING_NON_PRIMARY_ASSETS",
]);

export interface ProcessingStatusReport {
  videoId: string;
  status: string;
  lastPublishedEditVersion?: string;
  requestedAt: number;
}

export type ProcessingState = "busy" | "idle" | "unrecognized";

export function classifyProcessingStatus(status: string | undefined): ProcessingState {
  if (status && BUSY_STATUSES.has(status)) {
    return "busy";
  }
  if (status && IDLE_STATUSES.has(status)) {
    return "idle";
  }
  return "unrecognized";
}

export function describeProcessingStatus(report: ProcessingStatusReport | null): string {
  if (!report) {
    return "status=none";
  }
  return `status=${report.status} version=${report.lastPublishedEditVersion ?? "none"}`;
}

export class ProcessingStatusTracker {
  readonly #requestedAt = new WeakMap<Request, number>();
  readonly #reports: ProcessingStatusReport[] = [];
  readonly #notBefore = new Map<string, number>();

  constructor(page: Page) {
    page.on("request", (request) => {
      if (isProcessingStatusUrl(request.url())) {
        this.#requestedAt.set(request, Date.now());
      }
    });
    page.on("response", (response) => {
      if (isProcessingStatusUrl(response.url())) {
        void this.#record(response);
      }
    });
  }

  /** Ignore every answer to a request that started before now, e.g. before our own edit. */
  reset(videoId: string): void {
    this.#notBefore.set(videoId, Date.now());
  }

  latest(videoId: string): ProcessingStatusReport | null {
    const notBefore = this.#notBefore.get(videoId) ?? 0;
    for (let index = this.#reports.length - 1; index >= 0; index--) {
      const report = this.#reports[index];
      if (report.videoId === videoId && report.requestedAt >= notBefore) {
        return report;
      }
    }
    return null;
  }

  async waitForStatus(videoId: string, timeoutMs: number): Promise<ProcessingStatusReport | null> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const report = this.latest(videoId);
      if (report || Date.now() >= deadline) {
        return report;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  async #record(response: Response): Promise<void> {
    const request = response.request();
    const requestedAt = this.#requestedAt.get(request);
    if (requestedAt === undefined || !response.ok()) {
      return;
    }
    let videoId: unknown;
    let body: { videoProcessingStatus?: unknown; lastPublishedEditVersion?: unknown };
    try {
      videoId = (request.postDataJSON() as { encryptedVideoId?: unknown } | null)?.encryptedVideoId;
      body = await response.json();
    } catch {
      return;
    }
    if (typeof videoId !== "string" || typeof body?.videoProcessingStatus !== "string") {
      return;
    }
    this.#reports.push({
      videoId,
      status: body.videoProcessingStatus,
      lastPublishedEditVersion: typeof body.lastPublishedEditVersion === "string" ?
        body.lastPublishedEditVersion : undefined,
      requestedAt,
    });
  }
}

const trackers = new WeakMap<Page, ProcessingStatusTracker>();

/** The page's tracker. Attach it before navigating so the editor's first request is seen. */
export function trackProcessingStatus(page: Page): ProcessingStatusTracker {
  let tracker = trackers.get(page);
  if (!tracker) {
    tracker = new ProcessingStatusTracker(page);
    trackers.set(page, tracker);
  }
  return tracker;
}

function isProcessingStatusUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.origin === "https://studio.youtube.com" && parsed.pathname === PROCESSING_STATUS_PATH;
  } catch {
    return false;
  }
}
