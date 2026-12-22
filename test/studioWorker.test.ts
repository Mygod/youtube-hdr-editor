import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import type { Locator, Page } from "playwright-core";
import { discoverBrowserExecutable } from "../src/browserPreferences.ts";
import {
  buildStudioEditorUrl,
  CHROMIUM_IGNORED_DEFAULT_ARGS,
  classifyPostSaveSignals,
  hasYouTubeSignInPrompt,
  isSignInRequiredUrl,
  maybeCaptureDiagnostics,
  POST_SAVE_PROCESSING_STABILITY_MS,
  STUDIO_CLEAN_EDITOR_RESET_SELECTOR,
  STUDIO_IDENTITY_VERIFICATION_DIALOG_SELECTOR,
  STUDIO_OPERATIONAL_ERROR_DIALOG_SELECTOR,
  STUDIO_PROCESSING_SIGNAL_SELECTORS,
  STUDIO_SAVE_DIALOG_SELECTOR,
  STUDIO_SAVE_REJECTED_BANNER_SELECTOR,
  waitForPostSaveOutcome,
  waitForSaveEnabled,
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

test("keeps Chromium sync disabled and shared memory off general temp storage", () => {
  assert.deepEqual(
    CHROMIUM_IGNORED_DEFAULT_ARGS,
    ["--disable-sync", "--disable-dev-shm-usage"],
  );
});

test("diagnostic capture remains best effort when the page has crashed", async () => {
  const diagnosticsDir = await fs.mkdtemp(path.join(os.tmpdir(), "youtube-hdr-diagnostics-"));
  let locator: Locator;
  locator = {
    count: async () => 0,
    evaluateAll: async () => [],
    first: () => locator,
    innerText: async () => "",
  } as unknown as Locator;
  const page = {
    content: async () => {
      throw new Error("Target crashed");
    },
    locator: () => locator,
  } as unknown as Page;
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...values: unknown[]) => warnings.push(values.map(String).join(" "));

  try {
    assert.deepEqual(
      await maybeCaptureDiagnostics(
        page,
        "abc123",
        {
          browserName: "chromium",
          headless: true,
          timeoutMs: 1_000,
          diagnosticsDir,
        },
        "error",
      ),
      [],
    );
  } finally {
    console.warn = originalWarn;
  }

  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /diagnostic_capture_failed label=error: Target crashed/);
});

test("scopes save and identity dialogs to their owning Studio components", () => {
  assert.equal(
    STUDIO_SAVE_DIALOG_SELECTOR,
    "ytve-save-dialog tp-yt-paper-dialog:not([aria-hidden='true'])",
  );
  assert.equal(
    STUDIO_IDENTITY_VERIFICATION_DIALOG_SELECTOR,
    "ytcp-auth-confirmation-dialog tp-yt-paper-dialog:not([aria-hidden='true'])",
  );
  assert.equal(
    STUDIO_CLEAN_EDITOR_RESET_SELECTOR,
    "ytve-app.ready[active-plugin-id='ENTRYPOINT']:not([is-processing]) #entrypoint-trim-row",
  );
  assert.equal(
    STUDIO_OPERATIONAL_ERROR_DIALOG_SELECTOR,
    "ytcp-permanent-operational-error-manager tp-yt-paper-dialog:not([aria-hidden='true'])",
  );
  assert.equal(
    STUDIO_SAVE_REJECTED_BANNER_SELECTOR,
    "ytcp-top-banner[banner-location='VIDEO_EDITOR'] ytcp-banner.warning.opened",
  );
});

test("post-save classification gives identity and processing evidence priority", () => {
  assert.equal(classifyPostSaveSignals({
    identityVerificationRequired: true,
    processing: true,
    saveRejected: true,
    operationalError: true,
    cleanEditorReset: true,
  }), "identity_verification_required");
  assert.equal(classifyPostSaveSignals({
    identityVerificationRequired: false,
    processing: true,
    saveRejected: true,
    operationalError: true,
    cleanEditorReset: true,
  }), "processing");
});

