# paseo-browser-recorder

A [Paseo](https://paseo.sh) plugin that records a Paseo browser tab to video in the background, while the tab stays hidden and nothing takes focus. Agents get two MCP tools:

- `browser_record_start({ browserId, fps?, outputPath?, maxSeconds? })`: fps is 1–15 (default 5), `maxSeconds` defaults to 600, output is `.mp4` or `.webm` (default: a new file under the system temp dir).
- `browser_record_stop({ browserId })`: finishes the file and returns its path, frame count, and duration.

## How it works

Plugins can't reach the desktop app's webviews, so the plugin calls the daemon's own `browser_screenshot` over its loopback agent MCP endpoint on a timer and pipes the frames to ffmpeg. Each screenshot forces a fresh paint of the hidden tab, so background tabs record normally. When a capture runs slow, the last frame is repeated so video time tracks real time.

The plugin serves its own MCP endpoint at `http://127.0.0.1:6790/mcp/<token>` (token in `~/.cache/paseo-browser-recorder/token`) and adds it to every new agent through a `before("agent.create")` hook.

Recordings stop by themselves when the tab closes, the agent's MCP session ends, the agent or workspace is archived, `maxSeconds` passes, or the plugin stops.

## Install

Requires Paseo 0.10.1+, the desktop app (it hosts the browser), browser tools enabled, and `ffmpeg` on the daemon's PATH.

```bash
paseo plugin install github:nickmaglowsch/paseo-browser-recorder
```

Agents created before the install don't get the tools. Start a new agent, or use `skills/paseo-qa-recording/record.py` to call the endpoint directly.

## Claude Code skill

`skills/paseo-qa-recording/` is a Claude Code skill that uses this plugin. Ask something like "record a QA proof of the checkout flow in the Paseo browser". The agent starts a recording, drives the flow with the `browser_*` tools, stops the recording, and reports the video path with ffprobe stats.

```bash
git clone https://github.com/nickmaglowsch/paseo-browser-recorder /tmp/paseo-browser-recorder
cp -r /tmp/paseo-browser-recorder/skills/paseo-qa-recording ~/.claude/skills/
```

## Limits

- Timed screenshots, not true video: up to about 15 fps, frames capped at 1280px wide.
- Doesn't work when a daemon password is set: the daemon's agent MCP endpoint then requires a token that plugins can't get.
- Environment variables: `PASEO_RECORDER_PORT` (default 6790), `PASEO_RECORDER_DAEMON_URL` (default `http://127.0.0.1:6767`).
