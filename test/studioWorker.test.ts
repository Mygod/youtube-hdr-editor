import test from "node:test";
import assert from "node:assert/strict";
import {
  buildStudioEditorUrl,
  CHROMIUM_IGNORED_DEFAULT_ARGS,
  hasYouTubeSignInPrompt,
  isSignInRequiredUrl,
  STUDIO_PROCESSING_SIGNAL_SELECTORS,
} from "../src/studioWorker.ts";

test("uses only structural Studio processing selectors", () => {
  assert.deepEqual(
    STUDIO_PROCESSING_SIGNAL_SELECTORS,
    [
      "ytve-app[is-processing]",
      "ytve-editing-progress",
      "ytcp-video-upload-progress-hover[progress-type='PROCESSING']",
      "ytve-control-bar tp-yt-paper-progress:not([hidden])",
    ],
  );
});

test("buildStudioEditorUrl carries YouTube Studio browser access approval", () => {
  assert.equal(
    buildStudioEditorUrl("abc123"),
    "https://studio.youtube.com/video/abc123/editor?approve_browser_access=true",
  );
});

test("detects Google sign-in URLs before waiting for editor controls", () => {
  assert.equal(
    isSignInRequiredUrl(
      "https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Fstudio.youtube.com%2Fvideo%2Fabc123%2Feditor",
    ),
    true,
  );
});

test("detects YouTube sign-in prompt body", () => {
  assert.equal(
    hasYouTubeSignInPrompt("Sign in\nto continue to YouTube\nEmail or phone\nForgot email?"),
    true,
  );
});

test("does not treat ordinary Studio page text as sign-in prompt", () => {
  assert.equal(
    hasYouTubeSignInPrompt("YouTube Studio Video details Editor Analytics Comments"),
    false,
  );
});

test("keeps unattended Chromium on Playwright's non-interactive keychain defaults", () => {
  assert.deepEqual(
    CHROMIUM_IGNORED_DEFAULT_ARGS,
    ["--disable-sync"],
  );
});
