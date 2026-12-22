# youtube-hdr

Run-on-demand YouTube Studio automation for:

- public `yt-dlp` HDR checks
- Studio fallback when the public result is incomplete or non-HDR
- exact one-frame trim submission
- recurring full configured batches

## Requirements

- Node `>=23`
- `yarn`
- `yt-dlp` on `PATH`
- Chromium installed and signed into the YouTube Studio account you want to use

## Local Setup

1. Install dependencies:

```bash
yarn install
```

2. Copy the example config and fill in your local values:

```bash
cp config.example.json config.json
```

`config.json` is intentionally ignored by git. Local browser/profile/runtime settings belong there, not in the repo.

## Commands

Run a specific batch once:

```bash
yarn run-once -- --videos VIDEO_ID_1,VIDEO_ID_2
```

Run the full `config.json.videoIds` batch:

```bash
yarn rerun
```

Run that batch with a visible browser, overriding `config.json` headless mode:

```bash
yarn rerun -- --no-headless
```

Inspect the latest recorded run:

```bash
yarn status --latest
```

If a save could not be confirmed, later automatic runs keep checking that video but
will not submit another permanent trim. After inspecting the hold, retry exactly one
video in a visible browser with:

```bash
yarn retry-save -- --video VIDEO_ID --no-headless
```

Scheduled runs stay headless. Installed Google Chrome is preferred over Playwright's
Chrome for Testing so scheduled runs and recovery use the same browser and profile.
Headless Chrome prepares the one-frame trim in Studio, runs Studio's authentication
preflight without allowing it to submit an edit, then sends the prepared edit once
through Studio's direct request client. Silent reauthentication can therefore recover
without opening a browser window or asking you to complete verification.

If YouTube explicitly rejects that request for authentication, the database records
`identity_save_rejected`. A later scheduled run checks the video again and may retry
once, keeping other videos observation-only until recovery succeeds. Another confirmed
rejection waits for another scheduled run; there is no immediate retry loop. A successful
API response must also be followed by fresh, stable processing evidence before the
hold is cleared.

Lost responses, interrupted retries (`identity_recovery_started`), and historical
identity holds without rejection evidence remain held to prevent duplicate permanent
trims. Google may still require interactive verification; use the manual recovery below
when automatic recovery cannot complete. Firefox retains the UI save workflow.

For a manual identity-held retry, pause the timer if installed, then run the command
above. It now opens and closes normal Chrome itself; no separate Chrome launch or
DevTools port setup is needed. The recovery browser must report
`navigator.webdriver=false`, and it uses the same password-store settings as the
scheduled browser. Credentials and verification steps remain under your control.

```bash
systemctl --user stop youtube-hdr-editor.timer
yarn retry-save -- --video VIDEO_ID --no-headless
systemctl --user start youtube-hdr-editor.timer
```

You can still attach to a normal Chrome you launched yourself with
`--browser-connect-url http://127.0.0.1:9222`. Close that externally owned Chrome
before restarting the timer so it does not keep the profile locked.

Only one run may use a given database at a time; a concurrent timer or manual run
fails before opening Studio. If a process is killed, the next run records it as
interrupted but keeps any submission hold. An interrupted save remains observation-only,
while an explicit visible retry can take ownership of that hold. An identity
verification hold pauses submissions account-wide so the challenge cannot spread to
other videos.

## Recurring Every 10 Minutes

Install the bundled user-level `systemd` timer:

```bash
./scripts/install-systemd-user-timer.sh
```

Routine checks and automatic recovery are headless. Interactive manual recovery needs
a usable desktop session.

That enables a `youtube-hdr-editor.timer` which runs `yarn rerun` every 10 minutes.
The generated service also has a 15-minute timeout so a wedged browser run cannot
block later timer ticks indefinitely. Override it when installing with
`YOUTUBE_HDR_SERVICE_TIMEOUT_SECONDS=<seconds>`.

Useful commands:

```bash
systemctl --user status youtube-hdr-editor.timer
systemctl --user list-timers --all | grep youtube-hdr-editor
systemctl --user start youtube-hdr-editor.service
systemctl --user disable --now youtube-hdr-editor.timer
```

If you want it to keep running when you are logged out, also enable linger for your user:

```bash
sudo loginctl enable-linger "$USER"
```

## How `--rerun` Works

`yarn rerun` runs public and Studio checks for the full configured `videoIds` list every
time. Before any trim it waits for Studio's own processing status for that video
(`get_video_processing_status`); the editor becomes interactive seconds before Studio
marks an earlier edit as still processing, so the page alone is not trusted. A trim is
attempted only when Studio reports the video idle; `PROCESSING_NON_PRIMARY_ASSETS`
counts as busy, and a missing or unrecognized status means no trim. Each result records
the status Studio reported. SQLite submission holds prevent it from making another
permanent edit after an unknown save outcome. A confirmed authentication rejection permits one retry on a later
scheduled run. Identity verification is an account-wide gate; other videos stay
observation-only until that hold is recovered. A
hold is released only after Studio reports processing or HDR is detected. `yarn status`
lists active holds.

## Repo Notes

- Runtime state lives under `.state/` and is ignored by git.
- Local config lives in `config.json` and is ignored by git.
- CI only runs unit tests. It does not attempt live Studio automation.
