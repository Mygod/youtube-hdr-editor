import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { chromium, firefox } from "playwright-core";
import type { Browser, BrowserContext, BrowserType, Locator, Page } from "playwright-core";
import { ensureDir, sanitizeFileComponent, timestampLabel } from "./fs-utils.ts";
import { RecoveryBrowser } from "./recoveryBrowser.ts";
import { SaveEvidence } from "./saveEvidence.ts";
import { submitDirectEdit } from "./directEdit.ts";
import {
  classifyProcessingStatus,
  describeProcessingStatus,
  trackProcessingStatus,
} from "./processingStatus.ts";
import type {
  BadgeState,
  StudioResult,
  StudioRunOptions,
  StudioRunPolicy,
} from "./types.ts";

export const CHROMIUM_IGNORED_DEFAULT_ARGS = [
  "--disable-sync",
  // Keep Chromium shared memory on the dedicated /dev/shm filesystem instead of general temp storage.
  "--disable-dev-shm-usage",
];
const ENABLED_BUTTON_SELECTOR = "button:not([disabled]):not([aria-disabled='true'])";
const ACTIONABLE_HOST_SELECTOR = "[role='button']:not([aria-disabled='true']):not([disabled])";
const TRIM_ENTRYPOINT_SELECTORS = [
  "#entrypoint-trim-row #add-trim-icon-button",
  "#entrypoint-trim-row a",
  `#entrypoint-trim-row ${ACTIONABLE_HOST_SELECTOR}`,
  `#entrypoint-trim-row ${ENABLED_BUTTON_SELECTOR}`,
  `#action-buttons ytve-trim-editor ${ENABLED_BUTTON_SELECTOR}`,
  `ytve-trim-editor#TRIM-toolbar ${ENABLED_BUTTON_SELECTOR}`,
];
const WARM_WELCOME_BUTTON_SELECTORS = [
  `ytve-warm-welcome ytcp-button-shape ${ENABLED_BUTTON_SELECTOR}`,
  `ytve-warm-welcome ytcp-button ${ACTIONABLE_HOST_SELECTOR}`,
  `ytve-warm-welcome ${ENABLED_BUTTON_SELECTOR}`,
];
const NEW_CUT_BUTTON_SELECTORS = [
  `ytve-trim-options-panel #new-cut-button ${ENABLED_BUTTON_SELECTOR}`,
  `ytve-trim-options-panel #new-cut-button`,
  `ytve-trim-options-panel ${ENABLED_BUTTON_SELECTOR}`,
];
const APPROVE_CUT_BUTTON_SELECTORS = [
  `ytve-trim-options-panel #approve-cut-button`,
  `ytve-timeline-markers [button-type='APPROVE'] [role='button']`,
];
export const STUDIO_PROCESSING_SIGNAL_SELECTORS = [
  "ytve-app[is-processing]",
  "ytve-editing-progress",
  "ytcp-video-upload-progress-hover[progress-type='PROCESSING']",
  "ytve-control-bar tp-yt-paper-progress:not([hidden])",
];
export const STUDIO_SAVE_DIALOG_SELECTOR =
  "ytve-save-dialog tp-yt-paper-dialog:not([aria-hidden='true'])";
export const STUDIO_IDENTITY_VERIFICATION_DIALOG_SELECTOR =
  "ytcp-auth-confirmation-dialog tp-yt-paper-dialog:not([aria-hidden='true'])";
export const STUDIO_CLEAN_EDITOR_RESET_SELECTOR =
  "ytve-app.ready[active-plugin-id='ENTRYPOINT']:not([is-processing]) #entrypoint-trim-row";
export const STUDIO_OPERATIONAL_ERROR_DIALOG_SELECTOR =
  "ytcp-permanent-operational-error-manager tp-yt-paper-dialog:not([aria-hidden='true'])";
export const STUDIO_SAVE_REJECTED_BANNER_SELECTOR =
  "ytcp-top-banner[banner-location='VIDEO_EDITOR'] ytcp-banner.warning.opened";
// Studio dropped id="save-button" around 2026-12-15; the host is now identified by class only.
export const STUDIO_SAVE_BUTTON_HOST_SELECTORS = [
  "#save-button",
  "ytve-control-bar ytcp-button.ytveControlBarSaveButton",
];
const SHELL_SETTLE_TIMEOUT_MS = 200;
const LOGIN_TIMEOUT_MS = 20_000;
const SIGN_IN_PROMPT_TIMEOUT_MS = 500;
const DIRECT_EDITOR_READY_TIMEOUT_MS = 4_000;
const EDITOR_READY_TIMEOUT_MS = 5_000;
const CONTROL_DISCOVERY_TIMEOUT_MS = 4_000;
const SAVE_ENABLE_TIMEOUT_MS = 7_500;
// Studio answered within 3.2-5.5 s of navigation in 2026-12-21 measurements.
const PROCESSING_STATUS_TIMEOUT_MS = 15_000;
const CONFIRM_DIALOG_VISIBLE_TIMEOUT_MS = 2_500;
const CONFIRM_DIALOG_APPLY_ENABLE_TIMEOUT_MS = 4_000;
const POST_SAVE_CONFIRMATION_TIMEOUT_MS = 20_000;
export const POST_SAVE_PROCESSING_STABILITY_MS = 5_000;
const POST_SAVE_RESET_STABILITY_MS = 750;
const PROCESSING_CONFIRMATION_STABILITY_MS = POST_SAVE_PROCESSING_STABILITY_MS;
const INTERACTIVE_IDENTITY_VERIFICATION_TIMEOUT_MS = 5 * 60_000;
const IDENTITY_POPUP_DISCOVERY_TIMEOUT_MS = 500;
const EDITOR_POLL_INTERVAL_MS = 250;
const SAVE_POLL_INTERVAL_MS = 200;
const CONTROL_POLL_INTERVAL_MS = 150;
const PROCESSING_POLL_INTERVAL_MS = 500;

type DirectEditorState = "ready" | "not_ready" | "sign_in_required";
type SaveConfirmationOutcome = "post_save_observation_required" | "confirmation_failed";

export interface PostSaveSignals {
  identityVerificationRequired: boolean;
  processing: boolean;
  saveRejected: boolean;
  operationalError: boolean;
  cleanEditorReset: boolean;
}

export type PostSaveOutcome =
  | "processing"
  | "identity_verification_required"
  | "save_rejected"
  | "operational_error"
  | "editor_reset"
  | "outcome_unknown";

export class StudioSession {
  readonly #browser?: Browser;
  readonly #context: BrowserContext;
  readonly #page: Page;
  readonly #options: StudioRunOptions;
  readonly #attached: boolean;
  readonly #recoveryBrowser?: RecoveryBrowser;

  private constructor(
    context: BrowserContext,
    page: Page,
    options: StudioRunOptions,
    attached: boolean,
    browser?: Browser,
    recoveryBrowser?: RecoveryBrowser,
  ) {
    this.#browser = browser;
    this.#context = context;
    this.#page = page;
    this.#options = options;
    this.#attached = attached;
    this.#recoveryBrowser = recoveryBrowser;
  }

  static async open(options: StudioRunOptions): Promise<StudioSession> {
    if (options.diagnosticsDir) {
      await ensureDir(options.diagnosticsDir);
    }

    const attachUrl = await resolveChromiumAttachUrl(options);
    if (attachUrl) {
      return await openAttachedChromiumSession(attachUrl, options);
    }

    if (!options.profileDir) {
      throw new Error(`Studio automation needs a profile directory when launching ${options.browserName}.`);
    }
    await ensureDir(options.profileDir);

    if (!options.browserExecutablePath) {
      throw new Error(`Studio automation needs a browser executable when launching ${options.browserName}.`);
    }

    if (options.requireUserLaunchedBrowser) {
      if (options.browserName !== "chromium" || options.headless) {
        throw new Error("Identity recovery requires visible Google Chrome.");
      }
      const recoveryBrowser = await RecoveryBrowser.open(options.browserExecutablePath, options.profileDir);
      try {
        const context = recoveryBrowser.browser.contexts()[0];
        const page = context.pages()[0] ?? await context.newPage();
        if (await page.evaluate(() => navigator.webdriver)) {
          throw new Error("Identity recovery browser unexpectedly reports navigator.webdriver=true.");
        }
        page.setDefaultTimeout(options.timeoutMs);
        page.setDefaultNavigationTimeout(options.timeoutMs);
        return new StudioSession(context, page, options, false, recoveryBrowser.browser, recoveryBrowser);
      } catch (error) {
        await recoveryBrowser.close();
        throw error;
      }
    }

    const browserType = selectBrowserType(options.browserName);
    try {
      const context = await browserType.launchPersistentContext(options.profileDir, {
        executablePath: options.browserExecutablePath,
        headless: options.headless,
        viewport: { width: 1440, height: 1000 },
        ignoreDefaultArgs: browserType === chromium ? CHROMIUM_IGNORED_DEFAULT_ARGS : undefined,
      });

      const page = context.pages()[0] ?? (await context.newPage());
      page.setDefaultTimeout(options.timeoutMs);
      page.setDefaultNavigationTimeout(options.timeoutMs);
      return new StudioSession(context, page, options, false);
    } catch (error) {
      const attachFallbackUrl = await resolveChromiumAttachUrl(options, true);
      if (attachFallbackUrl) {
        return await openAttachedChromiumSession(attachFallbackUrl, options);
      }
      throw error;
    }
  }

