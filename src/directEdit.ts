import type { JSHandle, Page } from "playwright-core";

interface EditResponse {
  executionStatus?: string;
  error?: unknown;
  responseContext?: { webResponseContextExtensionData?: { challenge?: { type?: string } } };
}

interface EditRequest {
  path: string;
  httpMethod: "POST";
  methodId: string;
  body: Record<string, unknown>;
}

interface RequestService {
  makeRequest(request: EditRequest): Promise<EditResponse | undefined>;
}

interface EditorController {
  videoId: string;
  lastPublishedEditVersion?: string;
  plugins: Array<{ fillEditVideoRequest?: (body: Record<string, unknown>) => void }>;
  videoEditorService: {
    baseContextFactory(): unknown;
    videoEditorApi: {
      gapiVersion: string;
      $apiClient: { requestService: RequestService & { innerTubeRequestService: RequestService } };
    };
  };
}

interface PublishedEdits {
  status?: string;
  data?: { isOriginal?: unknown; videoEdit?: unknown };
}

/** Legacy Polymer ytve-control-bar, replaced around 2026-12-15. */
interface PublishedEditsController {
  fetchedLastPublishedEdits?: PublishedEdits;
}

/** ytve-app's entity cache, keyed by entity type and then by video ID. */
interface EditorEntityCache {
  entitiesWithoutMask?: Record<string, Record<string, PublishedEdits | undefined> | undefined>;
}

interface DirectAttempt {
  request: EditRequest;
  send: RequestService["makeRequest"];
  preflight: "pending" | "ready" | "failed";
  response: EditResponse | undefined;
  transportError?: string;
  finished: boolean;
}

export type DirectEditOutcome =
  | { state: "accepted" }
  | { state: "identity_rejected" }
  | { state: "submission_suppressed" }
  | { state: "unavailable" | "unknown"; summary: string };

