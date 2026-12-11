# paseo-browser-recorder

A [Paseo](https://paseo.sh) plugin that records a Paseo browser tab to video in the background, while the tab stays hidden and nothing takes focus. When a recording finishes, the video plays inline in the agent's chat.

![Inline player in the chat](assets/screenshot.png)

Agents get two native tools:

- `browser_record_start({ browserId, fps?, outputPath?, maxSeconds?, maxWidth? })`: `fps` is 1–15 (default 5), `maxSeconds` 5–3600 (default 600), `maxWidth` 320–3840 (default 1280). Output is `.mp4` or `.webm`; the default is a new `.mp4` under the system temp dir. The path must be absolute and must not exist yet.
- `browser_record_stop({ browserId })`: finishes the file and returns `recordingId`, `outputPath`, `durationSeconds`, `width`, `height`, `sizeBytes`, `frames`, `captures`, `fps`, `stoppedBy` (a short stop code), `timelinePublished` and, when useful, `detail`. Only the agent that started a recording, or another agent in its workspace, can stop it or read its result again.

## How it works

- **Tools.** An `agent.open.before` hook attaches both tools with `defineAgentTool`. Open agents pick them up before their next prompt after the plugin installs or reloads. No MCP server, port or token file.
- **Capture.** Plugins can't reach the desktop app's webviews, so the plugin calls the daemon's `browser_screenshot` on a timer, as the agent that started the recording, over the daemon's loopback agent endpoint. It finds the daemon from `PASEO_RECORDER_DAEMON_URL`, then the `listen` field of `$PASEO_HOME/paseo.pid`, then `http://127.0.0.1:6767`. Wildcard binds (`0.0.0.0`, `[::]`) become loopback. It calls only loopback http(s) origins (`127.0.0.1`, `localhost`, `[::1]`), refuses redirects, and authenticates with `PASEO_RECORDER_DAEMON_TOKEN` or `$PASEO_HOME/local-credential`. Error messages are stripped of credentials and URLs.
- **Encoding.** Each PNG goes to ffmpeg once, inside a tiny live Matroska stream that carries its capture time. ffmpeg composites it onto white (captures keep an alpha channel), fits it to the output size, and only then converts to a constant frame rate, so slow captures cost nothing extra. On stop, one last copy of the final frame ends the video at the stop time. A viewport resize is letterboxed.
- **Output file.** ffmpeg writes into a private `0700` staging folder (`~/.cache/paseo-browser-recorder/staging`), into a `0600` file created with `O_EXCL`. On success the file is hard-linked to `outputPath` (or copied into an `O_EXCL` file across devices), so an existing file is never replaced. Stalled ffmpeg writes and exits are bounded and the process is killed and reaped.
- **Inline player.** When a recording finishes without error (from the stop tool or an auto-stop), the plugin stores it in `~/.cache/paseo-browser-recorder/recordings.json` (latest 200, mode 0600), writes a JPEG poster to `thumbs/`, and appends a `browser-recording` timeline item to the agent's chat. The card loads the poster, and on Play streams the file in 2 MiB chunks over plugin RPCs and plays it in a `<video>` element. RPCs take a `recordingId` only, never a path. The index records each video's and poster's `(dev, ino)`; every read opens with `O_NOFOLLOW` and treats a replaced or symlinked file as missing. Index writes take `recordings.json.lock`. If the agent closed before the card could be added, it is kept and added when the agent's chat reopens. The card loads videos up to 64 MB. On iOS and Android the card shows the poster and the path.

Recordings stop by themselves when the tab closes, `maxSeconds` passes, the agent closes or is archived, the workspace is archived, or the plugin stops.

## Install

Requires Paseo 0.21.0+, the desktop app (it hosts the browser), browser tools enabled, and `ffmpeg`/`ffprobe` on the daemon's `PATH`.

```bash
paseo plugin install github:nickmaglowsch/paseo-browser-recorder
```

## Develop

```bash
npm install
npm run typecheck
npm test          # unit tests plus real ffmpeg/ffprobe pipeline tests
paseo plugin install "$PWD" --id paseo-browser-recorder-dev
```

Layout: `index.server.ts` and `server/` (daemon), `index.client.tsx` and `client/` (app), `shared/` (Zod contracts). `client/web.ts` is the only client module that touches DOM APIs.

## Claude Code skill

`skills/paseo-qa-recording/` is a Claude Code skill that uses this plugin. Ask something like "record a QA proof of the checkout flow in the Paseo browser". The agent starts a recording, drives the flow with the `browser_*` tools, stops the recording, and reports the video path; the video also shows up in the chat.

```bash
git clone https://github.com/nickmaglowsch/paseo-browser-recorder /tmp/paseo-browser-recorder
cp -r /tmp/paseo-browser-recorder/skills/paseo-qa-recording ~/.claude/skills/
```

## Limits

- Timed screenshots, not true video: 1–15 fps, no audio.
- Depends on `browser_screenshot` working for a background tab. If Paseo reports `screenshot_no_frame` (the tab has not painted), the recorder retries and stops with `capture_failed` after 10 failures in a row.
- Environment variables: `PASEO_RECORDER_DAEMON_URL`, `PASEO_RECORDER_DAEMON_TOKEN`, `PASEO_RECORDER_CACHE_DIR`, `PASEO_RECORDER_FFMPEG`, `PASEO_RECORDER_FFPROBE`.
