import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join } from "node:path";

const DAEMON_URL = process.env.PASEO_RECORDER_DAEMON_URL ?? "http://127.0.0.1:6767";
// ponytail: fixed 1280px cap keeps ffmpeg cheap at 2x DPI; make it an arg if someone needs full res.
const MAX_WIDTH = 1280;
const MAX_CONSECUTIVE_FAILURES = 10;
const GONE_CODES = new Set(["browser_tab_not_found", "browser_tab_closed", "browser_no_host"]);

export interface StartInput {
  browserId: string;
  fps?: number;
  outputPath?: string;
  maxSeconds?: number;
  sessionId?: string;
}

export interface RecordingResult {
  browserId: string;
  outputPath: string;
  frames: number;
  captures: number;
  fps: number;
  durationSeconds: number;
  stoppedBy: string;
  error?: string;
}

interface Recording {
  browserId: string;
  callerAgentId: string;
  workspaceId: string;
  sessionId?: string;
  outputPath: string;
  fps: number;
  startedAt: number;
  frames: number;
  captures: number;
  stoppedAt: number | null;
  ffmpeg: ChildProcess | null;
  ffmpegError: string;
  stopReason: string | null;
  loop: Promise<void>;
  maxTimer: ReturnType<typeof setTimeout>;
  result: Promise<RecordingResult> | null;
}

class DaemonToolError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

// Calls a Paseo MCP tool on the daemon's loopback agent endpoint as `callerAgentId`.
// The endpoint is stateless, so no initialize handshake is needed.
async function callDaemonTool(
  callerAgentId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ content: Array<{ type: string; data?: string; text?: string }>; structuredContent?: any }> {
  const response = await fetch(
    `${DAEMON_URL}/mcp/agents${callerAgentId ? `?callerAgentId=${encodeURIComponent(callerAgentId)}` : ""}`,
    {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      signal: AbortSignal.timeout(20_000),
    },
  );
  const text = await response.text();
  if (!response.ok) throw new DaemonToolError(`daemon ${response.status}: ${text.slice(0, 200)}`, "http");
  const dataLine = text.split("\n").find((line) => line.startsWith("data: "));
  const message = JSON.parse(dataLine ? dataLine.slice(6) : text);
  if (message.error) throw new DaemonToolError(message.error.message, "rpc");
  const result = message.result;
  if (result.structuredContent?.ok === false) {
    const error = result.structuredContent.error ?? {};
    throw new DaemonToolError(error.message ?? "browser tool failed", error.code ?? "unknown");
  }
  if (result.isError) throw new DaemonToolError(result.content?.[0]?.text ?? "tool error", "unknown");
  return result;
}

// Browser tools are workspace-scoped, so borrow the most recently updated agent of each
// working directory until one of them can see the tab.
async function resolveTabOwner(browserId: string): Promise<{ callerAgentId: string; workspaceId: string }> {
  const listed = await callDaemonTool("", "list_agents", {});
  const agents: Array<{ id: string; cwd: string; updatedAt: string; archivedAt?: string | null }> =
    listed.structuredContent?.agents ?? [];
  agents.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const tried = new Set<string>();
  for (const agent of agents) {
    if (agent.archivedAt || tried.has(agent.cwd)) continue;
    tried.add(agent.cwd);
    const tabs = await callDaemonTool(agent.id, "browser_list_tabs", {}).catch(() => null);
    const tab = tabs?.structuredContent?.result?.tabs?.find(
      (entry: { browserId: string }) => entry.browserId === browserId,
    );
    if (tab) return { callerAgentId: agent.id, workspaceId: tab.workspaceId };
  }
  throw new Error(`No open Paseo browser tab ${browserId} found in any active workspace.`);
}

