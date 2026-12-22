import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import type { Page } from "playwright-core";
import { discoverBrowserExecutable } from "../src/browserPreferences.ts";
import { submitDirectEdit } from "../src/directEdit.ts";
import { STUDIO_IDENTITY_VERIFICATION_DIALOG_SELECTOR } from "../src/studioWorker.ts";

interface FixtureOptions {
  preflight?: "silent" | "prompt" | "failed" | "stalled";
  transport?: "response" | "failed" | "stalled";
  response?: Record<string, unknown>;
  editor?: "wrong_video" | "missing_version" | "unrelated_edit" | "original_video" | "missing_version_after_edits" |
    "unloaded_original" | "empty_version";
  /** Where Studio exposes the published edits: the current entity cache (default) or the legacy control bar. */
  published?: "entity_cache" | "control_bar" | "both" | "conflicting" | "other_video_entity";
}

interface FixtureRequest {
  path: string;
  httpMethod: string;
  body: Record<string, unknown>;
}

type FixtureWindow = Window & {
  fixture: {
    calls: number;
    preflightCompleted: boolean;
    completeAuthentication: () => void;
    sharedClientUnchanged: () => boolean;
  };
};

async function prepareEditor(page: Page, options: FixtureOptions = {}) {
  const requests: FixtureRequest[] = [];
  await page.route("**/*", async (route) => {
    const request = route.request();
    if (request.method() === "POST") {
      requests.push({ path: new URL(request.url()).pathname, httpMethod: request.method(), body: request.postDataJSON() });
      if (options.transport === "failed") await route.abort();
      else await route.fulfill({ json: options.response ?? { executionStatus: "EDIT_EXECUTION_STATUS_SCHEDULED" } });
    } else {
      await route.fulfill({ contentType: "text/html", body: "<!doctype html><ytve-app></ytve-app><ytve-control-bar></ytve-control-bar>" });
    }
  });
  await page.goto("https://studio.youtube.com/fixture");
  await page.evaluate((settings) => {
    const fixture = (window as FixtureWindow).fixture = {
      calls: 0,
      preflightCompleted: false,
      completeAuthentication: () => {},
      sharedClientUnchanged: () => secure.innerTubeRequestService === inner,
    };
    const inner = {
      async makeRequest(request: FixtureRequest) {
        if (this !== inner) throw new Error("Lost request client binding");
        fixture.calls++;
        if (settings.transport === "stalled") await new Promise(() => {});
        const response = await fetch(request.path, { method: request.httpMethod, body: JSON.stringify(request.body) });
        return await response.json();
      },
    };
    const secure = {
      innerTubeRequestService: inner,
      async makeRequest(request: FixtureRequest) {
        if (settings.preflight === "failed") throw new Error("Authentication unavailable");
        if (settings.preflight === "prompt" || settings.preflight === "stalled") {
          if (settings.preflight === "prompt") {
            document.body.insertAdjacentHTML("beforeend", '<ytcp-auth-confirmation-dialog><tp-yt-paper-dialog style="display:block;width:100px;height:100px"></tp-yt-paper-dialog></ytcp-auth-confirmation-dialog>');
          }
          await new Promise<void>((resolve) => { fixture.completeAuthentication = resolve; });
        }
        request.body.context = { proof: "fixture-fresh-proof" };
        const result = await this.innerTubeRequestService.makeRequest(request);
        fixture.preflightCompleted = true;
        return result;
      },
    };
    const original = { isOriginal: true, originalVideoDurationMs: 10_034,
      allRemainingSegments: [{ start: { millis: 0 }, end: { millis: 10_034 } }] };
    const edited = { isOriginal: false, originalVideoDurationMs: 10_034,
      videoEdit: { trimEdit: { videoSegments: [{ start: { millis: 17 }, end: { millis: 10_000 } }] } },
      allRemainingSegments: [{ start: { millis: 17 }, end: { millis: 10_000 } }] };
    const unversioned = ["missing_version", "original_video", "missing_version_after_edits", "unloaded_original"];
    const published = settings.editor === "missing_version" ? undefined : {
      status: settings.editor === "unloaded_original" ? "LOADING" : "SUCCESS",
      data: settings.editor === "original_video" || settings.editor === "unloaded_original" ? original : edited,
    };
    const source = settings.published ?? "entity_cache";
    if (source === "control_bar" || source === "both" || source === "conflicting") {
      Object.assign(document.querySelector("ytve-control-bar")!, { polymerController: {
        fetchedLastPublishedEdits: published,
      } });
    }
    if (source !== "control_bar") {
      Object.assign(document.querySelector("ytve-app")!, { entityCache: { entitiesWithoutMask: {
        "#VideoLastPublishedEdits": {
          [source === "other_video_entity" ? "other" : "abc123"]:
            source === "conflicting" ? { status: "SUCCESS", data: edited } : published,
        },
      } } });
    }
    Object.assign(document.querySelector("ytve-app")!, { polymerController: {
      videoId: settings.editor === "wrong_video" ? "other" : "abc123",
      lastPublishedEditVersion: unversioned.includes(settings.editor ?? "") ? undefined :
        settings.editor === "empty_version" ? "" : "4",
      plugins: [{ fillEditVideoRequest(body: Record<string, unknown>) {
        body.videoEdit = { trimEdit: { videoSegments: [{ start: { millis: 34 }, end: { millis: 10_000 } }] } };
        if (settings.editor === "unrelated_edit") body.audioEdit = {};
      } }],
      videoEditorService: {
        baseContextFactory: () => ({ client: "fixture" }),
        videoEditorApi: { gapiVersion: "youtubei/v1", $apiClient: { requestService: secure } },
      },
    } });
  }, options);
  return requests;
}

