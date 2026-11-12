import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { discoverBrowserExecutable } from "../src/browserPreferences.ts";
import { RecoveryBrowser } from "../src/recoveryBrowser.ts";
import { SaveEvidence } from "../src/saveEvidence.ts";

const executablePath = discoverBrowserExecutable("chromium");

test("recovery Chrome permits interactive authentication and flushes its profile before handoff", {
  skip: !executablePath || process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY,
}, async () => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), "youtube-hdr-recovery-browser-"));
  try {
    const recovery = await RecoveryBrowser.open(executablePath!, profile);
    try {
      const context = recovery.browser.contexts()[0];
      const page = context.pages()[0];
      assert.equal(await page.evaluate(() => navigator.webdriver), false);
      await context.addCookies([{ name: "recovery-test", value: "preserved", domain: "example.invalid", path: "/", expires: Date.now() / 1000 + 3600 }]);
    } finally {
      await recovery.close();
    }
    const scheduled = await chromium.launchPersistentContext(profile, { executablePath, headless: true });
    try {
      assert.equal((await scheduled.cookies("https://example.invalid")).find((cookie) => cookie.name === "recovery-test")?.value, "preserved");
    } finally {
      await scheduled.close();
    }
  } finally {
    await fs.rm(profile, { recursive: true, force: true });
  }
});

test("save evidence recognizes a real Playwright request and response before closing the source page", {
  skip: !executablePath,
}, async () => {
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage();
    await page.route("**/*", async (route) => {
      if (route.request().method() === "POST") {
        await route.fulfill({ json: { responseContext: { webResponseContextExtensionData: { challenge: { type: "CHALLENGE_PROMPT_TYPE_AUTHENTICATE" } } } } });
      } else {
        await route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Offline save fixture</title>" });
      }
    });
    await page.goto("https://studio.youtube.com/fixture");
    const evidence = new SaveEvidence(page, "abc123");
    try {
      await page.evaluate(async () => {
        const response = await fetch("/youtubei/v1/video_editor/edit_video", { method: "POST", body: JSON.stringify({ externalVideoId: "abc123" }) });
        await response.json();
      });
      assert.equal(await evidence.closePageAndConfirmIdentityRejection(), true);
      assert.equal(page.isClosed(), true);
    } finally {
      evidence.dispose();
    }
  } finally {
    await browser.close();
  }
});
