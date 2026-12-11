Browser Recorder lets agents record a Paseo browser tab to an MP4 or WebM video while the tab stays in the background. When a recording finishes and is saved to the plugin's index, a video player appears in the agent's chat.

## How it works

The plugin gives agents two tools, `browser_record_start` and `browser_record_stop`. While a recording runs, the plugin takes screenshots of the tab on a timer through Paseo's own `browser_screenshot` tool, as the agent that started it. It stamps each frame with its capture time and streams it once to a local `ffmpeg` process. The video keeps real time: when the page does not change, the last frame is held.

When the recording stops, the plugin saves the video, a small poster image and an index entry, then adds a card to the agent's chat. The card shows the file name, duration, size and frame rate. In Paseo desktop and web, Play loads the video from the daemon and plays it in the chat. On iOS and Android the card shows the poster and the file path.

A recording stops when the agent calls `browser_record_stop`, when `maxSeconds` passes (600 by default), when the tab closes, when ffmpeg fails, when the agent closes or is archived, when the workspace is archived, or when the plugin stops. A recording that stops because its agent closed is still saved to disk. If the agent closes before encoding finishes, the card is queued and appears the next time that agent's chat is opened. If the recording cannot be added to the index, the video stays saved on disk and the tool result gives its path, but no inline player is added.

## Setup

- `ffmpeg` and `ffprobe` on the daemon's `PATH`, with the libx264 encoder for MP4 and libvpx-vp9 for WebM.
- Paseo 0.21.0 or later, with the Paseo desktop app open. The desktop app hosts the browser tabs.
- Browser tools enabled for agents.
- Tested on macOS. Linux should work. Windows is not tested.

Agents get the tools the next time their session opens. Background agents get them too. When the plugin is installed or reloaded, Paseo may wait for an agent's running work to finish before it reopens that agent with the tools. There are no settings.

## Capabilities, data, and limits

- Tool options: `browserId`, `fps` (1 to 15, default 5), `outputPath` (an absolute `.mp4` or `.webm` path that does not exist yet; default is a new file in the system temp folder), `maxSeconds` (5 to 3600) and `maxWidth` (320 to 3840 pixels, default 1280).
- `browser_record_start` is offered to agents with a workspace when general tools are enabled and neither it nor `browser_list_tabs`/`browser_screenshot` is in the agent's disabled-tool list. Because Paseo applies its global browser-tools toggle separately, starting a recording reports an error if browser tools are turned off globally. `browser_record_stop` is offered whenever general tools are enabled and it is not disabled by policy; if a policy disables it, a running recording still stops at `maxSeconds`, or when the tab or agent closes.
- An agent can only record tabs in its own workspace. Stopping a recording, and asking again for the result of one that already stopped, works only for the agent that started it or another agent in the same workspace.
- The video is written to a private folder first, then moved to the path the agent chose. An existing file at that path is never replaced. The finished video is readable only by your user.
- The plugin keeps an index of the latest 200 recordings and their posters in `~/.cache/paseo-browser-recorder/`, readable only by your user.
- To reach the browser tools, the plugin calls the daemon's local agent endpoint. It reads the daemon address from `paseo.pid` and its local credential from `local-credential` in the Paseo home folder. The credential is sent only to a loopback address (`127.0.0.1`, `localhost` or `::1`). The plugin refuses any other daemon address, and refuses redirects. Error messages leave out the credential and URLs.
- Tool results, which include the file path, size and duration, go to the agent's model provider like any other tool result. Video frames are not sent to the agent.
- The card plays and downloads a video by asking the daemon for it in chunks over Paseo's plugin connection, so the video and poster bytes travel to the Paseo app that shows the chat (desktop, web or mobile), including over a remote connection to the daemon. The app names a recording by its ID only and cannot ask for any other file. If the file on disk was moved, replaced or turned into a link, the card treats it as missing.
- The card plays or downloads videos up to 64 MB. For a larger video, use Copy path and open it on the computer that runs the daemon.
- The video is a series of screenshots, not a screen capture: up to 15 frames per second, and no audio, cursor or page scroll animation between frames.
- If the viewport is resized during a recording, later frames are letterboxed to the first frame's size.
- If the browser cannot produce a screenshot, for example while the Paseo window is hidden on some systems, the recording stops after repeated failures and reports why.