const executablePath = discoverBrowserExecutable("chromium");
const identityDialogSelector = STUDIO_IDENTITY_VERIFICATION_DIALOG_SELECTOR;
const challenge = { responseContext: { webResponseContextExtensionData: {
  challenge: { type: "CHALLENGE_PROMPT_TYPE_AUTHENTICATE" },
} } };

test("direct edit protocol with an isolated browser fixture", { skip: !executablePath }, async (context) => {
  const browser = await chromium.launch({ executablePath, headless: true });
  context.after(() => browser.close());

  await context.test("silent authentication prepares exactly one versioned trim after acquiring its hold", async (t) => {
    const page = await browser.newPage();
    t.after(() => page.close());
    const requests = await prepareEditor(page);
    let claims = 0;
    assert.deepEqual(await submitDirectEdit(page, "abc123", {
      timeoutMs: 1_000, identityDialogSelector,
      beginSubmission: () => { assert.equal(requests.length, 0); claims++; return true; },
    }), { state: "accepted" });
    assert.equal(claims, 1);
    assert.deepEqual(requests, [{
      path: "/youtubei/v1/video_editor/edit_video", httpMethod: "POST",
      body: {
        videoEdit: { trimEdit: { videoSegments: [{ start: { millis: 34 }, end: { millis: 10_000 } }] } },
        externalVideoId: "abc123", baseVersion: "4", context: { proof: "fixture-fresh-proof" },
      },
    }]);
    assert.equal(await page.evaluate(() => (window as FixtureWindow).fixture.sharedClientUnchanged()), true);
  });

  for (const published of ["entity_cache", "control_bar", "both"] as const) {
    await context.test(`a confirmed never-edited video sends one trim without a base version (${published})`, async (t) => {
      const page = await browser.newPage();
      t.after(() => page.close());
      const requests = await prepareEditor(page, { editor: "original_video", published });
      assert.deepEqual(await submitDirectEdit(page, "abc123", {
        timeoutMs: 1_000, identityDialogSelector, beginSubmission: () => true,
      }), { state: "accepted" });
      assert.deepEqual(requests, [{
        path: "/youtubei/v1/video_editor/edit_video", httpMethod: "POST",
        body: {
          videoEdit: { trimEdit: { videoSegments: [{ start: { millis: 34 }, end: { millis: 10_000 } }] } },
          externalVideoId: "abc123", context: { proof: "fixture-fresh-proof" },
        },
      }]);
    });
  }

  for (const allowSubmission of [true, false]) {
    await context.test(`delayed authentication cannot send an extra edit (hold acquired: ${allowSubmission})`, async (t) => {
      const page = await browser.newPage();
      t.after(() => page.close());
      const requests = await prepareEditor(page, { preflight: "prompt" });
      assert.deepEqual(await submitDirectEdit(page, "abc123", {
        timeoutMs: 1_000, identityDialogSelector, beginSubmission: () => allowSubmission,
      }), { state: allowSubmission ? "accepted" : "submission_suppressed" });
      await page.evaluate(() => (window as FixtureWindow).fixture.completeAuthentication());
      await page.waitForFunction(() => (window as FixtureWindow).fixture.preflightCompleted);
      assert.equal(requests.length, allowSubmission ? 1 : 0);
      assert.equal(await page.evaluate(() => (window as FixtureWindow).fixture.calls), requests.length);
      assert.equal(await page.evaluate(() => (window as FixtureWindow).fixture.sharedClientUnchanged()), true);
    });
  }

  for (const scenario of [
    { name: "explicit authentication rejection", response: challenge, expected: "identity_rejected" },
    { name: "challenge with contradictory acceptance", response: { ...challenge, executionStatus: "EDIT_EXECUTION_STATUS_SCHEDULED" }, expected: "unknown" },
    { name: "error with contradictory acceptance", response: { error: { code: 500 }, executionStatus: "EDIT_EXECUTION_STATUS_SCHEDULED" }, expected: "unknown",
      detail: 'executionStatus=EDIT_EXECUTION_STATUS_SCHEDULED error={"code":500}' },
    { name: "empty response", response: {}, expected: "unknown", detail: "executionStatus=none" },
    { name: "unrecognized execution status", response: { executionStatus: "FUTURE_STATUS" }, expected: "unknown",
      detail: "executionStatus=FUTURE_STATUS" },
    { name: "lost response", transport: "failed", expected: "unknown", detail: "transport error:" },
    { name: "response timeout", transport: "stalled", expected: "unknown" },
  ] as const) {
    await context.test(scenario.name, async (t) => {
      const page = await browser.newPage();
      t.after(() => page.close());
      await prepareEditor(page, scenario);
      let claims = 0;
      const result = await submitDirectEdit(page, "abc123", {
        timeoutMs: scenario.name === "response timeout" ? 100 : 1_000, identityDialogSelector,
        beginSubmission: () => { claims++; return true; },
      });
      assert.equal(result.state, scenario.expected);
      if ("detail" in scenario) {
        assert.ok("summary" in result && result.summary.includes(scenario.detail), JSON.stringify(result));
      }
      assert.equal(claims, 1);
      assert.equal(await page.evaluate(() => (window as FixtureWindow).fixture.calls), 1);
    });
  }

  for (const scenario of [
    { preflight: "failed" }, { preflight: "stalled" },
    { editor: "wrong_video" }, { editor: "missing_version" }, { editor: "unrelated_edit" },
    { editor: "missing_version_after_edits" }, { editor: "unloaded_original" }, { editor: "empty_version" },
    { editor: "missing_version", published: "control_bar" },
    { editor: "missing_version_after_edits", published: "control_bar" },
    { editor: "unloaded_original", published: "control_bar" },
    { editor: "original_video", published: "conflicting" },
    { editor: "original_video", published: "other_video_entity" },
  ] as const) {
    await context.test(`preparation failure sends nothing: ${JSON.stringify(scenario)}`, async (t) => {
      const page = await browser.newPage();
      t.after(() => page.close());
      const requests = await prepareEditor(page, scenario);
      // Count claims rather than throwing: submitDirectEdit catches errors, so a throwing
      // callback would also report "unavailable" and hide a preparation that wrongly succeeded.
      let claims = 0;
      const result = await submitDirectEdit(page, "abc123", {
        timeoutMs: "preflight" in scenario && scenario.preflight === "stalled" ? 100 : 1_000,
        identityDialogSelector, beginSubmission: () => { claims++; return false; },
      });
      assert.equal(result.state, "unavailable");
      assert.equal(claims, 0);
      assert.deepEqual(requests, []);
      // A preflight that completes after the timeout still cannot send the edit.
      if ("preflight" in scenario && scenario.preflight === "stalled") {
        await page.evaluate(() => (window as FixtureWindow).fixture.completeAuthentication());
        await page.waitForFunction(() => (window as FixtureWindow).fixture.preflightCompleted);
        assert.equal(await page.evaluate(() => (window as FixtureWindow).fixture.calls), 0);
      }
    });
  }
});