/** Owns one prepared save. The authentication preflight cannot send or retry that save. */
export async function submitDirectEdit(
  page: Page,
  videoId: string,
  options: { beginSubmission: () => boolean; timeoutMs: number; identityDialogSelector: string },
): Promise<DirectEditOutcome> {
  let attempt: JSHandle<DirectAttempt> | undefined;
  let submissionStarted = false;
  try {
    attempt = await page.evaluateHandle((expectedVideoId): DirectAttempt => {
      const appElement = document.querySelector("ytve-app") as
        (HTMLElement & { polymerController?: EditorController; entityCache?: EditorEntityCache }) | null;
      const app = appElement?.polymerController;
      if (!app || app.videoId !== expectedVideoId || !Array.isArray(app.plugins)) {
        throw new Error("Studio's prepared editor is unavailable.");
      }
      const baseVersion = app.lastPublishedEditVersion;
      if (baseVersion === undefined) {
        // A never-edited video has no version. Omitting it is only safe once Studio's
        // loaded published state confirms the original, or a stale editor could
        // overwrite earlier trims without the server's version check. Every source
        // Studio exposes must agree, and at least one must be present.
        const sources = [
          (document.querySelector("ytve-control-bar") as
            (HTMLElement & { polymerController?: PublishedEditsController }) | null)
            ?.polymerController?.fetchedLastPublishedEdits,
          appElement?.entityCache?.entitiesWithoutMask?.["#VideoLastPublishedEdits"]?.[expectedVideoId],
        ].filter((published) => published !== undefined);
        if (sources.length === 0 || !sources.every((published) => published.status === "SUCCESS" &&
            published.data?.isOriginal === true && published.data.videoEdit === undefined)) {
          throw new Error("Studio's edit version is unavailable and the video is not confirmed unedited.");
        }
      } else if (typeof baseVersion !== "string" || !baseVersion) {
        throw new Error("Studio's edit version is malformed.");
      }
      const body: Record<string, unknown> = {};
      for (const plugin of app.plugins) plugin.fillEditVideoRequest?.(body);
      const videoEdit = body.videoEdit as Record<string, unknown> | undefined;
      if (Object.keys(body).length !== 1 || !videoEdit ||
          Object.keys(videoEdit).length !== 1 || !videoEdit.trimEdit) {
        throw new Error("Studio did not prepare an isolated trim request.");
      }
      const service = app.videoEditorService;
      const secure = service.videoEditorApi.$apiClient.requestService;
      const inner = secure.innerTubeRequestService;
      if (typeof service.videoEditorApi.gapiVersion !== "string" || !service.videoEditorApi.gapiVersion ||
          typeof secure.makeRequest !== "function" || typeof inner?.makeRequest !== "function") {
        throw new Error("Studio's direct request client is unavailable.");
      }
      const request: EditRequest = {
        path: `/${service.videoEditorApi.gapiVersion}/video_editor/edit_video`,
        httpMethod: "POST",
        methodId: "youtubei.video_editor.edit_video",
        body: { ...body, externalVideoId: expectedVideoId, ...(baseVersion === undefined ? {} : { baseVersion }),
          context: service.baseContextFactory() },
      };
      const state: DirectAttempt = {
        request, send: inner.makeRequest.bind(inner), preflight: "pending", response: undefined, finished: false,
      };
      // Retain Studio's silent reauthentication, including fresh proof tokens, without
      // changing its shared client. Even a later completed prompt cannot send an edit.
      const preflightClient = Object.create(secure) as typeof secure;
      preflightClient.innerTubeRequestService = {
        makeRequest: async (prepared) => {
          if (prepared !== request) throw new Error("Unexpected preflight request.");
          state.preflight = "ready";
          return undefined;
        },
      };
      preflightClient.makeRequest(request).catch(() => { state.preflight = "failed"; });
      return state;
    }, videoId);

    await page.waitForFunction(({ state, selector }) => {
      const dialog = document.querySelector(selector);
      return state.preflight !== "pending" || Boolean(dialog?.getClientRects().length &&
        getComputedStyle(dialog).visibility !== "hidden");
    }, { state: attempt, selector: options.identityDialogSelector }, { timeout: options.timeoutMs })
      .then((handle) => handle.dispose());
    if (await attempt.evaluate((state) => state.preflight === "failed")) {
      return { state: "unavailable", summary: "Studio's authentication preflight failed before any edit was sent." };
    }
    if (!options.beginSubmission()) return { state: "submission_suppressed" };
    submissionStarted = true;
    await attempt.evaluate((state) => {
      // One call only: the lower-level client has no authentication retry wrapper.
      state.send(structuredClone(state.request)).then(
        (response) => { state.response = response; state.finished = true; },
        (error) => {
          state.transportError = String(error instanceof Error ? error.message : error).slice(0, 300);
          state.finished = true;
        },
      );
    });
    await page.waitForFunction((state) => state.finished, attempt, { timeout: options.timeoutMs })
      .then((handle) => handle.dispose());
    return await attempt.evaluate((state): DirectEditOutcome => {
      const response = state.response;
      const challenge = response?.responseContext?.webResponseContextExtensionData?.challenge;
      if (!response?.error && challenge?.type === "CHALLENGE_PROMPT_TYPE_AUTHENTICATE" &&
          response?.executionStatus === undefined) {
        return { state: "identity_rejected" };
      }
      if (!response?.error && !challenge && ["EDIT_EXECUTION_STATUS_SCHEDULED", "EDIT_EXECUTION_STATUS_DONE"]
        .includes(response?.executionStatus ?? "")) {
        return { state: "accepted" };
      }
      // Keep what YouTube actually returned, so an ambiguous outcome can be diagnosed later.
      const detail = state.transportError !== undefined ? `transport error: ${state.transportError}` :
        response === undefined ? "no response body" : [
          `executionStatus=${response.executionStatus ?? "none"}`,
          ...(challenge?.type ? [`challenge=${challenge.type}`] : []),
          ...(response.error !== undefined ? [`error=${JSON.stringify(response.error).slice(0, 300)}`] : []),
        ].join(" ");
      return {
        state: "unknown",
        summary: `The direct edit request did not return a definitive outcome (${detail}); retries are held.`,
      };
    });
  } catch (error) {
    return {
      state: submissionStarted ? "unknown" : "unavailable",
      summary: `${submissionStarted ? "Direct save outcome is unknown" : "Direct save preparation failed"}: ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    await attempt?.dispose();
  }
}