test("post-save classification holds operational errors, reset, and unknown outcomes", () => {
  assert.equal(classifyPostSaveSignals({
    identityVerificationRequired: false,
    processing: false,
    saveRejected: true,
    operationalError: false,
    cleanEditorReset: false,
  }), "save_rejected");
  assert.equal(classifyPostSaveSignals({
    identityVerificationRequired: false,
    processing: false,
    saveRejected: false,
    operationalError: true,
    cleanEditorReset: true,
  }), "operational_error");
  assert.equal(classifyPostSaveSignals({
    identityVerificationRequired: false,
    processing: false,
    saveRejected: false,
    operationalError: false,
    cleanEditorReset: true,
  }), "editor_reset");
  assert.equal(classifyPostSaveSignals({
    identityVerificationRequired: false,
    processing: false,
    saveRejected: false,
    operationalError: false,
    cleanEditorReset: false,
  }), "outcome_unknown");
});

const chromiumExecutable = discoverBrowserExecutable("chromium");

test("post-save observation rejects transient processing and accepts stable evidence", {
  skip: chromiumExecutable ? false : "No Chromium executable is available",
}, async (context) => {
  const browser = await chromium.launch({
    executablePath: chromiumExecutable,
    headless: true,
    args: ["--no-sandbox"],
  }).catch((error) => {
    context.skip(`Chromium cannot launch in this environment: ${String(error)}`);
    return null;
  });
  if (!browser) {
    return;
  }
  const page = await browser.newPage();

  try {
    await page.setContent('<ytve-app active-plugin-id="TRIM"></ytve-app>');
    const transientOutcome = waitForPostSaveOutcome(page, 2_000);
    await page.evaluate(() => {
      const app = document.querySelector("ytve-app")!;
      window.setTimeout(() => {
        const progress = document.createElement("ytve-editing-progress");
        progress.style.cssText = "display:block;width:100px;height:20px";
        app.append(progress);
      }, 20);
      window.setTimeout(() => app.querySelector("ytve-editing-progress")?.remove(), 120);
      window.setTimeout(() => {
        app.classList.add("ready");
        app.setAttribute("active-plugin-id", "ENTRYPOINT");
        const trimRow = document.createElement("div");
        trimRow.id = "entrypoint-trim-row";
        trimRow.style.cssText = "display:block;width:100px;height:20px";
        app.append(trimRow);
      }, 200);
    });
    assert.equal(await transientOutcome, "editor_reset");

    await page.setContent('<ytve-app active-plugin-id="TRIM"></ytve-app>');
    const stableOutcome = waitForPostSaveOutcome(
      page,
      POST_SAVE_PROCESSING_STABILITY_MS + 1_000,
    );
    await page.evaluate(() => {
      window.setTimeout(() => {
        const progress = document.createElement("ytve-editing-progress");
        progress.style.cssText = "display:block;width:100px;height:20px";
        document.querySelector("ytve-app")!.append(progress);
      }, 20);
    });
    assert.equal(await stableOutcome, "processing");
  } finally {
    await browser.close();
  }
});

test("post-save observation detects identity verification over the save dialog", {
  skip: chromiumExecutable ? false : "No Chromium executable is available",
}, async (context) => {
  const browser = await chromium.launch({
    executablePath: chromiumExecutable,
    headless: true,
    args: ["--no-sandbox"],
  }).catch((error) => {
    context.skip(`Chromium cannot launch in this environment: ${String(error)}`);
    return null;
  });
  if (!browser) {
    return;
  }
  const page = await browser.newPage();

  try {
    await page.setContent(`
      <ytve-save-dialog>
        <tp-yt-paper-dialog style="display:block;width:100px;height:100px"></tp-yt-paper-dialog>
      </ytve-save-dialog>
      <ytcp-auth-confirmation-dialog>
        <tp-yt-paper-dialog style="display:block;width:100px;height:100px"></tp-yt-paper-dialog>
      </ytcp-auth-confirmation-dialog>
    `);
    assert.equal(await waitForPostSaveOutcome(page, 1_000), "identity_verification_required");
  } finally {
    await browser.close();
  }
});