function pngSize(png: Buffer): { width: number; height: number } {
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

function even(value: number): number {
  return Math.max(2, Math.floor(value / 2) * 2);
}

function spawnEncoder(recording: Recording, firstFrame: Buffer): ChildProcess {
  const { width, height } = pngSize(firstFrame);
  const outWidth = even(Math.min(MAX_WIDTH, width));
  const outHeight = even((height * outWidth) / width);
  // Output size is fixed from the first frame; later frames (e.g. after browser_resize) are
  // letterboxed. Captures keep an alpha channel (unpainted page background is transparent),
  // so composite them onto white or they encode as black.
  const size = `${outWidth}x${outHeight}`;
  const filter =
    `color=white:s=${size}:r=${recording.fps}[bg];` +
    `[0:v]format=rgba,scale=${outWidth}:${outHeight}:force_original_aspect_ratio=decrease,` +
    `pad=${outWidth}:${outHeight}:(ow-iw)/2:(oh-ih)/2:color=white@0[fg];` +
    `[bg][fg]overlay=shortest=1,format=yuv420p`;
  const codec =
    extname(recording.outputPath).toLowerCase() === ".webm"
      ? ["-c:v", "libvpx-vp9", "-b:v", "0", "-crf", "40", "-deadline", "realtime", "-cpu-used", "8"]
      : ["-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-movflags", "+faststart"];
  const child = spawn(
    "ffmpeg",
    [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "image2pipe", "-c:v", "png", "-framerate", String(recording.fps), "-i", "-",
      "-filter_complex", filter, ...codec, recording.outputPath,
    ],
    { stdio: ["pipe", "ignore", "pipe"] },
  );
  child.stderr?.on("data", (chunk) => {
    recording.ffmpegError = (recording.ffmpegError + chunk).slice(-2000);
  });
  child.stdin?.on("error", () => {});
  child.on("error", (error) => {
    recording.ffmpegError += String(error);
    recording.stopReason ??= "ffmpeg_failed";
  });
  return child;
}

async function writeFrame(recording: Recording, frame: Buffer): Promise<boolean> {
  recording.ffmpeg ??= spawnEncoder(recording, frame);
  const stdin = recording.ffmpeg.stdin;
  if (!stdin || stdin.destroyed || recording.ffmpeg.exitCode !== null) {
    recording.stopReason ??= "ffmpeg_failed";
    return false;
  }
  if (!stdin.write(frame)) await once(stdin, "drain");
  recording.frames += 1;
  return true;
}

async function runCaptureLoop(recording: Recording, onGone: (reason: string) => void): Promise<void> {
  const interval = 1000 / recording.fps;
  let lastFrame: Buffer | null = null;
  let failures = 0;
  while (!recording.stopReason) {
    try {
      const shot = await callDaemonTool(recording.callerAgentId, "browser_screenshot", {
        browserId: recording.browserId,
      });
      const image = shot.content.find((item) => item.type === "image")?.data;
      if (!image) throw new DaemonToolError("screenshot had no image", "no_image");
      lastFrame = Buffer.from(image, "base64");
      recording.captures += 1;
      failures = 0;
    } catch (error) {
      failures += 1;
      const code = error instanceof DaemonToolError ? error.code : "unknown";
      if (GONE_CODES.has(code) || failures >= MAX_CONSECUTIVE_FAILURES) {
        onGone(GONE_CODES.has(code) ? code : `capture_failed: ${(error as Error).message}`);
        break;
      }
    }
    // Pad with the last frame so video time tracks wall-clock time even when captures run slow,
    // up to the moment stop was requested.
    const due = Math.floor(((recording.stoppedAt ?? Date.now()) - recording.startedAt) / interval) + 1;
    while (lastFrame && recording.frames < due) {
      if (!(await writeFrame(recording, lastFrame))) return;
    }
    if (recording.stopReason) break;
    const wait = recording.startedAt + recording.frames * interval - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

export class Recorder {
  private readonly active = new Map<string, Recording>();
  private readonly finished = new Map<string, Promise<RecordingResult>>();

  async start(input: StartInput): Promise<{ browserId: string; outputPath: string; fps: number; maxSeconds: number }> {
    if (this.active.has(input.browserId)) {
      throw new Error(`Tab ${input.browserId} is already recording. Call browser_record_stop first.`);
    }
    const fps = Math.min(15, Math.max(1, Math.round(input.fps ?? 5)));
    const maxSeconds = Math.min(3600, Math.max(5, Math.round(input.maxSeconds ?? 600)));
    const outputPath =
      input.outputPath ??
      join(tmpdir(), "paseo-recordings", `${input.browserId.slice(0, 8)}-${Date.now()}.mp4`);
    if (!isAbsolute(outputPath)) throw new Error("outputPath must be absolute.");
    if (![".mp4", ".webm"].includes(extname(outputPath).toLowerCase())) {
      throw new Error("outputPath must end in .mp4 or .webm.");
    }
    if (existsSync(outputPath)) throw new Error(`outputPath already exists: ${outputPath}`);
    mkdirSync(dirname(outputPath), { recursive: true });

    const owner = await resolveTabOwner(input.browserId);
    const recording: Recording = {
      browserId: input.browserId,
      ...owner,
      sessionId: input.sessionId,
      outputPath,
      fps,
      startedAt: Date.now(),
      frames: 0,
      captures: 0,
      stoppedAt: null,
      ffmpeg: null,
      ffmpegError: "",
      stopReason: null,
      loop: Promise.resolve(),
      maxTimer: setTimeout(() => void this.stop(input.browserId, "max_seconds"), maxSeconds * 1000),
      result: null,
    };
    this.finished.delete(input.browserId);
    this.active.set(input.browserId, recording);
    recording.loop = runCaptureLoop(recording, (reason) => void this.stop(input.browserId, reason));
    console.log(`[recorder] start ${input.browserId} -> ${outputPath} @${fps}fps (agent ${owner.callerAgentId})`);
    return { browserId: input.browserId, outputPath, fps, maxSeconds };
  }

  stop(browserId: string, reason = "stop_tool"): Promise<RecordingResult> {
    const recording = this.active.get(browserId);
    if (!recording) {
      const done = this.finished.get(browserId);
      if (done) return done;
      return Promise.reject(new Error(`Tab ${browserId} is not recording.`));
    }
    if (recording.result) return recording.result;
    recording.stopReason ??= reason;
    recording.stoppedAt ??= Date.now();
    clearTimeout(recording.maxTimer);
    recording.result = (async () => {
      await recording.loop;
      const ffmpeg = recording.ffmpeg;
      if (ffmpeg && ffmpeg.exitCode === null) {
        const exited = once(ffmpeg, "close");
        ffmpeg.stdin?.end();
        await exited;
      }
      this.active.delete(browserId);
      const result: RecordingResult = {
        browserId,
        outputPath: recording.outputPath,
        frames: recording.frames,
        captures: recording.captures,
        fps: recording.fps,
        durationSeconds: recording.frames / recording.fps,
        stoppedBy: recording.stopReason ?? reason,
      };
      if (!ffmpeg) result.error = "No frames were captured; no file was written.";
      else if (ffmpeg.exitCode !== 0) result.error = `ffmpeg exited ${ffmpeg.exitCode}: ${recording.ffmpegError.trim()}`;
      console.log(`[recorder] stop ${browserId}: ${JSON.stringify(result)}`);
      return result;
    })();
    this.finished.set(browserId, recording.result);
    return recording.result;
  }

  stopWhere(predicate: (recording: { workspaceId: string; callerAgentId: string; sessionId?: string }) => boolean, reason: string): Promise<unknown> {
    const matching = [...this.active.values()].filter(predicate);
    return Promise.allSettled(matching.map((recording) => this.stop(recording.browserId, reason)));
  }
}
