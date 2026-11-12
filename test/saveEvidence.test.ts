import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { SaveEvidence } from "../src/saveEvidence.ts";
import type { Page, Request } from "playwright-core";

const rejectedBody = {
  responseContext: {
    webResponseContextExtensionData: {
      challenge: { type: "CHALLENGE_PROMPT_TYPE_AUTHENTICATE" },
    },
  },
};

function request(body: unknown = rejectedBody, videoId = "abc123"): Request {
  return {
    url: () => "https://studio.youtube.com/youtubei/v1/video_editor/edit_video",
    method: () => "POST",
    postDataJSON: () => ({ externalVideoId: videoId }),
    response: async () => ({ ok: () => true, json: async () => body }),
  } as unknown as Request;
}

const challengeRequest = {
  ...request({ webReauthUrl: "https://accounts.google.com/fixture" }),
  url: () => "https://studio.youtube.com/youtubei/v1/security/get_web_reauth_url",
};
const unknownRequest = {
  ...request(),
  url: () => "https://studio.youtube.com/youtubei/v1/some_new_edit_endpoint",
};
const telemetryRequest = {
  ...request(),
  url: () => "https://studio.youtube.com/youtubei/v1/log_event",
};

for (const scenario of [
  { name: "no edit request", requests: [], expected: false },
  { name: "authentication before the edit is sent", requests: [challengeRequest, telemetryRequest], expected: true },
  { name: "authentication plus an unknown mutation", requests: [challengeRequest, unknownRequest], expected: false },
  { name: "an explicit rejection plus an unknown mutation", requests: [request(), unknownRequest], expected: false },
  { name: "telemetry without authentication evidence", requests: [telemetryRequest], expected: false },
  { name: "an explicit identity rejection", requests: [request()], expected: true },
  { name: "Studio's two rejected internal attempts", requests: [request(), request()], expected: true },
  { name: "a rejection followed by a success", requests: [request(), request({})], expected: false },
  { name: "an unrelated video's rejection", requests: [request(rejectedBody, "other")], expected: false },
  { name: "an unreadable response", requests: [request(null)], expected: false },
]) {
  test(`recovery evidence handles ${scenario.name}`, async () => {
    let closed = false;
    const page = Object.assign(new EventEmitter(), { close: async () => { closed = true; } });
    const evidence = new SaveEvidence(page as unknown as Page, "abc123");
    try {
      for (const item of scenario.requests) page.emit("request", item);
      assert.equal(await evidence.closePageAndConfirmIdentityRejection(), scenario.expected);
      assert.equal(closed, true);
    } finally {
      evidence.dispose();
    }
    assert.equal(page.listenerCount("request"), 0);
  });
}

test("an in-flight request that fails during page close prevents recovery", async () => {
  let finish: (value: null) => void;
  const pending = new Promise<null>((resolve) => { finish = resolve; });
  const page = Object.assign(new EventEmitter(), { close: async () => { finish(null); } });
  const evidence = new SaveEvidence(page as unknown as Page, "abc123");
  try {
    page.emit("request", request());
    page.emit("request", { ...request(), response: () => pending });
    assert.equal(await evidence.closePageAndConfirmIdentityRejection(), false);
  } finally {
    evidence.dispose();
  }
});

test("a second request starting during page close prevents recovery", async () => {
  const page = Object.assign(new EventEmitter(), {
    close: async () => { page.emit("request", request({})); },
  });
  const evidence = new SaveEvidence(page as unknown as Page, "abc123");
  try {
    page.emit("request", request());
    assert.equal(await evidence.closePageAndConfirmIdentityRejection(), false);
  } finally {
    evidence.dispose();
  }
});

test("page close failure cannot authorize recovery", async () => {
  const page = Object.assign(new EventEmitter(), {
    close: async () => { throw new Error("close failed"); },
  });
  const evidence = new SaveEvidence(page as unknown as Page, "abc123");
  try {
    page.emit("request", request());
    await assert.rejects(evidence.closePageAndConfirmIdentityRejection(), /close failed/);
  } finally {
    evidence.dispose();
  }
});