test("post-save observation recognizes a structurally scoped video-editor warning", {
  skip: chromiumExecutable ? false : "No Chromium executable is available",
}, async (context) => {
  const browser = await chromium.launch({
    executablePath: chromiumExecutable,
    headless: true,
    args: ["--no-sandbox"],
  }).catch((error) => {
    context.skip(`Chromium cannot launch in this environment: ${String(error)}`);
    return null;
  });
  if (!browser) {
    return;
  }
  const page = await browser.newPage();

  try {
    await page.setContent(`
      <ytcp-top-banner banner-location="VIDEO_EDITOR">
        <ytcp-banner class="warning opened" style="display:block;width:500px;height:48px"></ytcp-banner>
      </ytcp-top-banner>
    `);
    assert.equal(await waitForPostSaveOutcome(page, 1_000), "save_rejected");

    await page.setContent(`
      <ytcp-top-banner banner-location="OTHER">
        <ytcp-banner class="warning opened" style="display:block;width:500px;height:48px"></ytcp-banner>
      </ytcp-top-banner>
    `);
    assert.equal(await waitForPostSaveOutcome(page, 50), "outcome_unknown");

    await page.setContent(`
      <ytcp-top-banner banner-location="VIDEO_EDITOR">
        <ytcp-banner class="info opened" style="display:block;width:500px;height:48px"></ytcp-banner>
      </ytcp-top-banner>
    `);
    assert.equal(await waitForPostSaveOutcome(page, 50), "outcome_unknown");
  } finally {
    await browser.close();
  }
});

test("save enablement recognizes legacy and class-only Studio save buttons", {
  skip: chromiumExecutable ? false : "No Chromium executable is available",
}, async (context) => {
  const browser = await chromium.launch({
    executablePath: chromiumExecutable,
    headless: true,
    args: ["--no-sandbox"],
  }).catch((error) => {
    context.skip(`Chromium cannot launch in this environment: ${String(error)}`);
    return null;
  });
  if (!browser) {
    return;
  }
  const page = await browser.newPage();
  const classOnlyMarkup = (disabled: "true" | "false") => `
    <ytve-control-bar><div id="save-buttons">
      <ytcp-button class="ytveControlBarDiscardButton" type="tonal" aria-disabled="false">
        <ytcp-button-shape><button aria-label="Discard" aria-disabled="false">Discard</button></ytcp-button-shape>
      </ytcp-button>
      <div class="ytveControlBarSaveContainer">
        <ytcp-button class="ytveControlBarSaveButton widgetsWizYtcpTooltipHost" type="filled" aria-disabled="${disabled}">
          <ytcp-button-shape><button aria-label="Save" aria-disabled="${disabled}">Save</button></ytcp-button-shape>
        </ytcp-button>
      </div>
    </div></ytve-control-bar>`;

  try {
    await page.setContent(`
      <ytve-control-bar>
        <ytcp-button id="save-button" aria-disabled="false"><button>Save</button></ytcp-button>
      </ytve-control-bar>
    `);
    assert.equal(await waitForSaveEnabled(page, 500), true);

    await page.setContent(classOnlyMarkup("false"));
    assert.equal(await waitForSaveEnabled(page, 500), true);

    await page.setContent(classOnlyMarkup("true"));
    assert.equal(await waitForSaveEnabled(page, 300), false);

    const pending = waitForSaveEnabled(page, 2_000);
    await page.evaluate(() => {
      window.setTimeout(() => {
        const host = document.querySelector("ytcp-button.ytveControlBarSaveButton")!;
        host.setAttribute("aria-disabled", "false");
        host.querySelector("button")!.setAttribute("aria-disabled", "false");
      }, 50);
    });
    assert.equal(await pending, true);

    await page.setContent('<div id="save-buttons"><ytcp-button class="ytveControlBarDiscardButton"></ytcp-button></div>');
    assert.equal(await waitForSaveEnabled(page, 300), false);
  } finally {
    await browser.close();
  }
});
