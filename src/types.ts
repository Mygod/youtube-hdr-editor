export type PublicCheckStatus = "hdr_present" | "no_hdr" | "incomplete";

export type BrowserEngine = "chromium" | "firefox";

export type StudioPath = "skipped" | "direct_editor";

export type BadgeState = "hdr" | "non_hdr_only" | "unknown";

export type EditorState =
  | "not_entered"
  | "not_available"
  | "save_disabled"
  | "save_confirmation_failed"
  | "save_rejected"
  | "save_submitted"
  | "save_submitted_unverified"
  | "identity_verification_required"
  | "submission_held";

export type FinalStatus =
  | "hdr_present_public"
  | "hdr_present_studio"
  | "processing_pending_edits"
  | "processing_after_save"
  | "one_frame_trim_not_actionable"
  | "save_submitted_unverified"
  | "submission_outcome_unknown"
  | "submission_suppressed"
  | "studio_identity_verification_required"
  | "studio_save_rejected"
  | "studio_confirmation_failed"
  | "studio_sign_in_required"
  | "studio_not_available"
  | "automation_error";

export type SubmissionHoldReason =
  | "submission_started"
  | "save_outcome_unknown"
  | "identity_verification_required"
  | "identity_save_rejected"
  | "identity_recovery_started";

export const IDENTITY_HOLD_REASONS = [
  "identity_verification_required", "identity_save_rejected", "identity_recovery_started",
] as const;

export function isIdentityHoldReason(reason: SubmissionHoldReason): boolean {
  return IDENTITY_HOLD_REASONS.some((identityReason) => identityReason === reason);
}

export interface SubmissionHold {
  videoId: string;
  reason: SubmissionHoldReason;
  firstHeldAt: string;
  updatedAt: string;
  sourceRunId: number;
}

export type StudioRunPolicy =
  | {
      mode: "observe_only";
      holdReason: SubmissionHoldReason;
      heldVideoId: string;
    }
  | {
      mode: "submit";
      beginSubmission: () => boolean;
    };

export interface PublicCheckSignal {
  code: string;
  message: string;
}

export interface PublicCheckResult {
  status: PublicCheckStatus;
  signals: PublicCheckSignal[];
  summary: string;
  ytDlpExitCode: number | null;
}

export interface StudioRunOptions {
  channelId?: string;
  browserName: BrowserEngine;
  browserExecutablePath?: string;
  profileDir?: string;
  browserConnectUrl?: string;
  headless: boolean;
  timeoutMs: number;
  diagnosticsDir?: string;
  requireUserLaunchedBrowser?: boolean;
}

export interface StudioResult {
  studioPath: StudioPath;
  badgeState: BadgeState;
  editorState: EditorState;
  finalStatus: FinalStatus;
  summary: string;
  diagnostics: string[];
  identitySaveRejected?: boolean;
}

export interface VideoResult {
  videoId: string;
  publicCheckStatus: PublicCheckStatus;
  publicSignals: PublicCheckSignal[];
  studioPath: StudioPath;
  badgeState: BadgeState;
  editorState: EditorState;
  finalStatus: FinalStatus;
  summary: string;
  timestamps: {
    startedAt: string;
    finishedAt: string;
  };
}

export type RunStatus = "in_progress" | "completed" | "failed" | "interrupted";

export interface RunRecord {
  id: number;
  startedAt: string;
  finishedAt: string | null;
  status: RunStatus;
  errorSummary: string | null;
  channelId: string;
  videoCount: number;
  headless: boolean;
  requestedVideoIds: string[];
}

export interface RunConfig {
  videoIds: string[];
  channelId?: string;
  browserName: BrowserEngine;
  browserExecutablePath?: string;
  profileDir?: string;
  browserConnectUrl?: string;
  dbPath: string;
  headless: boolean;
  timeoutMs: number;
  diagnosticsDir?: string;
  retryUnverified: boolean;
}
