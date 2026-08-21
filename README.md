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

The visible retry waits for interactive YouTube identity verification when required.
Only one run may use a given database at a time; a concurrent timer or manual run
fails before opening Studio. If a process is killed, the next run records it as
interrupted but keeps any submission hold. Automatic runs remain observation-only,
while the explicit visible retry can safely take ownership of that hold.

## Recurring Every 10 Minutes

Install the bundled user-level `systemd` timer:

```bash
./scripts/install-systemd-user-timer.sh
```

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
time. SQLite submission holds prevent it from making another permanent edit after an
unknown save outcome or identity-verification challenge. A hold is released only after
Studio reports processing or HDR is detected. `yarn status` lists active holds.

## Repo Notes

- Runtime state lives under `.state/` and is ignored by git.
- Local config lives in `config.json` and is ignored by git.
- CI only runs unit tests. It does not attempt live Studio automation.