  async close(): Promise<void> {
    if (this.#recoveryBrowser) {
      await this.#recoveryBrowser.close();
      return;
    }
    if (this.#attached) {
      await this.#page.close().catch(() => {});
      await this.#browser?.close().catch(() => {});
      return;
    }
    await this.#context.close();
  }

  async run(
    videoId: string,
    policy: StudioRunPolicy,
  ): Promise<StudioResult> {
    const result = await this.#runVideo(videoId, policy);
    // Keep Studio's own status with every result: it is the evidence for when edits finish.
    const report = trackProcessingStatus(this.#page).latest(videoId);
    if (report) {
      result.summary = `${result.summary} Studio processing ${describeProcessingStatus(report)}.`;
    }
    return result;
  }

  async #runVideo(
    videoId: string,
    policy: StudioRunPolicy,
  ): Promise<StudioResult> {
    const diagnostics: string[] = [];
    const directEditorUrl = buildStudioEditorUrl(videoId);
    const page = this.#page;

    try {
      if (!this.#attached) {
        await closeExtraPages(this.#context, page);
      }
      page.setDefaultTimeout(this.#options.timeoutMs);
      trackProcessingStatus(page).reset(videoId);

      const directState = await openDirectEditor(page, directEditorUrl, this.#options);
      if (directState === "sign_in_required") {
        return await buildSignInRequiredResult(page, videoId, this.#options, diagnostics);
      }
      if (directState === "ready") {
        const directResult = await handleEditorPage(
          page,
          videoId,
          this.#options,
          diagnostics,
          "direct_editor",
          policy,
        );
        if (directResult) {
          return directResult;
        }
      }
      return await evaluateCurrentEditorPage(
        page,
        videoId,
        this.#options,
        diagnostics,
        "direct_editor",
        policy,
      );
    } catch (error) {
      diagnostics.push(...(await maybeCaptureDiagnostics(page, videoId, this.#options, "error")));
      return {
        studioPath: "direct_editor",
        badgeState: "unknown",
        editorState: "not_entered",
        finalStatus: "automation_error",
        summary: buildBrowserErrorSummary(error as Error, this.#options),
        diagnostics,
      };
    }
  }
}

export async function runStudioFallback(
  videoId: string,
  options: StudioRunOptions,
  policy: StudioRunPolicy,
): Promise<StudioResult> {
  const session = await StudioSession.open(options);
  try {
    return await session.run(videoId, policy);
  } finally {
    await session.close();
  }
}

async function closeExtraPages(context: BrowserContext, primaryPage: Page): Promise<void> {
  for (const page of context.pages()) {
    if (page !== primaryPage) {
      await page.close().catch(() => {});
    }
  }
}

function selectBrowserType(browserName: StudioRunOptions["browserName"]): BrowserType {
  return browserName === "firefox" ? firefox : chromium;
}

async function openAttachedChromiumSession(
  connectUrl: string,
  options: StudioRunOptions,
): Promise<StudioSession> {
  const browser = await chromium.connectOverCDP(connectUrl, { noDefaults: true });
  const context = browser.contexts()[0];
  if (!context) {
    await browser.close().catch(() => {});
    throw new Error(
      `Connected to Chromium at ${connectUrl}, but no default browser context was available for the signed-in session.`,
    );
  }

  const page = await context.newPage();
  if (options.requireUserLaunchedBrowser && await page.evaluate(() => navigator.webdriver)) {
    await page.close().catch(() => {});
    await browser.close().catch(() => {});
    throw new Error(
      "The attached browser reports navigator.webdriver=true. Identity verification requires a normal user-launched Google Chrome session.",
    );
  }
  page.setDefaultTimeout(options.timeoutMs);
  page.setDefaultNavigationTimeout(options.timeoutMs);
  return new StudioSession(context, page, { ...options, browserConnectUrl: connectUrl }, true, browser);
}

async function resolveChromiumAttachUrl(
  options: StudioRunOptions,
  lockedProfileFallback = false,
): Promise<string | undefined> {
  if (options.browserName !== "chromium") {
    return undefined;
  }

  if (options.browserConnectUrl) {
    return options.browserConnectUrl;
  }

  if (options.headless) {
    return undefined;
  }

  if (options.profileDir) {
    const fromActivePort = discoverChromiumConnectUrlFromProfile(options.profileDir);
    if (fromActivePort) {
      return fromActivePort;
    }
  }

  if (lockedProfileFallback) {
    return await probeCommonChromiumDebugEndpoints();
  }

  return undefined;
}

function buildBrowserErrorSummary(error: Error, options: StudioRunOptions): string {
  const message = error.message;
  if (
    options.browserName === "chromium" &&
    /ProcessSingleton|profile directory|SingletonLock|already in use/i.test(message)
  ) {
    return `Studio automation failed: Chromium profile is already in use and no attachable DevTools endpoint was found. Start Chromium with --remote-debugging-port=9222 or set browserConnectUrl / --browser-connect-url. Original error: ${message}`;
  }
  if (
    options.browserName === "firefox" &&
    /profile|lock|another instance|already running|NS_ERROR_FILE_ACCESS_DENIED/i.test(message)
  ) {
    return `Studio automation failed: Firefox profile is likely in use or locked. Close Firefox or choose a different --profile-dir. Original error: ${message}`;
  }
  return `Studio automation failed: ${message}`;
}

function discoverChromiumConnectUrlFromProfile(profileDir: string): string | undefined {
  for (const candidate of chromiumProfileCandidates(profileDir)) {
    const activePortPath = path.join(candidate, "DevToolsActivePort");
    const connectUrl = readChromiumActivePortFile(activePortPath);
    if (connectUrl) {
      return connectUrl;
    }
  }
  return undefined;
}

function chromiumProfileCandidates(profileDir: string): string[] {
  const candidates = [profileDir];
  const baseName = path.basename(profileDir);
  if (/^Default$|^Profile\b/.test(baseName)) {
    candidates.push(path.dirname(profileDir));
  }
  return [...new Set(candidates)];
}

function readChromiumActivePortFile(activePortPath: string): string | undefined {
  try {
    const [port] = requirePortFile(activePortPath);
    if (!/^\d+$/.test(port ?? "")) {
      return undefined;
    }
    return `http://127.0.0.1:${port}`;
  } catch {
    return undefined;
  }
}

function requirePortFile(activePortPath: string): string[] {
  return fsSync.readFileSync(activePortPath, "utf8").split(/\r?\n/, 2);
}

async function probeCommonChromiumDebugEndpoints(): Promise<string | undefined> {
  const candidates = [
    "http://127.0.0.1:9222",
    "http://127.0.0.1:9223",
    "http://127.0.0.1:9333",
  ];

  for (const candidate of candidates) {
    if (await isReachableChromiumDebugEndpoint(candidate)) {
      return candidate;
    }
  }

  return undefined;
}

async function isReachableChromiumDebugEndpoint(connectUrl: string): Promise<boolean> {
  try {
    const response = await fetch(new URL("/json/version", connectUrl), {
      signal: AbortSignal.timeout(1_000),
    });
    if (!response.ok) {
      return false;
    }
    const body = await response.json().catch(() => null);
    return Boolean(body && typeof body === "object" && "Browser" in body);
  } catch {
    return false;
  }
}

async function openDirectEditor(
  page: Page,
  url: string,
  options: StudioRunOptions,
): Promise<DirectEditorState> {
  await gotoStudioPage(page, url, options);
  if (await detectSignInRequired(page)) {
    return "sign_in_required";
  }
  if (await confirmStudioProcessingState(page)) {
    return "ready";
  }
  const ready = await isEditorInteractive(page, Math.min(options.timeoutMs, DIRECT_EDITOR_READY_TIMEOUT_MS));
  return ready ? "ready" : "not_ready";
}

async function ensureStudioShell(page: Page): Promise<void> {
  await page.waitForLoadState("domcontentloaded");
  await page.waitForTimeout(SHELL_SETTLE_TIMEOUT_MS);
}

async function gotoStudioPage(page: Page, url: string, options: StudioRunOptions): Promise<void> {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: options.timeoutMs });
  await waitForInteractiveLoginIfNeeded(page, options);
  await passUnsupportedBrowserGateIfPresent(page);

  if (!isStudioUrl(page.url()) && !(await detectSignInRequired(page))) {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: options.timeoutMs });
    await waitForInteractiveLoginIfNeeded(page, options);
    await passUnsupportedBrowserGateIfPresent(page);
  }

  await ensureStudioShell(page);
}

async function passUnsupportedBrowserGateIfPresent(page: Page): Promise<void> {
  const bypassLink = page.locator('a[href*="approve_browser_access=true"]').first();
  // Locator#getAttribute waits for a missing locator by default; the gate is rare, so check presence first.
  if ((await bypassLink.count().catch(() => 0)) === 0) {
    return;
  }

  const href = await bypassLink.getAttribute("href", { timeout: 500 }).catch(() => null);
  if (!href) {
    return;
  }

  await page.goto(new URL(href, page.url()).toString(), { waitUntil: "domcontentloaded" }).catch(() => {});
}

async function waitForInteractiveLoginIfNeeded(page: Page, options: StudioRunOptions): Promise<void> {
  if (!isSignInRequiredUrl(page.url()) || options.headless) {
    return;
  }

  await page
    .waitForURL((url) => !isSignInRequiredUrl(url.toString()), {
      timeout: Math.max(options.timeoutMs, LOGIN_TIMEOUT_MS),
    })
    .catch(() => {});
}

export function isSignInRequiredUrl(url: string): boolean {
  return /accounts\.google\.com|accounts\.youtube\.com|\/ServiceLogin\b|\/signin\b/i.test(url);
}

export function hasYouTubeSignInPrompt(bodyText: string): boolean {
  const normalized = bodyText.replace(/\s+/g, " ").trim();
  return /\bsign in\b/i.test(normalized) &&
    /\bto continue to youtube\b/i.test(normalized) &&
    /\bemail or phone\b/i.test(normalized);
}

async function detectSignInRequired(page: Page): Promise<boolean> {
  if (isSignInRequiredUrl(page.url())) {
    return true;
  }

  const bodyText = await page
    .locator("body")
    .innerText({ timeout: SIGN_IN_PROMPT_TIMEOUT_MS })
    .catch(() => "");
  return hasYouTubeSignInPrompt(bodyText);
}

function isStudioUrl(url: string): boolean {
  return /^https:\/\/studio\.youtube\.com\/video\/[^/]+\/editor(?:[/?#]|$)/i.test(url);
}

export function buildStudioEditorUrl(videoId: string): string {
  const url = new URL(`https://studio.youtube.com/video/${videoId}/editor`);
  url.searchParams.set("approve_browser_access", "true");
  return url.toString();
}

async function handleEditorPage(
  page: Page,
  videoId: string,
  options: StudioRunOptions,
  diagnostics: string[],
  studioPath: "direct_editor",
  policy: StudioRunPolicy,
  badgeState: BadgeState = "unknown",
): Promise<StudioResult | null> {
  logStage(videoId, "entered_editor_page");
  if (await detectSignInRequired(page)) {
    return await buildSignInRequiredResult(page, videoId, options, diagnostics);
  }
  if (await confirmStudioProcessingState(page)) {
    logStage(videoId, "processing_detected_before_edit");
    return buildProcessingResult(studioPath, badgeState, diagnostics);
  }

  logStage(videoId, "ensuring_editor_ready");
  if (!(await ensureEditorReady(page))) {
    if (await confirmStudioProcessingState(page)) {
      logStage(videoId, "processing_detected_while_loading_editor");
      return buildProcessingResult(studioPath, badgeState, diagnostics);
    }
    const editorLink = locateEditorLink(page);
    if ((await editorLink.count()) === 0) {
      diagnostics.push(...(await maybeCaptureDiagnostics(page, videoId, options, "editor-not-ready")));
      return null;
    }
    logStage(videoId, "opening_editor_link");
    await clickWithFallback(editorLink, videoId, "editor_link");
    if (!(await ensureEditorReady(page))) {
      if (await confirmStudioProcessingState(page)) {
        logStage(videoId, "processing_detected_after_editor_link");
        return buildProcessingResult(studioPath, badgeState, diagnostics);
      }
      diagnostics.push(...(await maybeCaptureDiagnostics(page, videoId, options, "editor-still-not-ready")));
      return null;
    }
  }

  await dismissWarmWelcomeIfPresent(page, videoId);

  if (await confirmStudioProcessingState(page)) {
    logStage(videoId, "processing_detected_after_welcome");
    return buildProcessingResult(studioPath, badgeState, diagnostics);
  }

  // The editor is interactive before Studio knows whether an earlier edit is still
  // processing, so only Studio's own status answer can show that the video is idle.
  const processingStatus = await trackProcessingStatus(page).waitForStatus(videoId, PROCESSING_STATUS_TIMEOUT_MS);
  logStage(videoId, `processing_status ${describeProcessingStatus(processingStatus)}`);
  const processingState = classifyProcessingStatus(processingStatus?.status);
  if (processingState === "busy") {
    return buildProcessingResult(studioPath, badgeState, diagnostics, processingStatus?.status);
  }

  if (policy.mode === "observe_only") {
    logStage(
      videoId,
      `submission_suppressed hold=${policy.holdReason} held_video=${policy.heldVideoId}`,
    );
    const summary = policy.heldVideoId === videoId
      ? `A previous submission for this video is held (${policy.holdReason}); no new trim was attempted.`
      : `Submissions are paused account-wide because video ${policy.heldVideoId} requires identity verification; no new trim was attempted.`;
    return {
      studioPath,
      badgeState,
      editorState: "submission_held",
      finalStatus: "submission_suppressed",
      summary,
      diagnostics,
    };
  }

  if (processingState !== "idle") {
    diagnostics.push(...(await maybeCaptureDiagnostics(page, videoId, options, "processing-status-unavailable")));
    return {
      studioPath,
      badgeState,
      editorState: "not_available",
      finalStatus: "studio_not_available",
      summary: processingStatus ?
        `Studio reported an unrecognized processing status (${processingStatus.status}); no trim was attempted.` :
        "Studio did not report whether an earlier edit is still processing; no trim was attempted.",
      diagnostics,
    };
  }

  logStage(videoId, "finding_trim_entry");
  const trimAndCut = await findTrimAndCutButton(page);
  if (!trimAndCut) {
    diagnostics.push(...(await maybeCaptureDiagnostics(page, videoId, options, "trim-entry-missing")));
    return null;
  }

  logStage(videoId, "clicking_trim_entry");
  await clickWithFallback(trimAndCut, videoId, "trim_entry");
  logStage(videoId, "finding_new_cut");
  const newCut = await findNewCutButton(page, Math.min(options.timeoutMs, CONTROL_DISCOVERY_TIMEOUT_MS));
  if (!newCut) {
    diagnostics.push(...(await maybeCaptureDiagnostics(page, videoId, options, "new-cut-missing")));
    return {
      studioPath,
      badgeState,
      editorState: "not_available",
      finalStatus: "studio_not_available",
      summary: "Could not find the New Cut control in Studio trim mode.",
      diagnostics,
    };
  }
  logStage(videoId, "clicking_new_cut");
  await clickWithFallback(newCut, videoId, "new_cut");

  logStage(videoId, "locating_cut_inputs");
  const cutInputs = await locateCutInputs(page);
  if (cutInputs.length < 2) {
    diagnostics.push(...(await maybeCaptureDiagnostics(page, videoId, options, "cut-inputs-missing")));
    return {
      studioPath,
      badgeState,
      editorState: "not_available",
      finalStatus: "studio_not_available",
      summary: "Could not find exact cut time inputs in Studio editor.",
      diagnostics,
    };
  }

  logStage(videoId, "typing_cut_inputs");
  const expectedStartValue = await buildExactFrameValue(cutInputs[0], 0);
  const expectedEndValue = await buildExactFrameValue(cutInputs[1], 1);
  logStage(videoId, `expected_cut_inputs start=${expectedStartValue} end=${expectedEndValue}`);

  await overwriteInput(cutInputs[0], expectedStartValue);
  await overwriteInput(cutInputs[1], expectedEndValue);

  const actualStartValue = await readTimestampValue(cutInputs[0]);
  const actualEndValue = await readTimestampValue(cutInputs[1]);
  logStage(videoId, `actual_cut_inputs start=${actualStartValue} end=${actualEndValue}`);
  if (actualStartValue !== expectedStartValue || actualEndValue !== expectedEndValue) {
    diagnostics.push(...(await maybeCaptureDiagnostics(page, videoId, options, "cut-inputs-normalized")));
    return {
      studioPath,
      badgeState,
      editorState: "save_disabled",
      finalStatus: "one_frame_trim_not_actionable",
      summary: `Studio normalized the exact cut inputs unexpectedly (${actualStartValue} -> ${actualEndValue}).`,
      diagnostics,
    };
  }

  logStage(videoId, "finding_cut_confirm");
  const cutButton = await findCutButton(page, Math.min(options.timeoutMs, CONTROL_DISCOVERY_TIMEOUT_MS));
  if (!cutButton) {
    diagnostics.push(...(await maybeCaptureDiagnostics(page, videoId, options, "cut-confirm-missing")));
    return {
      studioPath,
      badgeState,
      editorState: "not_available",
      finalStatus: "studio_not_available",
      summary: "Could not find the Cut confirmation control in Studio trim mode.",
      diagnostics,
    };
  }
  logStage(videoId, "clicking_cut_confirm");
  await clickWithFallback(cutButton, videoId, "cut_confirm");

  logStage(videoId, "waiting_for_save_enabled");
  const saveEnabled = await waitForSaveEnabled(page, Math.min(options.timeoutMs, SAVE_ENABLE_TIMEOUT_MS));
  if (!saveEnabled) {
    diagnostics.push(...(await maybeCaptureDiagnostics(page, videoId, options, "save-disabled")));
    return {
      studioPath,
      badgeState,
      editorState: "save_disabled",
      finalStatus: "one_frame_trim_not_actionable",
      summary: "Save stayed disabled after the exact one-frame New Cut workflow.",
      diagnostics,
    };
  }

  const staleSaveRejectedBanner = locateSaveRejectedBanner(page);
  if (await staleSaveRejectedBanner.isVisible().catch(() => false)) {
    logStage(videoId, "dismissing_previous_save_rejection");
    const closeButton = staleSaveRejectedBanner
      .locator("#action-2 button, #action-2 [role='button'], #action-2")
      .first();
    try {
      await clickWithFallback(closeButton, videoId, "previous_save_rejection");
    } catch {
      diagnostics.push(...(await maybeCaptureDiagnostics(
        page,
        videoId,
        options,
        "previous-save-rejection-not-dismissible",
      )));
      return {
        studioPath,
        badgeState,
        editorState: "not_available",
        finalStatus: "studio_not_available",
        summary: "Studio still displays the previous failed-save banner; no new save was attempted.",
        diagnostics,
      };
    }
    const dismissed = await staleSaveRejectedBanner
      .waitFor({ state: "hidden", timeout: 3_000 })
      .then(() => true)
      .catch(() => false);
    if (!dismissed) {
      diagnostics.push(...(await maybeCaptureDiagnostics(
        page,
        videoId,
        options,
        "previous-save-rejection-still-visible",
      )));
      return {
        studioPath,
        badgeState,
        editorState: "not_available",
        finalStatus: "studio_not_available",
        summary: "Studio did not clear the previous failed-save banner; no new save was attempted.",
        diagnostics,
      };
    }
  }

  if (await detectStudioProcessingState(page)) {
    logStage(videoId, "processing_detected_before_submission");
    return buildProcessingResult(studioPath, badgeState, diagnostics);
  }

  const directOutcome = options.headless && options.browserName === "chromium" ?
    await submitDirectEdit(page, videoId, {
      beginSubmission: policy.beginSubmission,
      timeoutMs: options.timeoutMs,
      identityDialogSelector: STUDIO_IDENTITY_VERIFICATION_DIALOG_SELECTOR,
    }) : undefined;
  if (directOutcome?.state === "submission_suppressed" || (!directOutcome && !policy.beginSubmission())) {
    logStage(videoId, "submission_suppressed hold_acquisition_failed");
    return {
      studioPath,
      badgeState,
      editorState: "submission_held",
      finalStatus: "submission_suppressed",
      summary: "Another run acquired the submission hold before Save; no save was attempted.",
      diagnostics,
    };
  }

  if (directOutcome) {
    logStage(videoId, `direct_save_outcome state=${directOutcome.state}`);
    if (directOutcome.state === "unavailable") {
      diagnostics.push(...await maybeCaptureDiagnostics(page, videoId, options, "direct-save-unavailable"));
      return { studioPath, badgeState, editorState: "not_available", finalStatus: "studio_not_available",
        summary: directOutcome.summary, diagnostics };
    }
    if (directOutcome.state === "identity_rejected") {
      const result = await buildIdentityVerificationRequiredResult(page, videoId, options, diagnostics);
      result.identitySaveRejected = true;
      result.summary = "YouTube rejected the direct save for authentication; a later scheduled run can retry automatically.";
      return result;
    }
    if (directOutcome.state === "accepted") {
      // A scheduled response alone is insufficient. Navigation also cancels any
      // pending prompt from the isolated, non-submitting authentication preflight.
      // Only a status requested after the edit counts: the video was idle before it.
      const tracker = trackProcessingStatus(page);
      tracker.reset(videoId);
      await openDirectEditor(page, buildStudioEditorUrl(videoId), options);
      const statusAfterSave = await tracker.waitForStatus(videoId, PROCESSING_STATUS_TIMEOUT_MS);
      logStage(videoId, `processing_status_after_save ${describeProcessingStatus(statusAfterSave)}`);
      if (classifyProcessingStatus(statusAfterSave?.status) === "busy" || await confirmStudioProcessingState(page)) {
        logStage(videoId, "processing_confirmed_after_direct_save");
        return buildSaveSubmittedResult(studioPath, badgeState, diagnostics);
      }
    }
    return await buildSubmissionOutcomeUnknownResult(page, videoId, options, diagnostics,
      "direct-save-outcome-unknown", directOutcome.state === "unknown" ? directOutcome.summary :
        "YouTube accepted the direct edit, but fresh processing could not be confirmed; automatic retries are held.");
  }

  const evidence = new SaveEvidence(page, videoId);
  try {
    const saveButton = locateSaveButton(page);
    logStage(videoId, "clicking_save");
    await saveButton.scrollIntoViewIfNeeded().catch(() => {});
    try {
      await saveButton.click({ timeout: 3_000 });
    } catch {
      logStage(videoId, "save_click_outcome_unknown");
    }
    logStage(videoId, "acknowledging_confirm_dialog");
    const confirmation = await acknowledgeAndConfirm(page, videoId);
    if (confirmation === "confirmation_failed") {
      return await buildConfirmationFailedResult(page, videoId, options, diagnostics);
    }

    logStage(videoId, "waiting_for_post_save_outcome");
    let postSaveOutcome = await waitForPostSaveOutcome(
      page,
      Math.min(options.timeoutMs, POST_SAVE_CONFIRMATION_TIMEOUT_MS),
    );
    if (
      postSaveOutcome === "identity_verification_required" &&
      !options.headless &&
      await waitForInteractiveIdentityVerification(page, videoId, options)
    ) {
      postSaveOutcome = await waitForPostSaveOutcome(
        page,
        Math.min(options.timeoutMs, POST_SAVE_CONFIRMATION_TIMEOUT_MS),
      );
    }
    if (postSaveOutcome === "processing") {
      logStage(videoId, "processing_confirmed_after_save");
      return buildSaveSubmittedResult(studioPath, badgeState, diagnostics);
    }
    if (postSaveOutcome === "identity_verification_required") {
      const result = await buildIdentityVerificationRequiredResult(page, videoId, options, diagnostics);
      if (options.headless) {
        result.identitySaveRejected = await evidence.closePageAndConfirmIdentityRejection();
      }
      return result;
    }
    if (postSaveOutcome === "save_rejected") {
      logStage(videoId, "save_rejected_changes_not_saved");
      diagnostics.push(...(await maybeCaptureDiagnostics(page, videoId, options, "save-rejected")));
      return {
        studioPath: "direct_editor",
        badgeState: "unknown",
        editorState: "save_rejected",
        finalStatus: "studio_save_rejected",
        summary: "Studio explicitly reported that the recent changes were not saved; this attempt is safe to retry.",
        diagnostics,
      };
    }

    logStage(videoId, `post_save_outcome_unknown state=${postSaveOutcome}`);
    return await buildSubmissionOutcomeUnknownResult(
      page,
      videoId,
      options,
      diagnostics,
      postSaveOutcome === "editor_reset" ?
        "post-save-editor-reset" :
        postSaveOutcome === "operational_error" ?
          "post-save-operational-error" :
          "post-save-outcome-unknown",
      postSaveOutcome === "editor_reset" ?
        "Studio returned to a clean editor without a durable processing signal; automatic retries are held." :
        postSaveOutcome === "operational_error" ?
          "Studio reported an operational error after the save attempt; the outcome is unknown and automatic retries are held." :
          "Save was attempted, but Studio did not expose a definitive outcome; automatic retries are held.",
    );
  } finally {
    evidence.dispose();
  }
}

function buildSaveSubmittedResult(studioPath: "direct_editor", badgeState: BadgeState, diagnostics: string[]): StudioResult {
  return { studioPath, badgeState, editorState: "save_submitted", finalStatus: "processing_after_save",
    summary: "Studio indicates the video edit is now processing.", diagnostics };
}

function locateEditorLink(page: Page): Locator {
  return page.locator('a[href*="/editor"]').first();
}

async function evaluateCurrentEditorPage(
  page: Page,
  videoId: string,
  options: StudioRunOptions,
  diagnostics: string[],
  studioPath: "direct_editor",
  policy: StudioRunPolicy,
): Promise<StudioResult> {
  if (await detectSignInRequired(page)) {
    return await buildSignInRequiredResult(page, videoId, options, diagnostics);
  }

  if (await confirmStudioProcessingState(page)) {
    return buildProcessingResult(studioPath, "unknown", diagnostics);
  }

  const detailsResult = await handleEditorPage(
    page,
    videoId,
    options,
    diagnostics,
    studioPath,
    policy,
    "unknown",
  );
  if (detailsResult) {
    return detailsResult;
  }

  diagnostics.push(...(await maybeCaptureDiagnostics(page, videoId, options, "editor-surface-no-editor")));

  return {
    studioPath,
    badgeState: "unknown",
    editorState: "not_available",
    finalStatus: "studio_not_available",
    summary: "Editor controls were not available on the Studio editor surface.",
    diagnostics,
  };
}

async function ensureEditorReady(page: Page): Promise<boolean> {
  if (await isEditorInteractive(page, EDITOR_READY_TIMEOUT_MS)) {
    return true;
  }

  await page.reload({ waitUntil: "domcontentloaded" });
  await ensureStudioShell(page);
  await dismissWarmWelcomeIfPresent(page);
  return await isEditorInteractive(page, EDITOR_READY_TIMEOUT_MS);
}

async function isEditorInteractive(page: Page, timeoutMs: number): Promise<boolean> {
  const locator = await waitForFirstVisibleLocator(
    page,
    [
      "ytve-app.ready:not([is-processing])",
      "ytve-editor:not([editor-disabled])",
      "ytve-timeline",
      "ytve-toolbar ytcp-media-timestamp-input input",
    ],
    timeoutMs,
  );
  if (!locator) {
    return false;
  }
  return !(await detectStudioProcessingState(page));
}

async function locateCutInputs(page: Page): Promise<Locator[]> {
  const candidates = [
    page.locator("ytve-trim-options-panel .cut-row[selected] ytcp-media-timestamp-input input"),
    page.locator("ytve-trim-options-panel .cut-framestamps-container ytcp-media-timestamp-input input"),
    page.locator("ytcp-media-timestamp-input input"),
    page.locator("input[type='text']"),
  ];

  for (const locator of candidates) {
    const count = await locator.count();
    if (count >= 2) {
      return [locator.nth(0), locator.nth(1)];
    }
  }

  return [];
}

async function overwriteInput(locator: Locator, value: string): Promise<void> {
  await locator.click({ clickCount: 3 });
  await locator.press("ControlOrMeta+A");
  await locator.press("Delete");
  await locator.type(value, { delay: 20 });
}

async function buildExactFrameValue(locator: Locator, finalFrameValue: number): Promise<string> {
  const template = await locator
    .evaluate((input) => {
      const host = input.closest("ytcp-media-timestamp-input");
      const displayText =
        host?.querySelector<HTMLElement>("#display")?.innerText?.trim() ??
        host?.querySelector<HTMLElement>("#sizing")?.textContent?.trim() ??
        "";
      const currentValue = (input as HTMLInputElement).value?.trim() ?? "";
      return displayText || currentValue;
    })
    .catch(() => "");

  const parts = template
    .split(":")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    return finalFrameValue === 0 ? "0:00:00:00" : "0:00:00:01";
  }

  const filled = parts.map((part) => {
    const digitsOnly = part.replace(/\D/g, "");
    const width = Math.max(digitsOnly.length, 1);
    return "0".repeat(width);
  });
  const lastIndex = filled.length - 1;
  filled[lastIndex] = String(finalFrameValue).padStart(filled[lastIndex].length, "0");
  return filled.join(":");
}

async function readTimestampValue(locator: Locator): Promise<string> {
  return await locator
    .evaluate((input) => {
      const currentValue = (input as HTMLInputElement).value?.trim();
      if (currentValue) {
        return currentValue;
      }
      const host = input.closest("ytcp-media-timestamp-input");
      return (
        host?.querySelector<HTMLElement>("#display")?.innerText?.trim() ??
        host?.querySelector<HTMLElement>("#sizing")?.textContent?.trim() ??
        ""
      );
    })
    .catch(() => "");
}

export async function waitForSaveEnabled(page: Page, timeoutMs: number): Promise<boolean> {
  return await page
    .evaluate(async ({ timeoutMs, hostSelector }) => {
      const readEnabledState = (): boolean | null => {
        const host = document.querySelector(hostSelector);
        if (!host) {
          return null;
        }

        const target =
          host.matches("button") ? host : host.querySelector("button") ?? host;
        const disabled =
          target.hasAttribute("disabled") ||
          target.getAttribute("aria-disabled") === "true" ||
          host.hasAttribute("disabled") ||
          host.getAttribute("aria-disabled") === "true";
        return !disabled;
      };

      const initialState = readEnabledState();
      if (initialState === true) {
        return true;
      }

      return await new Promise<boolean>((resolve) => {
        const finish = (value: boolean) => {
          observer.disconnect();
          clearTimeout(timer);
          resolve(value);
        };

        const observer = new MutationObserver(() => {
          const enabled = readEnabledState();
          if (enabled === true) {
            finish(true);
          }
        });
        observer.observe(document.documentElement, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: ["disabled", "aria-disabled", "class"],
        });

        const timer = window.setTimeout(() => finish(false), timeoutMs);
      });
    }, { timeoutMs, hostSelector: STUDIO_SAVE_BUTTON_HOST_SELECTORS.join(", ") })
    .catch(() => false);
}

async function acknowledgeAndConfirm(
  page: Page,
  videoId: string,
): Promise<SaveConfirmationOutcome> {
  logStage(videoId, "waiting_for_confirm_dialog");
  const dialog = page.locator(STUDIO_SAVE_DIALOG_SELECTOR).first();
  const dialogVisible = await dialog
    .waitFor({ state: "visible", timeout: CONFIRM_DIALOG_VISIBLE_TIMEOUT_MS })
    .then(() => true)
    .catch(() => false);
  if (!dialogVisible) {
    logStage(videoId, "confirm_dialog_not_present");
    return "post_save_observation_required";
  }

  logStage(videoId, "confirm_dialog_visible");
  const checkbox = await findConfirmDialogCheckbox(dialog);
  if (checkbox && !(await isConfirmDialogCheckboxChecked(checkbox))) {
    logStage(videoId, "clicking_confirm_dialog_checkbox");
    try {
      await clickDialogControl(checkbox, videoId, "confirm_dialog_checkbox");
    } catch {
      logStage(videoId, "confirm_dialog_checkbox_click_failed");
      return "confirmation_failed";
    }
  }

  const confirmButtonEnabled = await waitForConfirmDialogApplyEnabled(
    dialog,
    CONFIRM_DIALOG_APPLY_ENABLE_TIMEOUT_MS,
  );
  if (!confirmButtonEnabled) {
    logStage(videoId, "confirm_dialog_button_not_enabled");
    return "confirmation_failed";
  }

  const confirmButton = await findConfirmDialogApplyButton(dialog);
  if (!confirmButton) {
    logStage(videoId, "confirm_dialog_button_missing");
    return "confirmation_failed";
  }

  logStage(videoId, "clicking_confirm_dialog_button");
  await confirmButton.scrollIntoViewIfNeeded().catch(() => {});
  try {
    await confirmButton.click({ timeout: 3_000 });
  } catch {
    logStage(videoId, "confirm_dialog_button_click_outcome_unknown");
  }

  logStage(videoId, "confirm_dialog_apply_attempted");
  return "post_save_observation_required";
}

async function waitForInteractiveIdentityVerification(
  page: Page,
  videoId: string,
  options: StudioRunOptions,
): Promise<boolean> {
  logStage(videoId, "waiting_for_interactive_identity_verification");
  await page.bringToFront();
  const timeoutMs = Math.max(options.timeoutMs, INTERACTIVE_IDENTITY_VERIFICATION_TIMEOUT_MS);
  const deadline = Date.now() + timeoutMs;
  const context = page.context();
  const challengePages = new Set<Page>();
  const trackChallengePage = (candidate: Page) => challengePages.add(candidate);
  context.on("page", trackChallengePage);

  try {
    const dialogClosed = await page
      .locator(STUDIO_IDENTITY_VERIFICATION_DIALOG_SELECTOR)
      .first()
      .waitFor({ state: "hidden", timeout: timeoutMs })
      .then(() => true)
      .catch(() => false);
    if (!dialogClosed) {
      logStage(videoId, "interactive_identity_verification_timed_out");
      return false;
    }

    if (!isStudioUrl(page.url())) {
      await page
        .waitForURL((url) => isStudioUrl(url.toString()), {
          timeout: Math.max(deadline - Date.now(), 1),
        })
        .catch(() => {});
    }

    if (challengePages.size === 0) {
      await context
        .waitForEvent("page", {
          timeout: Math.min(
            Math.max(deadline - Date.now(), 1),
            IDENTITY_POPUP_DISCOVERY_TIMEOUT_MS,
          ),
        })
        .catch(() => null);
    }

    const challengePagesCompleted = await Promise.all(
      [...challengePages].map(async (candidate) => {
        if (candidate.isClosed()) {
          return true;
        }

        if (candidate.url() === "about:blank") {
          const opened = await Promise.race([
            candidate.waitForEvent("close", {
              timeout: Math.max(deadline - Date.now(), 1),
            }).then(() => "closed" as const),
            candidate.waitForURL((url) => url.toString() !== "about:blank", {
              timeout: Math.max(deadline - Date.now(), 1),
            }).then(() => "navigated" as const),
          ]).catch(() => "timeout" as const);
          if (opened === "closed") {
            return true;
          }
          if (opened === "timeout") {
            return false;
          }
        }

        if (
          !isSignInRequiredUrl(candidate.url()) &&
          !/studio\.youtube\.com\/reauth\b/i.test(candidate.url())
        ) {
          return true;
        }

        return await Promise.race([
          candidate.waitForEvent("close", {
            timeout: Math.max(deadline - Date.now(), 1),
          }).then(() => true),
          candidate.waitForURL(
            (url) =>
              !isSignInRequiredUrl(url.toString()) &&
              !/studio\.youtube\.com\/reauth\b/i.test(url.toString()),
            { timeout: Math.max(deadline - Date.now(), 1) },
          ).then(() => true),
        ]).catch(() => false);
      }),
    );
    const completed =
      isStudioUrl(page.url()) &&
      challengePagesCompleted.every(Boolean) &&
      !(await page
        .locator(STUDIO_IDENTITY_VERIFICATION_DIALOG_SELECTOR)
        .first()
        .isVisible()
        .catch(() => false));
    logStage(
      videoId,
      completed ?
        "interactive_identity_verification_completed" :
        "interactive_identity_verification_timed_out",
    );
    return completed;
  } finally {
    context.off("page", trackChallengePage);
  }
}

async function findConfirmDialogCheckbox(dialog: Locator): Promise<Locator | null> {
  return await findFirstVisibleScopedLocator(dialog, [
    "#confirm-checkbox #checkbox",
    "#confirm-checkbox [role='checkbox']",
    "#confirm-checkbox",
    "tp-yt-paper-checkbox",
    "[role='checkbox']",
  ]);
}

async function isConfirmDialogCheckboxChecked(locator: Locator): Promise<boolean> {
  return await locator
    .evaluate((element) => {
      const host =
        element.closest("#confirm-checkbox") ??
        element.closest("ytcp-checkbox-lit") ??
        element.closest("tp-yt-paper-checkbox") ??
        element;
      const checkbox =
        host.querySelector("[role='checkbox']") ??
        (host.matches("[role='checkbox']") ? host : null);
      if (!checkbox) {
        return host.hasAttribute("checked") || host.getAttribute("aria-checked") === "true";
      }
      return (
        checkbox.getAttribute("aria-checked") === "true" ||
        host.hasAttribute("checked") ||
        checkbox.hasAttribute("checked")
      );
    })
    .catch(() => false);
}

async function waitForConfirmDialogApplyEnabled(dialog: Locator, timeoutMs: number): Promise<boolean> {
  return await dialog
    .evaluate(
      async (element, { timeoutMs }) => {
        const readEnabledState = (): boolean | null => {
          const host = element.querySelector("#apply-button");
          if (!host) {
            return null;
          }

          const target =
            host.matches("button") ? host : host.querySelector("button") ?? host;
          const disabled =
            target.hasAttribute("disabled") ||
            target.getAttribute("aria-disabled") === "true" ||
            host.hasAttribute("disabled") ||
            host.getAttribute("aria-disabled") === "true";
          return !disabled;
        };

        const initialState = readEnabledState();
        if (initialState === true) {
          return true;
        }

        return await new Promise<boolean>((resolve) => {
          const finish = (value: boolean) => {
            observer.disconnect();
            clearTimeout(timer);
            resolve(value);
          };

          const observer = new MutationObserver(() => {
            const enabled = readEnabledState();
            if (enabled === true) {
              finish(true);
            }
          });
          observer.observe(element, {
            subtree: true,
            childList: true,
            attributes: true,
            attributeFilter: ["disabled", "aria-disabled", "class", "checked", "aria-checked"],
          });

          const timer = window.setTimeout(() => finish(false), timeoutMs);
        });
      },
      { timeoutMs },
    )
    .catch(() => false);
}

async function findConfirmDialogApplyButton(dialog: Locator): Promise<Locator | null> {
  return await findFirstVisibleScopedLocator(dialog, [
    "#apply-button button:not([disabled]):not([aria-disabled='true'])",
    "#apply-button:not([disabled]):not([aria-disabled='true'])",
    ".footer #apply-button button:not([disabled]):not([aria-disabled='true'])",
    ".footer #apply-button:not([disabled]):not([aria-disabled='true'])",
  ]);
}

export function classifyPostSaveSignals(signals: PostSaveSignals): PostSaveOutcome {
  if (signals.identityVerificationRequired) {
    return "identity_verification_required";
  }
  if (signals.processing) {
    return "processing";
  }
  if (signals.saveRejected) {
    return "save_rejected";
  }
  if (signals.operationalError) {
    return "operational_error";
  }
  if (signals.cleanEditorReset) {
    return "editor_reset";
  }
  return "outcome_unknown";
}

export async function waitForPostSaveOutcome(page: Page, timeoutMs: number): Promise<PostSaveOutcome> {
  const signals = await page
    .evaluate(
      async ({
        timeoutMs,
        processingStabilityMs,
        resetStabilityMs,
        processingSelectors,
        identitySelector,
        saveRejectedSelector,
        operationalErrorSelector,
        cleanEditorResetSelector,
      }) => {
        const root = document.documentElement;
        if (!root) {
          return {
            identityVerificationRequired: false,
            processing: false,
            saveRejected: false,
            operationalError: false,
            cleanEditorReset: false,
          };
        }

        const isVisible = (selector: string): boolean => {
          for (const element of document.querySelectorAll(selector)) {
            if (!(element instanceof HTMLElement)) {
              continue;
            }
            const style = window.getComputedStyle(element);
            const rect = element.getBoundingClientRect();
            if (
              style.visibility !== "hidden" &&
              style.display !== "none" &&
              (rect.width > 0 || rect.height > 0)
            ) {
              return true;
            }
          }
          return false;
        };

        const readSignals = (): PostSaveSignals => ({
          identityVerificationRequired: isVisible(identitySelector),
          processing: processingSelectors.some(isVisible),
          saveRejected: isVisible(saveRejectedSelector),
          operationalError: isVisible(operationalErrorSelector),
          cleanEditorReset: isVisible(cleanEditorResetSelector),
        });

        return await new Promise<PostSaveSignals>((resolve) => {
          let processingTimer: number | undefined;
          let resetTimer: number | undefined;
          let completed = false;

          const finish = (value: PostSaveSignals) => {
            if (completed) {
              return;
            }
            completed = true;
            observer.disconnect();
            clearTimeout(timeoutTimer);
            if (processingTimer !== undefined) {
              clearTimeout(processingTimer);
            }
            if (resetTimer !== undefined) {
              clearTimeout(resetTimer);
            }
            resolve(value);
          };

          const inspect = () => {
            const current = readSignals();
            if (current.identityVerificationRequired) {
              finish(current);
              return;
            }

            if (current.processing) {
              if (processingTimer === undefined) {
                processingTimer = window.setTimeout(() => {
                  processingTimer = undefined;
                  const stable = readSignals();
                  if (stable.identityVerificationRequired || stable.processing) {
                    finish(stable);
                  } else {
                    inspect();
                  }
                }, processingStabilityMs);
              }
              return;
            }
            if (processingTimer !== undefined) {
              clearTimeout(processingTimer);
              processingTimer = undefined;
            }

            if (current.saveRejected || current.operationalError) {
              finish(current);
              return;
            }

            if (current.cleanEditorReset && resetTimer === undefined) {
              resetTimer = window.setTimeout(() => {
                resetTimer = undefined;
                const stable = readSignals();
                if (
                  stable.identityVerificationRequired ||
                  stable.saveRejected ||
                  stable.operationalError
                ) {
                  finish(stable);
                } else if (stable.processing) {
                  inspect();
                } else if (stable.cleanEditorReset) {
                  finish(stable);
                } else {
                  inspect();
                }
              }, resetStabilityMs);
            } else if (!current.cleanEditorReset && resetTimer !== undefined) {
              clearTimeout(resetTimer);
              resetTimer = undefined;
            }
          };

          const observer = new MutationObserver(inspect);
          observer.observe(root, {
            subtree: true,
            childList: true,
            characterData: true,
            attributes: true,
          });
          const timeoutTimer = window.setTimeout(() => {
            const current = readSignals();
            finish({
              ...current,
              processing: false,
              cleanEditorReset: false,
            });
          }, timeoutMs);
          inspect();
        });
      },
      {
        timeoutMs,
        processingStabilityMs: POST_SAVE_PROCESSING_STABILITY_MS,
        resetStabilityMs: POST_SAVE_RESET_STABILITY_MS,
        processingSelectors: STUDIO_PROCESSING_SIGNAL_SELECTORS,
        identitySelector: STUDIO_IDENTITY_VERIFICATION_DIALOG_SELECTOR,
        saveRejectedSelector: STUDIO_SAVE_REJECTED_BANNER_SELECTOR,
        operationalErrorSelector: STUDIO_OPERATIONAL_ERROR_DIALOG_SELECTOR,
        cleanEditorResetSelector: STUDIO_CLEAN_EDITOR_RESET_SELECTOR,
      },
    )
    .catch(async () => ({
      identityVerificationRequired: await page
        .locator(STUDIO_IDENTITY_VERIFICATION_DIALOG_SELECTOR)
        .first()
        .isVisible()
        .catch(() => false),
      processing: await confirmStudioProcessingState(page),
      saveRejected: await locateSaveRejectedBanner(page)
        .isVisible()
        .catch(() => false),
      operationalError: await page
        .locator(STUDIO_OPERATIONAL_ERROR_DIALOG_SELECTOR)
        .first()
        .isVisible()
        .catch(() => false),
      cleanEditorReset: await page
        .locator(STUDIO_CLEAN_EDITOR_RESET_SELECTOR)
        .first()
        .isVisible()
        .catch(() => false),
    }));

  return classifyPostSaveSignals(signals);
}

async function detectStudioProcessingState(page: Page): Promise<boolean> {
  const structuralSignals = STUDIO_PROCESSING_SIGNAL_SELECTORS.map((selector) =>
    page.locator(selector).first(),
  );

  for (const signal of structuralSignals) {
    if ((await signal.count()) === 0) {
      continue;
    }
    if (await signal.isVisible().catch(() => false)) {
      return true;
    }
  }
  return false;
}

async function confirmStudioProcessingState(page: Page): Promise<boolean> {
  if (!(await detectStudioProcessingState(page))) {
    return false;
  }
  await page.waitForTimeout(PROCESSING_CONFIRMATION_STABILITY_MS);
  return await detectStudioProcessingState(page);
}

async function buildSubmissionOutcomeUnknownResult(
  page: Page,
  videoId: string,
  options: StudioRunOptions,
  diagnostics: string[],
  diagnosticLabel: string,
  summary: string,
): Promise<StudioResult> {
  diagnostics.push(...(await maybeCaptureDiagnostics(page, videoId, options, diagnosticLabel)));
  return {
    studioPath: "direct_editor",
    badgeState: "unknown",
    editorState: "save_submitted_unverified",
    finalStatus: "submission_outcome_unknown",
    summary,
    diagnostics,
  };
}

async function buildIdentityVerificationRequiredResult(
  page: Page,
  videoId: string,
  options: StudioRunOptions,
  diagnostics: string[],
): Promise<StudioResult> {
  diagnostics.push(...(await maybeCaptureDiagnostics(page, videoId, options, "identity-verification-required")));
  return {
    studioPath: "direct_editor",
    badgeState: "unknown",
    editorState: "identity_verification_required",
    finalStatus: "studio_identity_verification_required",
    summary: "YouTube requires interactive identity verification; automatic retries are held.",
    diagnostics,
  };
}

async function buildConfirmationFailedResult(
  page: Page,
  videoId: string,
  options: StudioRunOptions,
  diagnostics: string[],
): Promise<StudioResult> {
  diagnostics.push(...(await maybeCaptureDiagnostics(page, videoId, options, "save-confirmation-failed")));
  return {
    studioPath: "direct_editor",
    badgeState: "unknown",
    editorState: "save_confirmation_failed",
    finalStatus: "studio_confirmation_failed",
    summary: "Studio did not complete the save confirmation; Apply was not attempted.",
    diagnostics,
  };
}

function buildProcessingResult(
  studioPath: "direct_editor",
  badgeState: BadgeState,
  diagnostics: string[],
  processingStatus?: string,
): StudioResult {
  return {
    studioPath,
    badgeState,
    editorState: "not_entered",
    finalStatus: "processing_pending_edits",
    summary: processingStatus ?
      `Studio indicates the video edit is still processing (${processingStatus}).` :
      "Studio indicates the video edit is still processing.",
    diagnostics,
  };
}

async function buildSignInRequiredResult(
  page: Page,
  videoId: string,
  options: StudioRunOptions,
  diagnostics: string[],
): Promise<StudioResult> {
  diagnostics.push(...(await maybeCaptureDiagnostics(page, videoId, options, "sign-in-required")));
  return {
    studioPath: "direct_editor",
    badgeState: "unknown",
    editorState: "not_entered",
    finalStatus: "studio_sign_in_required",
    summary: "Studio redirected to sign-in; the browser profile is not authenticated.",
    diagnostics,
  };
}

function locateNewCutButton(page: Page): Locator {
  return page.locator(NEW_CUT_BUTTON_SELECTORS.join(", ")).first();
}

function locateCutButton(page: Page): Locator {
  return page.locator(APPROVE_CUT_BUTTON_SELECTORS.join(", ")).first();
}

function locateSaveButton(page: Page): Locator {
  return page
    .locator(STUDIO_SAVE_BUTTON_HOST_SELECTORS.flatMap((host) => [`${host} button`, host]).join(", "))
    .first();
}

function locateSaveRejectedBanner(page: Page): Locator {
  return page.locator(STUDIO_SAVE_REJECTED_BANNER_SELECTOR).first();
}

async function dismissWarmWelcomeIfPresent(page: Page, videoId?: string): Promise<void> {
  const welcomeOverlay = page.locator("ytve-warm-welcome").first();
  if ((await welcomeOverlay.count()) === 0) {
    return;
  }
  if (!(await welcomeOverlay.isVisible().catch(() => false))) {
    return;
  }

  const welcomeButton = await findFirstVisibleLocator(page, WARM_WELCOME_BUTTON_SELECTORS);
  if (!welcomeButton) {
    return;
  }

  if (videoId) {
    logStage(videoId, "dismissing_warm_welcome");
  }
  await welcomeButton.click({ force: true, timeout: 300 }).catch(async () => {
    await welcomeButton.click({ timeout: 300 }).catch(() => {});
  });
  await welcomeOverlay.waitFor({ state: "hidden", timeout: 150 }).catch(() => {});
}

async function findTrimAndCutButton(page: Page): Promise<Locator | null> {
  return await findFirstVisibleLocator(page, TRIM_ENTRYPOINT_SELECTORS);
}

async function findNewCutButton(page: Page, timeoutMs: number): Promise<Locator | null> {
  return await waitForFirstVisibleLocator(page, NEW_CUT_BUTTON_SELECTORS, timeoutMs);
}

async function findCutButton(page: Page, timeoutMs: number): Promise<Locator | null> {
  return await waitForFirstVisibleLocator(page, APPROVE_CUT_BUTTON_SELECTORS, timeoutMs);
}

async function findFirstVisibleLocator(page: Page, selectors: string[]): Promise<Locator | null> {
  for (const selector of selectors) {
    const locator = page.locator(selector).first();
    if ((await locator.count()) === 0) {
      continue;
    }
    if (await locator.isVisible().catch(() => false)) {
      return locator;
    }
  }
  return null;
}

async function waitForFirstVisibleLocator(
  page: Page,
  selectors: string[],
  timeoutMs: number,
): Promise<Locator | null> {
  const attempts = selectors.map(async (selector) => {
    const locator = page.locator(selector).first();
    await locator.waitFor({ state: "visible", timeout: timeoutMs });
    return locator;
  });

  try {
    return await Promise.any(attempts);
  } catch {
    return null;
  }
}

async function findFirstVisibleScopedLocator(scope: Locator, selectors: string[]): Promise<Locator | null> {
  for (const selector of selectors) {
    const locator = scope.locator(selector).first();
    if ((await locator.count()) === 0) {
      continue;
    }
    if (await locator.isVisible().catch(() => false)) {
      return locator;
    }
  }
  return null;
}

async function findLastVisibleScopedLocator(scope: Locator, selectors: string[]): Promise<Locator | null> {
  for (const selector of selectors) {
    const locator = scope.locator(selector);
    const count = await locator.count().catch(() => 0);
    for (let index = count - 1; index >= 0; index -= 1) {
      const candidate = locator.nth(index);
      if (await candidate.isVisible().catch(() => false)) {
        return candidate;
      }
    }
  }
  return null;
}

async function clickWithFallback(
  locator: Locator,
  videoId: string | undefined,
  label: string,
): Promise<void> {
  await locator.scrollIntoViewIfNeeded().catch(() => {});
  try {
    await locator.click({ timeout: 3_000 });
  } catch (error) {
    if (videoId) {
      logStage(videoId, `${label}_normal_click_failed`);
    }
    await locator.click({ force: true, timeout: 3_000 }).catch(() => {
      throw error;
    });
  }
}

async function clickDialogControl(
  locator: Locator,
  videoId: string | undefined,
  label: string,
): Promise<void> {
  await locator.scrollIntoViewIfNeeded().catch(() => {});
  try {
    await locator.click({ timeout: 1_500 });
  } catch (error) {
    if (videoId) {
      logStage(videoId, `${label}_normal_click_failed`);
    }
    try {
      await locator.click({ force: true, timeout: 1_500 });
      return;
    } catch {
      if (videoId) {
        logStage(videoId, `${label}_force_click_failed`);
      }
    }
    await locator
      .evaluate((element) => {
        const target =
          element.matches("button,[role='button'],[role='checkbox']") ?
            element :
            element.querySelector("button,[role='button'],[role='checkbox']");
        if (!(target instanceof HTMLElement)) {
          throw new Error("Dialog control target was not clickable.");
        }
        target.click();
      })
      .catch(() => {
        throw error;
      });
  }
}

function logStage(videoId: string, stage: string): void {
  console.log(`${new Date().toISOString()} [studio:${videoId}] ${stage}`);
}

async function countVisibleSelectors(page: Page, selectors: string[]): Promise<number> {
  let total = 0;
  for (const selector of selectors) {
    total += await page.locator(selector).count().catch(() => 0);
  }
  return total;
}

export async function maybeCaptureDiagnostics(
  page: Page,
  videoId: string,
  options: StudioRunOptions,
  label: string,
): Promise<string[]> {
  if (!options.diagnosticsDir) {
    return [];
  }
  try {
    return await captureDiagnostics(page, videoId, options.diagnosticsDir, label);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(
      `${new Date().toISOString()} [studio:${videoId}] diagnostic_capture_failed label=${label}: ${message}`,
    );
    return [];
  }
}

async function captureDiagnostics(
  page: Page,
  videoId: string,
  diagnosticsDir: string,
  label: string,
): Promise<string[]> {
  await ensureDir(diagnosticsDir);
  const stem = `${sanitizeFileComponent(videoId)}-${sanitizeFileComponent(label)}-${timestampLabel()}`;
  const htmlPath = path.join(diagnosticsDir, `${stem}.html`);
  const metaPath = path.join(diagnosticsDir, `${stem}.json`);
  const screenshotPath = path.join(diagnosticsDir, `${stem}.png`);
  const bodyText = await page.locator("body").innerText().catch(() => "");
  const visibleButtons = await collectVisibleElementSummaries(page, "button", 30);
  const visibleLinks = await collectVisibleElementSummaries(page, "a", 30);
  const editorSignals = {
    editorLinkCount: await locateEditorLink(page).count().catch(() => 0),
    trimAndCutButtonCount: await countVisibleSelectors(page, TRIM_ENTRYPOINT_SELECTORS),
    newCutButtonCount: await countVisibleSelectors(page, NEW_CUT_BUTTON_SELECTORS),
    ytveEditorCount: await page.locator("ytve-editor").count().catch(() => 0),
    ytveTimelineCount: await page.locator("ytve-timeline").count().catch(() => 0),
    processingAppCount: await page.locator("ytve-app[is-processing]").count().catch(() => 0),
    editingProgressCount: await page.locator("ytve-editing-progress").count().catch(() => 0),
    processingHoverCount: await page.locator("ytcp-video-upload-progress-hover[progress-type='PROCESSING']").count().catch(() => 0),
    controlBarProgressCount: await page.locator("ytve-control-bar tp-yt-paper-progress:not([hidden])").count().catch(() => 0),
    saveDialogCount: await page.locator(STUDIO_SAVE_DIALOG_SELECTOR).count().catch(() => 0),
    identityVerificationDialogCount: await page
      .locator(STUDIO_IDENTITY_VERIFICATION_DIALOG_SELECTOR)
      .count()
      .catch(() => 0),
    cleanEditorResetCount: await page.locator(STUDIO_CLEAN_EDITOR_RESET_SELECTOR).count().catch(() => 0),
    operationalErrorDialogCount: await page
      .locator(STUDIO_OPERATIONAL_ERROR_DIALOG_SELECTOR)
      .count()
      .catch(() => 0),
    saveRejectedBannerCount: await locateSaveRejectedBanner(page).count().catch(() => 0),
  };

  await fs.writeFile(htmlPath, await page.content(), "utf8");
  const screenshotCaptured = await page
    .screenshot({ path: screenshotPath, fullPage: true })
    .then(() => true)
    .catch(() => false);
  await fs.writeFile(
    metaPath,
    JSON.stringify(
      {
        url: page.url(),
        title: await page.title().catch(() => ""),
        capturedAt: new Date().toISOString(),
        userAgent: await page.evaluate(() => navigator.userAgent).catch(() => ""),
        bodyTextSnippet: bodyText.slice(0, 4_000),
        visibleButtons,
        visibleLinks,
        editorSignals,
      },
      null,
      2,
    ),
    "utf8",
  );
  return screenshotCaptured ? [htmlPath, metaPath, screenshotPath] : [htmlPath, metaPath];
}

async function collectVisibleElementSummaries(
  page: Page,
  selector: string,
  limit: number,
): Promise<string[]> {
  return await page.locator(selector).evaluateAll((elements, maxItems) => {
    const summaries: string[] = [];

    for (const element of elements) {
      if (summaries.length >= maxItems) {
        break;
      }

      if (!(element instanceof HTMLElement)) {
        continue;
      }

      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      if (
        style.visibility === "hidden" ||
        style.display === "none" ||
        rect.width === 0 ||
        rect.height === 0
      ) {
        continue;
      }

      const text = element.innerText.replace(/\s+/g, " ").trim();
      const ariaLabel = element.getAttribute("aria-label")?.trim();
      const href = element instanceof HTMLAnchorElement ? element.href : undefined;
      const summary = [text, ariaLabel, href]
        .filter((value): value is string => Boolean(value))
        .join(" | ");

      if (summary) {
        summaries.push(summary);
      }
    }

    return summaries;
  }, limit).catch(() => []);
}
