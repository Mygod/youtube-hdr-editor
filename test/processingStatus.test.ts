import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import type { Page } from "playwright-core";
import { discoverBrowserExecutable } from "../src/browserPreferences.ts";
import {
  classifyProcessingStatus,
  describeProcessingStatus,
  PROCESSING_STATUS_PATH,
  trackProcessingStatus,
} from "../src/processingStatus.ts";

test("classifies Studio processing statuses conservatively", () => {
  assert.equal(classifyProcessingStatus("VIDEO_PROCESSING_STATUS_PROCESSING"), "busy");
  assert.equal(classifyProcessingStatus("VIDEO_PROCESSING_STATUS_PROCESSING_NON_PRIMARY_ASSETS"), "busy");
  for (const idle of ["EDITED", "UNEDITED", "READY", "REVERTED", "FAILED"]) {
    assert.equal(classifyProcessingStatus(`VIDEO_PROCESSING_STATUS_${idle}`), "idle");
  }
  assert.equal(classifyProcessingStatus("VIDEO_PROCESSING_STATUS_UNKNOWN"), "unrecognized");
  assert.equal(classifyProcessingStatus("VIDEO_PROCESSING_STATUS_SOMETHING_NEW"), "unrecognized");
  assert.equal(classifyProcessingStatus(undefined), "unrecognized");
  assert.equal(describeProcessingStatus(null), "status=none");
});

type StatusReply = { status?: number; body: unknown };

async function prepareStudio(page: Page, replies: Map<string, StatusReply>) {
  await page.route("**/*", async (route) => {
    const request = route.request();
    if (new URL(request.url()).pathname === PROCESSING_STATUS_PATH) {
      const videoId = (request.postDataJSON() as { encryptedVideoId: string }).encryptedVideoId;
      const reply = replies.get(videoId) ?? { body: {} };
      await route.fulfill({ status: reply.status ?? 200, json: reply.body });
    } else {
      await route.fulfill({ contentType: "text/html", body: "<!doctype html><ytve-app></ytve-app>" });
    }
  });
  await page.goto("https://studio.youtube.com/fixture");
}

async function requestStatus(page: Page, videoId: string) {
  await page.evaluate(async ({ path, videoId }) => {
    await fetch(path, { method: "POST", body: JSON.stringify({ context: {}, encryptedVideoId: videoId }) });
  }, { path: PROCESSING_STATUS_PATH, videoId });
}

const executablePath = discoverBrowserExecutable("chromium");

test("processing status tracker with an isolated browser fixture", { skip: !executablePath }, async (context) => {
  const browser = await chromium.launch({ executablePath, headless: true });
  context.after(() => browser.close());

  await context.test("reports Studio's answer for the requested video only", async (t) => {
    const page = await browser.newPage();
    t.after(() => page.close());
    const tracker = trackProcessingStatus(page);
    assert.equal(trackProcessingStatus(page), tracker);
    await prepareStudio(page, new Map([
      ["idle1", { body: { videoProcessingStatus: "VIDEO_PROCESSING_STATUS_EDITED", lastPublishedEditVersion: "21" } }],
      ["busy1", { body: { videoProcessingStatus: "VIDEO_PROCESSING_STATUS_PROCESSING" } }],
    ]));
    tracker.reset("idle1");
    tracker.reset("busy1");
    const pending = tracker.waitForStatus("idle1", 2_000);
    await requestStatus(page, "busy1");
    await requestStatus(page, "idle1");
    const idle = await pending;
    assert.equal(idle?.status, "VIDEO_PROCESSING_STATUS_EDITED");
    assert.equal(idle?.lastPublishedEditVersion, "21");
    assert.equal(describeProcessingStatus(idle), "status=VIDEO_PROCESSING_STATUS_EDITED version=21");
    const busy = await tracker.waitForStatus("busy1", 1_000);
    assert.equal(busy?.status, "VIDEO_PROCESSING_STATUS_PROCESSING");
    assert.equal(busy?.lastPublishedEditVersion, undefined);
    assert.equal(await tracker.waitForStatus("never-requested", 100), null);
  });

  await context.test("ignores answers to requests made before a reset", async (t) => {
    const page = await browser.newPage();
    t.after(() => page.close());
    const tracker = trackProcessingStatus(page);
    const replies = new Map<string, StatusReply>([
      ["video", { body: { videoProcessingStatus: "VIDEO_PROCESSING_STATUS_EDITED", lastPublishedEditVersion: "4" } }],
    ]);
    await prepareStudio(page, replies);
    tracker.reset("video");
    await requestStatus(page, "video");
    assert.equal((await tracker.waitForStatus("video", 1_000))?.status, "VIDEO_PROCESSING_STATUS_EDITED");

    tracker.reset("video");
    assert.equal(await tracker.waitForStatus("video", 150), null);
    replies.set("video", { body: { videoProcessingStatus: "VIDEO_PROCESSING_STATUS_PROCESSING" } });
    await requestStatus(page, "video");
    assert.equal((await tracker.waitForStatus("video", 1_000))?.status, "VIDEO_PROCESSING_STATUS_PROCESSING");
  });

  await context.test("ignores failed and malformed answers", async (t) => {
    const page = await browser.newPage();
    t.after(() => page.close());
    const tracker = trackProcessingStatus(page);
    await prepareStudio(page, new Map<string, StatusReply>([
      ["http-error", { status: 500, body: { videoProcessingStatus: "VIDEO_PROCESSING_STATUS_EDITED" } }],
      ["no-status", { body: { lastPublishedEditVersion: "3" } }],
      ["numeric", { body: { videoProcessingStatus: 7 } }],
    ]));
    for (const videoId of ["http-error", "no-status", "numeric"]) {
      tracker.reset(videoId);
      await requestStatus(page, videoId);
      assert.equal(await tracker.waitForStatus(videoId, 200), null, videoId);
    }
  });
});
