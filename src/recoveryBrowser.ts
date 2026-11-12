import { once } from "node:events";
import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { CDP_WEBSOCKET_ENDPOINT_REGEX, launch } from "@puppeteer/browsers";
import type { Process } from "@puppeteer/browsers";
import getPort from "get-port";
import { chromium } from "playwright-core";
import type { Browser } from "playwright-core";

/** Owns only the Chrome process it launches; attaching must not apply WebDriver defaults. */
export class RecoveryBrowser {
  readonly browser: Browser;
  readonly #process: Process;

  private constructor(process: Process, browser: Browser) {
    this.#process = process;
    this.browser = browser;
  }

  static async open(executablePath: string, profileDir: string): Promise<RecoveryBrowser> {
    await access(executablePath, constants.X_OK);
    const port = await getPort({ host: "127.0.0.1" });
    const child = launch({
      executablePath,
      env: process.env,
      args: [
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${profileDir}`,
        "--password-store=basic",
        "--use-mock-keychain",
        "--no-first-run",
        "--no-default-browser-check",
        "about:blank",
      ],
    });
    try {
      // Use the endpoint emitted by this child, never an arbitrary pre-existing browser on the port.
      const endpoint = await child.waitForLineOutput(CDP_WEBSOCKET_ENDPOINT_REGEX, 30_000);
      const browser = await chromium.connectOverCDP(endpoint, { noDefaults: true });
      return new RecoveryBrowser(child, browser);
    } catch (error) {
      if (child.nodeProcess.pid) await child.close();
      else child.kill();
      throw error;
    }
  }

  async close(): Promise<void> {
    const child = this.#process.nodeProcess;
    try {
      if (child.exitCode === null && child.signalCode === null) {
        // Chrome must flush the shared login profile and exit before the next session opens it.
        await Promise.all([
          this.browser.newBrowserCDPSession().then((session) => session.send("Browser.close")),
          once(child, "exit", { signal: AbortSignal.timeout(5_000) }),
        ]);
      }
    } finally {
      try {
        await this.#process.close();
      } finally {
        await this.browser.close();
      }
    }
  }
}
