---
name: paseo-qa-recording
description: Record a video of a QA session in the Paseo browser, in the background, using the paseo-browser-recorder plugin. Use when the user asks to record QA proof, record a video/screencast of a Paseo browser session, capture video evidence of a flow, or "record it" while driving browser_* tools. Produces an .mp4/.webm that also plays inline in the chat, and reports its path plus stats.
---

# Record QA proof in the Paseo browser

The `paseo-browser-recorder` plugin ([nickmaglowsch/paseo-browser-recorder](https://github.com/nickmaglowsch/paseo-browser-recorder)) records a Paseo browser tab while it sits in the background. It captures `browser_screenshot` frames on a timer and encodes them with ffmpeg. No window is focused or shown. When the recording finishes, a video player card appears in this chat.

## 1. Check the recorder is available

- Use the native `browser_record_start` and `browser_record_stop` tools. Open agents get them automatically before their next prompt once the plugin is installed or reloaded.
- If you don't have them, run `paseo plugin ls`. The plugin must be `running`. If it isn't, check `paseo plugin logs paseo-browser-recorder` and tell the user. Do not restart the daemon.
- If it is running but you still lack the tools, the user's next prompt reopens this agent with them. Tell the user.
- If the plugin isn't installed, ask the user before installing it (plugins are trusted, unsandboxed code): `paseo plugin install github:nickmaglowsch/paseo-browser-recorder`.

## 2. Record

1. Open or pick the tab: `browser_new_tab` or `browser_list_tabs`. The tab must be in this agent's workspace.
2. Start before the first action. Default to `outputPath: ~/Movies/paseo-qa/<short-flow-name>-<YYYYMMDD-HHMM>.mp4` (expand `~` to an absolute path; the file must not already exist), and default `fps` to 5. Use up to 15 fps for animation-heavy flows. Set `maxSeconds` above the expected session length (default 600).
3. Drive the flow with the normal `browser_*` tools.
4. Always call stop, including when the flow fails. A failed flow is still evidence. If you forget, the recorder stops by itself when the tab closes, the agent closes, or `maxSeconds` passes, and the player still appears in the chat.

Known Paseo quirk: in a background tab, the first `browser_type` right after a navigation can be silently dropped. Confirm typed values with `browser_snapshot` or `browser_evaluate` and retype when needed, so the video shows the real flow.

## 3. Verify and report

`browser_record_stop` returns `outputPath`, `durationSeconds`, `width`, `height`, `sizeBytes`, `captures`, `fps`, `stoppedBy` and `timelinePublished`. Check that the duration is roughly the session's real length and that `captures` is more than a handful. If it returns an error, report it; `stoppedBy: capture_failed` with `screenshot_no_frame` in `detail` means Paseo could not screenshot the hidden tab.

To spot-check the content, build a contact sheet and look at it:

```bash
ffmpeg -v error -y -i <file> -vf "select='not(mod(n\,25))',scale=480:-2,tile=4x3" -frames:v 1 -update 1 /tmp/qa-contact.png
```

Report the file path, duration, resolution and size, and mention that the video plays in the chat card above. If the user wants it in Finder, `open -R <file>` reveals it.

## Limits

- Timed screenshots, not true video: 1–15 fps, frames capped at `maxWidth` (default 1280px), no audio.
- Needs `ffmpeg` and `ffprobe` on the daemon's PATH, and the Paseo desktop app open.
