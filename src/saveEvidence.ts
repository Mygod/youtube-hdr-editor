import type { Page, Request } from "playwright-core";

type RequestEvidence = "identity_rejected" | "identity_challenge" | "non_editing" | "unknown";

/** Proves authentication blocked a save; missing processing signals alone never permit a retry. */
export class SaveEvidence {
  readonly #page: Page;
  readonly #requests = new Map<Request, Promise<RequestEvidence>>();
  readonly #onRequest: (request: Request) => void;

  constructor(page: Page, videoId: string) {
    this.#page = page;
    this.#onRequest = (request) => {
      if (["GET", "HEAD", "OPTIONS"].includes(request.method())) return;
      const url = new URL(request.url());
      this.#requests.set(request, (async (): Promise<RequestEvidence> => {
        try {
          if (url.origin !== "https://studio.youtube.com" || request.method() !== "POST") {
            return "unknown";
          }
          // These are Studio's attestation and telemetry calls, not video mutations.
          // Keep this list narrow: an unrecognized POST disables automatic recovery,
          // including a future edit endpoint that this version does not understand.
          if (["/youtubei/v1/ars/esr", "/youtubei/v1/ars/grst", "/youtubei/v1/att/get",
               "/youtubei/v1/att/log", "/youtubei/v1/log_event"].includes(url.pathname)) {
            return "non_editing";
          }
          if (url.pathname !== "/youtubei/v1/video_editor/edit_video" &&
              url.pathname !== "/youtubei/v1/security/get_web_reauth_url") {
            return "unknown";
          }
          const response = await request.response();
          if (!response?.ok()) return "unknown";
          const body = await response.json();
          if (url.pathname === "/youtubei/v1/security/get_web_reauth_url") {
            return typeof body?.webReauthUrl === "string" && body.webReauthUrl.length > 0 ?
              "identity_challenge" : "unknown";
          }
          if (request.postDataJSON()?.externalVideoId !== videoId) return "unknown";
          // Studio's request client retries this exact protocol rejection after authentication.
          return body?.responseContext?.webResponseContextExtensionData?.challenge?.type ===
            "CHALLENGE_PROMPT_TYPE_AUTHENTICATE" ? "identity_rejected" : "unknown";
        } catch {
          // A failed request or unreadable response is inconclusive, not permission to resubmit.
          return "unknown";
        }
      })());
    };
    page.on("request", this.#onRequest);
  }

  async closePageAndConfirmIdentityRejection(): Promise<boolean> {
    // Closing the originating page cancels Studio's own pending authentication/retry flow.
    // Keep observing until close completes so a concurrent second request cannot be missed.
    await this.#page.close();
    const evidence = await Promise.all(this.#requests.values());
    return !evidence.includes("unknown") &&
      evidence.some((item) => item === "identity_rejected" || item === "identity_challenge");
  }

  dispose(): void {
    this.#page.off("request", this.#onRequest);
  }
}
