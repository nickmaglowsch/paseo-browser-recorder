import { randomUUID } from "node:crypto";
import { lstatSync, promises as fsp, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join } from "node:path";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import {
  RECORDING_TIMELINE_KIND,
  RECORDING_TIMELINE_VERSION,
  type RecordingTimelineData,
} from "../shared/recording";
import { AuxDeadlineController, FrameEncoder, probeDuration, renderPoster, type EncoderOptions } from "./encoder";
import { createStagingFile, OutputExistsError, publishExclusive, type FileIdentity } from "./files";
import { defaultCacheDir, mimeTypeFor, type RecordingStore, type RecordingTimelineItem } from "./store";

type Paseo = AgentToolContext["paseo"];

const MAX_CONSECUTIVE_FAILURES = 10;
const GONE_CODES = new Set(["browser_tab_not_found", "browser_tab_closed", "browser_no_host"]);
const DEFAULT_DAEMON_URL = "http://127.0.0.1:6767";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const MAX_FINISHED = 50;
const MAX_MESSAGE = 200;
const MAX_OUTPUT_PATH = 4096;
/**
 * Paseo sends SIGTERM to the plugin worker 2s after shutdown starts. Shutdown
 * returns by this many ms, and ffmpeg is reaped SHUTDOWN_REAP_MARGIN_MS before.
 */
export const SHUTDOWN_DEADLINE_MS = 1_400;
const SHUTDOWN_REAP_MARGIN_MS = 100;
/** Largest timeline item data the recorder appends, in UTF-8 bytes. */
export const MAX_TIMELINE_DATA_BYTES = 60 * 1024;

export const STOP_CODES = [
  "stop_tool",
  "max_seconds",
  "browser_tab_closed",
  "browser_tab_not_found",
  "browser_no_host",
  "capture_failed",
  "ffmpeg_failed",
  "agent_closed",
  "agent_archived",
  "workspace_archived",
  "plugin_stopped",
] as const;
export type StopCode = (typeof STOP_CODES)[number];

function stopCode(value: string): StopCode {
  return (STOP_CODES as readonly string[]).includes(value) ? (value as StopCode) : "capture_failed";
}

export const LIMITS = {
  fps: { min: 1, max: 15, default: 5 },
  maxSeconds: { min: 5, max: 3600, default: 600 },
  maxWidth: { min: 320, max: 3840, default: 1280 },
} as const;

function clamp(value: number | undefined, limit: { min: number; max: number; default: number }): number {
  if (value === undefined || !Number.isFinite(value)) return limit.default;
  return Math.min(limit.max, Math.max(limit.min, Math.round(value)));
}

/**
 * Removes credentials, bearer tokens and URLs from a message meant for logs or
 * tool results, collapses whitespace and caps its length.
 */
export function sanitizeMessage(text: unknown, secrets: Array<string | null | undefined> = [], max = MAX_MESSAGE): string {
  let out = String(text ?? "");
  for (const secret of secrets) {
    if (secret && secret.length >= 4) out = out.split(secret).join("[redacted]");
  }
  out = out
    .replace(/\bbearer\s+[^\s"',;]+/gi, "Bearer [redacted]")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, "[url]")
    .replace(
      /\b(token|credential|authorization|api[_-]?key|password|secret|callerAgentId)(["']?\s*[:=]\s*["']?)[^\s"'&,;]+/gi,
      "$1$2[redacted]",
    )
    .replace(/\s+/g, " ")
    .trim();
  return out.length > max ? `${out.slice(0, max - 1)}…` : out;
}

/**
 * Turns `127.0.0.1:6767`, `ws://...` or `http://...` into an http(s) origin.
 * Wildcard binds are rewritten to loopback: 0.0.0.0 to 127.0.0.1, [::] to [::1].
 */
export function normalizeDaemonUrl(listen: string): string | null {
  let value = listen.trim();
  if (!value) return null;
  if (/^ws:\/\//i.test(value)) value = `http://${value.slice(5)}`;
  else if (/^wss:\/\//i.test(value)) value = `https://${value.slice(6)}`;
  else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    if (value.startsWith("/")) return null; // unix socket
    value = `http://${value}`;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.hostname === "0.0.0.0") url.hostname = "127.0.0.1";
  else if (url.hostname === "[::]") url.hostname = "[::1]";
  return url.origin;
}

/** The URL's origin when it is plain http(s) on a loopback host, else null. */
export function loopbackOrigin(daemonUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(daemonUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  return LOOPBACK_HOSTS.has(url.hostname.toLowerCase()) ? url.origin : null;
}

/** Env override, then the daemon's paseo.pid `listen`, then the default port. */
export function resolveDaemonUrl(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.PASEO_RECORDER_DAEMON_URL?.trim();
  if (override) return normalizeDaemonUrl(override) ?? override;
  try {
    const home = env.PASEO_HOME ?? join(homedir(), ".paseo");
    const pid = JSON.parse(readFileSync(join(home, "paseo.pid"), "utf8")) as { listen?: unknown };
    if (typeof pid.listen === "string") {
      const url = normalizeDaemonUrl(pid.listen);
      if (url) return url;
    }
  } catch {
    // No pid file: fall through.
  }
  return DEFAULT_DAEMON_URL;
}

/**
 * Bearer token for the daemon's loopback agent endpoint: an env override, then
 * the daemon's own `local-credential` file. Desktop-managed daemons reject
 * unauthenticated calls. The value is never logged.
 */
export function resolveDaemonToken(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.PASEO_RECORDER_DAEMON_TOKEN) return env.PASEO_RECORDER_DAEMON_TOKEN.trim() || null;
  try {
    const home = env.PASEO_HOME ?? join(homedir(), ".paseo");
    return readFileSync(join(home, "local-credential"), "utf8").trim() || null;
  } catch {
    return null;
  }
}

export class DaemonToolError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

interface ToolCallResult {
  content: Array<{ type: string; data?: string; text?: string }>;
  structuredContent?: any;
}

export interface CallOptions {
  /** Aborts the request, e.g. when the recording stops. */
  signal?: AbortSignal;
  daemonUrl?: string;
  token?: string | null;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

function errnoCode(error: unknown): string | null {
  const cause = (error as { cause?: { code?: unknown } })?.cause;
  const code = cause?.code ?? (error as { code?: unknown })?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,40}$/.test(code) ? code : null;
}

/**
 * Calls a Paseo browser tool on the daemon's agent MCP endpoint as
 * `callerAgentId`. Only loopback http(s) origins are called, redirects are
 * refused, and the credential never appears in an error message.
 */
export async function callDaemonTool(
  callerAgentId: string,
  name: string,
  args: Record<string, unknown>,
  options: CallOptions = {},
): Promise<ToolCallResult> {
  const origin = loopbackOrigin(options.daemonUrl ?? resolveDaemonUrl());
  if (!origin) {
    throw new DaemonToolError(
      "The Paseo daemon address is not a loopback http(s) address. The recorder only calls the local daemon.",
      "non_loopback",
    );
  }
  const token = options.token !== undefined ? options.token : resolveDaemonToken();
  const clean = (text: unknown) => sanitizeMessage(text, [token, callerAgentId]);
  const external = options.signal;
  if (external?.aborted) throw new DaemonToolError("The request was canceled.", "aborted");
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, options.timeoutMs ?? 20_000);
  const onAbort = () => controller.abort();
  external?.addEventListener("abort", onAbort, { once: true });
  const doFetch = options.fetch ?? fetch;
  let status: number;
  let text: string;
  try {
    const url = new URL("/mcp/agents", origin);
    url.searchParams.set("callerAgentId", callerAgentId);
    const response = await doFetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      redirect: "error",
      signal: controller.signal,
    });
    status = response.status;
    text = await response.text();
  } catch (error) {
    if (external?.aborted) throw new DaemonToolError("The request was canceled.", "aborted");
    if (timedOut) throw new DaemonToolError("The Paseo daemon did not answer in time.", "timeout");
    const code = errnoCode(error);
    throw new DaemonToolError(`Could not reach the local Paseo daemon${code ? ` (${code})` : ""}.`, "unreachable");
  } finally {
    clearTimeout(timer);
    external?.removeEventListener("abort", onAbort);
  }
  if (status === 401) {
    throw new DaemonToolError(
      "The Paseo daemon rejected the recorder (401). Set PASEO_RECORDER_DAEMON_TOKEN if the daemon uses a custom credential.",
      "unauthorized",
    );
  }
  if (status < 200 || status >= 300) throw new DaemonToolError(`The Paseo daemon answered HTTP ${status}.`, "http");
  let message: any;
  try {
    const dataLine = text.split("\n").find((line) => line.startsWith("data: "));
    message = JSON.parse(dataLine ? dataLine.slice(6) : text);
  } catch {
    throw new DaemonToolError("The Paseo daemon sent an unreadable answer.", "bad_response");
  }
  if (message?.error) throw new DaemonToolError(clean(message.error.message ?? "rpc error"), "rpc");
  const result = message?.result as (ToolCallResult & { isError?: boolean }) | undefined;
  if (!result) throw new DaemonToolError("The Paseo daemon sent an empty answer.", "bad_response");
  if (result.structuredContent?.ok === false) {
    const error = result.structuredContent.error ?? {};
    const code = typeof error.code === "string" && /^[a-z0-9_]{1,64}$/i.test(error.code) ? error.code : "unknown";
    throw new DaemonToolError(clean(error.message ?? "browser tool failed"), code);
  }
  if (result.isError) throw new DaemonToolError(clean(result.content?.[0]?.text ?? "tool error"), "unknown");
  return result;
}

export interface StartInput {
  browserId: string;
  fps?: number;
  outputPath?: string;
  maxSeconds?: number;
  maxWidth?: number;
}

export interface Caller {
  agentId: string;
  workspaceId: string | null;
  paseo: Paseo | null;
}

export interface Requester {
  agentId: string;
  workspaceId: string | null;
}

export interface RecordingResult {
  browserId: string;
  recordingId: string | null;
  outputPath: string;
  frames: number;
  captures: number;
  fps: number;
  width: number;
  height: number;
  sizeBytes: number;
  durationSeconds: number;
  stoppedBy: StopCode;
  /** True once the inline player was added to the agent's chat. */
  timelinePublished: boolean;
  error?: string;
  /** Short diagnostic, e.g. why captures failed. */
  detail?: string;
}

interface Owner {
  browserId: string;
  callerAgentId: string;
  workspaceId: string | null;
}

interface PendingStart extends Owner {
  outputPath: string;
  fps: number;
  abort: AbortController;
  canceled: boolean;
  cancelReason: StopCode | null;
}

interface Recording extends Owner {
  paseo: Paseo | null;
  outputPath: string;
  stagingPath: string;
  fps: number;
  createdAt: number;
  firstCaptureAt: number | null;
  captures: number;
  stoppedAt: number | null;
  encoder: FrameEncoder;
  lastPng: Buffer | null;
  lastError: string | null;
  stopReason: StopCode | null;
  abort: AbortController;
  loop: Promise<void>;
  maxTimer: ReturnType<typeof setTimeout>;
  result: Promise<RecordingResult> | null;
}

interface Finished {
  workspaceId: string | null;
  callerAgentId: string;
  result: Promise<RecordingResult>;
}

export type CallTool = (
  callerAgentId: string,
  name: string,
  args: Record<string, unknown>,
  options?: CallOptions,
) => Promise<ToolCallResult>;

export interface RecorderOptions {
  store?: RecordingStore | null;
  /** Replaces the daemon call, for tests. */
  callTool?: CallTool;
  /** Private folder for in-progress files. Default: <cache>/staging. */
  stagingDir?: string;
  encoder?: EncoderOptions;
  /** Delays before each try to add a pending player to a reopened agent. */
  timelineFlushDelaysMs?: number[];
}

/** Sleeps `ms`, or less when `signal` aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

function mayAct(owner: Owner | Finished, requester: Requester): boolean {
  return (
    owner.callerAgentId === requester.agentId ||
    (owner.workspaceId !== null && owner.workspaceId === requester.workspaceId)
  );
}

export class Recorder {
  private readonly pending = new Map<string, PendingStart>();
  private readonly active = new Map<string, Recording>();
  private readonly finished = new Map<string, Finished>();
  private readonly flushTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly flushing = new Set<string>();
  private readonly store: RecordingStore | null;
  private readonly callTool: CallTool;
  private readonly stagingDir: string;
  private readonly encoderOptions: EncoderOptions;
  private readonly flushDelays: number[];
  /** Timeline item IDs being appended by publish, which a flush must skip. */
  private readonly publishing = new Set<string>();
  /** Aborts and tracks auxiliary ffprobe/poster children on plugin shutdown. */
  private readonly auxCancel = new AuxDeadlineController();
  private readonly auxTasks = new Set<Promise<unknown>>();
  private paseo: Paseo | null = null;
  private shuttingDown = false;
  /** Date.now() time by which ffmpeg must be reaped, once shutdown started. */
  private encoderDeadline: number | undefined;

  constructor(options: RecorderOptions = {}) {
    this.store = options.store ?? null;
    this.callTool = options.callTool ?? callDaemonTool;
    this.stagingDir = options.stagingDir ?? join(options.store?.dir ?? defaultCacheDir(), "staging");
    this.encoderOptions = options.encoder ?? {};
    this.flushDelays = options.timelineFlushDelaysMs ?? [1_500, 5_000, 15_000];
  }

  /**
   * Reserves `browserId` before anything is awaited, so two starts for one tab
   * cannot both pass, and stop or shutdown can cancel a start in flight.
   */
  async start(
    input: StartInput,
    caller: Caller,
  ): Promise<{ browserId: string; outputPath: string; fps: number; maxSeconds: number; maxWidth: number }> {
    if (this.shuttingDown) throw new Error("The recorder is shutting down.");
    const browserId = input.browserId;
    if (this.pending.has(browserId) || this.active.has(browserId)) {
      throw new Error(`Tab ${browserId} is already recording. Call browser_record_stop first.`);
    }
    const fps = clamp(input.fps, LIMITS.fps);
    const maxSeconds = clamp(input.maxSeconds, LIMITS.maxSeconds);
    const maxWidth = clamp(input.maxWidth, LIMITS.maxWidth);
    const outputPath =
      input.outputPath ??
      join(tmpdir(), "paseo-recordings", `${browserId.replace(/[^A-Za-z0-9-]/g, "").slice(0, 8) || "tab"}-${Date.now()}-${randomUUID().slice(0, 8)}.mp4`);
    if (!isAbsolute(outputPath)) throw new Error("outputPath must be absolute.");
    if (outputPath.length > MAX_OUTPUT_PATH) throw new Error("outputPath is too long.");
    const extension = extname(outputPath).toLowerCase();
    if (![".mp4", ".webm"].includes(extension)) throw new Error("outputPath must end in .mp4 or .webm.");
    for (const other of [...this.pending.values(), ...this.active.values()]) {
      if (other.outputPath === outputPath) throw new Error("Another recording is already writing to outputPath.");
    }

    if (caller.paseo) this.paseo = caller.paseo;
    const reservation: PendingStart = {
      browserId,
      callerAgentId: caller.agentId,
      workspaceId: caller.workspaceId,
      outputPath,
      fps,
      abort: new AbortController(),
      canceled: false,
      cancelReason: null,
    };
    this.pending.set(browserId, reservation);
    let stagingPath: string | null = null;
    try {
      const checkCanceled = () => {
        if (reservation.canceled) {
          throw new Error(`The recording of ${browserId} was canceled before it started (${reservation.cancelReason}).`);
        }
      };
      if (pathTaken(outputPath)) throw new Error(`outputPath already exists: ${outputPath}`);

      // Browser tools are workspace-scoped: the calling agent must be able to see the tab.
      let workspaceId = caller.workspaceId;
      try {
        const tabs = await this.callTool(caller.agentId, "browser_list_tabs", {}, { signal: reservation.abort.signal });
        checkCanceled();
        const list: Array<{ browserId: string; workspaceId?: string | null }> =
          tabs.structuredContent?.result?.tabs ?? tabs.structuredContent?.tabs ?? [];
        const tab = list.find((entry) => entry.browserId === browserId);
        if (!tab) {
          throw new Error(
            `Browser tab ${browserId} is not open in this agent's workspace. Use browser_list_tabs or browser_new_tab to get a browserId.`,
          );
        }
        workspaceId = tab.workspaceId ?? workspaceId;
      } catch (error) {
        checkCanceled();
        if (error instanceof DaemonToolError) {
          throw new Error(`Could not list browser tabs (${error.code}): ${error.message}`);
        }
        throw error;
      }
      reservation.workspaceId = workspaceId;

      await fsp.mkdir(dirname(outputPath), { recursive: true, mode: 0o700 });
      stagingPath = await createStagingFile(this.stagingDir, extension);
      checkCanceled();

      const recording: Recording = {
        browserId,
        callerAgentId: caller.agentId,
        workspaceId,
        paseo: caller.paseo,
        outputPath,
        stagingPath,
        fps,
        createdAt: Date.now(),
        firstCaptureAt: null,
        captures: 0,
        stoppedAt: null,
        encoder: new FrameEncoder(stagingPath, fps, maxWidth, this.encoderOptions),
        lastPng: null,
        lastError: null,
        stopReason: null,
        abort: reservation.abort,
        loop: Promise.resolve(),
        maxTimer: setTimeout(() => void this.stop(browserId, "max_seconds").catch(() => {}), maxSeconds * 1000),
        result: null,
      };
      stagingPath = null; // The recording owns it now.
      this.active.set(browserId, recording);
      recording.loop = this.captureLoop(recording);
      console.log(`[recorder] start ${browserId} @${fps}fps`);
      return { browserId, outputPath, fps, maxSeconds, maxWidth };
    } finally {
      if (stagingPath) await fsp.rm(stagingPath, { force: true }).catch(() => {});
      if (this.pending.get(browserId) === reservation) this.pending.delete(browserId);
    }
  }

  private async captureLoop(recording: Recording): Promise<void> {
    const interval = 1000 / recording.fps;
    const signal = recording.abort.signal;
    let failures = 0;
    while (!recording.stopReason) {
      const tickStart = performance.now();
      let png: Buffer;
      try {
        const shot = await this.callTool(
          recording.callerAgentId,
          "browser_screenshot",
          { browserId: recording.browserId },
          { signal },
        );
        const image = shot.content.find((item) => item.type === "image")?.data;
        if (!image) throw new DaemonToolError("screenshot had no image", "no_image");
        png = Buffer.from(image, "base64");
      } catch (error) {
        if (recording.stopReason || signal.aborted) break;
        failures += 1;
        const code =
          error instanceof DaemonToolError && /^[a-z0-9_]{1,64}$/i.test(error.code) ? error.code : "unknown";
        const message = sanitizeMessage(error instanceof Error ? error.message : error);
        if (failures === 1) console.warn(`[recorder] capture failed for ${recording.browserId} (${code}): ${message}`);
        if (GONE_CODES.has(code)) {
          void this.stop(recording.browserId, stopCode(code)).catch(() => {});
          break;
        }
        if (failures >= MAX_CONSECUTIVE_FAILURES) {
          recording.lastError = `${code}: ${message}`;
          void this.stop(recording.browserId, "capture_failed").catch(() => {});
          break;
        }
        await pause(Math.max(0, tickStart + interval - performance.now()), signal);
        continue;
      }
      if (recording.stopReason) break;
      const at = performance.now();
      let written = false;
      try {
        written = await recording.encoder.write(png, at);
      } catch {
        written = false;
      }
      if (!written) {
        if (recording.stopReason) break;
        recording.lastError ??= "ffmpeg stopped taking frames.";
        void this.stop(recording.browserId, "ffmpeg_failed").catch(() => {});
        break;
      }
      recording.firstCaptureAt ??= at;
      recording.lastPng = png;
      recording.captures += 1;
      failures = 0;
      if (recording.stopReason) break;
      await pause(Math.max(0, tickStart + interval - performance.now()), signal);
    }
  }

  isRecording(browserId: string): boolean {
    return this.active.has(browserId) || this.pending.has(browserId);
  }

  ownerOf(browserId: string): { callerAgentId: string; workspaceId: string | null } | null {
    const owner = this.pending.get(browserId) ?? this.active.get(browserId) ?? this.finished.get(browserId);
    return owner ? { callerAgentId: owner.callerAgentId, workspaceId: owner.workspaceId } : null;
  }

  /** Stops on behalf of an agent: it must own the recording or share its workspace. */
  stopFor(browserId: string, requester: Requester): Promise<RecordingResult> {
    const owner = this.pending.get(browserId) ?? this.active.get(browserId) ?? this.finished.get(browserId);
    if (owner && !mayAct(owner, requester)) {
      return Promise.reject(new Error(`Tab ${browserId} is being recorded by an agent in another workspace.`));
    }
    if (requester.agentId) this.scheduleTimelineFlush(requester.agentId);
    return this.stop(browserId, "stop_tool");
  }

  /** Stops a pending start or an active recording. Idempotent. */
  stop(browserId: string, reason: StopCode = "stop_tool"): Promise<RecordingResult> {
    const reservation = this.pending.get(browserId);
    if (reservation) return Promise.resolve(this.cancelPending(reservation, reason));
    const recording = this.active.get(browserId);
    if (!recording) {
      const done = this.finished.get(browserId);
      if (done) return done.result;
      return Promise.reject(new Error(`Tab ${browserId} is not recording.`));
    }
    if (recording.result) return recording.result;
    recording.stopReason ??= reason;
    recording.stoppedAt ??= performance.now();
    clearTimeout(recording.maxTimer);
    recording.abort.abort(); // Cancels a screenshot in flight and the pacing sleep.
    recording.result = this.finish(recording).finally(() => {
      if (this.active.get(browserId) === recording) this.active.delete(browserId);
    });
    this.remember(browserId, recording, recording.result);
    return recording.result;
  }

  private cancelPending(reservation: PendingStart, reason: StopCode): RecordingResult {
    if (!reservation.canceled) {
      reservation.canceled = true;
      reservation.cancelReason = reason;
      reservation.abort.abort();
    }
    const result: RecordingResult = {
      browserId: reservation.browserId,
      recordingId: null,
      outputPath: reservation.outputPath,
      frames: 0,
      captures: 0,
      fps: reservation.fps,
      width: 0,
      height: 0,
      sizeBytes: 0,
      durationSeconds: 0,
      stoppedBy: reservation.cancelReason ?? reason,
      timelinePublished: false,
      error: "The recording was canceled before it started; no file was written.",
    };
    this.remember(reservation.browserId, reservation, Promise.resolve(result));
    return result;
  }

  private remember(browserId: string, owner: Owner, result: Promise<RecordingResult>): void {
    this.finished.delete(browserId);
    this.finished.set(browserId, { workspaceId: owner.workspaceId, callerAgentId: owner.callerAgentId, result });
    while (this.finished.size > MAX_FINISHED) {
      const oldest = this.finished.keys().next().value;
      if (oldest === undefined) break;
      this.finished.delete(oldest);
    }
  }

  private async finish(recording: Recording): Promise<RecordingResult> {
    const stoppedBy = recording.stopReason ?? "stop_tool";
    const result: RecordingResult = {
      browserId: recording.browserId,
      recordingId: null,
      outputPath: recording.outputPath,
      frames: 0,
      captures: 0,
      fps: recording.fps,
      width: 0,
      height: 0,
      sizeBytes: 0,
      durationSeconds: 0,
      stoppedBy,
      timelinePublished: false,
    };
    try {
      await recording.loop;
      const stoppedAt = recording.stoppedAt ?? performance.now();
      const encoded = await recording.encoder.finish(stoppedAt, this.encoderDeadline);
      result.captures = recording.captures;
      result.width = encoded.width;
      result.height = encoded.height;
      if (recording.lastError) result.detail = sanitizeMessage(recording.lastError);

      let identity: FileIdentity | null = null;
      if (!recording.encoder.started) {
        result.error = "No frames were captured; no file was written.";
      } else if (encoded.timedOut) {
        result.error = "ffmpeg stopped responding and was killed; no file was written.";
      } else if (encoded.code !== 0) {
        result.error = sanitizeMessage(`ffmpeg exited ${encoded.code ?? encoded.signal}: ${encoded.stderr}`, [], 500);
      } else {
        try {
          const published = await publishExclusive(recording.stagingPath, recording.outputPath);
          identity = published;
          result.sizeBytes = published.size;
        } catch (error) {
          result.error =
            error instanceof OutputExistsError
              ? "outputPath already exists; the recording was not saved."
              : `Could not save the video: ${sanitizeMessage(error instanceof Error ? error.message : error)}`;
        }
      }

      const wallSeconds = recording.firstCaptureAt !== null ? (stoppedAt - recording.firstCaptureAt) / 1000 : 0;
      const probed =
        identity && result.sizeBytes > 0 && !this.shuttingDown
          ? await this.trackAux(probeDuration(recording.outputPath, 15_000, this.auxCancel))
          : null;
      result.durationSeconds = Math.round((probed ?? wallSeconds) * 100) / 100;
      result.frames = Math.max(recording.captures, Math.round(result.durationSeconds * recording.fps));

      if (identity) {
        result.recordingId = randomUUID();
        await this.publish(recording, result, identity);
      }
    } catch (error) {
      result.error ??= `Recording failed: ${sanitizeMessage(error instanceof Error ? error.message : error)}`;
    } finally {
      await fsp.rm(recording.stagingPath, { force: true }).catch(() => {});
    }
    console.log(
      `[recorder] stop ${recording.browserId}: ${result.stoppedBy}, ${result.captures} captures, ${result.durationSeconds}s${result.error ? `, error: ${result.error}` : ""}`,
    );
    return result;
  }

  /** Saves the recording to the index and appends the inline player to the agent's chat. */
  private async publish(recording: Recording, result: RecordingResult, identity: FileIdentity): Promise<void> {
    const recordingId = result.recordingId;
    if (!recordingId) return;
    const data: RecordingTimelineData = {
      recordingId,
      browserId: result.browserId,
      outputPath: result.outputPath,
      fileName: basename(result.outputPath),
      mimeType: mimeTypeFor(result.outputPath),
      durationSeconds: result.durationSeconds,
      frames: result.frames,
      captures: result.captures,
      fps: result.fps,
      width: result.width,
      height: result.height,
      sizeBytes: result.sizeBytes,
      stoppedBy: result.stoppedBy,
      createdAt: new Date(recording.createdAt).toISOString(),
    };
    if (Buffer.byteLength(JSON.stringify(data), "utf8") > MAX_TIMELINE_DATA_BYTES) {
      result.detail = "The chat player was not added: its data is too large.";
      return;
    }
    const item: RecordingTimelineItem = {
      type: "plugin",
      id: `browser-recording-${recordingId}`,
      kind: RECORDING_TIMELINE_KIND,
      version: RECORDING_TIMELINE_VERSION,
      data,
    };
    const agentId = recording.callerAgentId;
    const store = this.store;
    if (store) {
      // The entry and its pending player are committed together before the
      // player is appended, so a card in the chat always has an index entry.
      try {
        const poster =
          recording.lastPng && !this.shuttingDown
            ? await this.trackAux(renderPoster(recording.lastPng, 640, 15_000, this.auxCancel).catch(() => null))
            : null;
        await store.add(data, poster, identity, { agentId, item });
      } catch (error) {
        console.error(`[recorder] could not save recording ${recordingId}: ${sanitizeMessage(error instanceof Error ? error.message : error)}`);
        result.recordingId = null;
        result.detail = "The video was saved, but it could not be indexed, so no chat player was added.";
        return;
      }
    }
    const paseo = recording.paseo ?? this.paseo;
    if (paseo) {
      this.publishing.add(item.id);
      try {
        await paseo.agents.ref(agentId).timeline.append(item);
        result.timelinePublished = true;
      } catch (error) {
        console.warn(
          `[recorder] the chat player for ${recordingId} will be added when the agent reopens: ${sanitizeMessage(error instanceof Error ? error.message : error)}`,
        );
      } finally {
        this.publishing.delete(item.id);
      }
    }
    if (!store) return;
    if (result.timelinePublished) {
      await store.removePendingTimeline(item.id).catch((error: unknown) => {
        console.error(`[recorder] could not clear the pending player for ${recordingId}: ${sanitizeMessage(error instanceof Error ? error.message : error)}`);
      });
    } else if (paseo) {
      // The agent may have reopened (agent.open.before) before this item was
      // committed; that flush found nothing, so try again now.
      this.scheduleTimelineFlush(agentId);
    }
  }

  /**
   * Adds players saved while `agentId` was closed. Never awaited by a hook:
   * it waits a moment so the reopened agent is live, then retries a few times.
   */
  scheduleTimelineFlush(agentId: string, paseo?: Paseo | null): void {
    if (paseo) this.paseo = paseo;
    if (this.shuttingDown || !this.store || !this.store.hasPendingTimeline(agentId)) return;
    if (this.flushing.has(agentId)) return;
    this.flushing.add(agentId);
    const attempt = (index: number) => {
      const timer = setTimeout(async () => {
        this.flushTimers.delete(timer);
        const done = await this.flushPendingTimeline(agentId).catch(() => false);
        if (!done && index + 1 < this.flushDelays.length && !this.shuttingDown) attempt(index + 1);
        else this.flushing.delete(agentId);
      }, this.flushDelays[index] ?? 0);
      timer.unref?.();
      this.flushTimers.add(timer);
    };
    attempt(0);
  }

  private markFinishedPublished(recordingId: string): void {
    for (const done of this.finished.values()) {
      done.result = done.result.then((res) =>
        !res.timelinePublished && res.recordingId === recordingId
          ? { ...res, timelinePublished: true }
          : res,
      );
    }
  }

  /** Appends every pending player for `agentId`. True when none are left. */
  async flushPendingTimeline(agentId: string): Promise<boolean> {
    const store = this.store;
    const paseo = this.paseo;
    if (!store || !paseo) return false;
    let allDone = true;
    for (const pending of store.pendingTimelineFor(agentId)) {
      if (this.publishing.has(pending.item.id)) {
        // publish is appending it right now and clears it when that succeeds.
        allDone = false;
        continue;
      }
      try {
        await paseo.agents.ref(agentId).timeline.append(pending.item);
      } catch {
        allDone = false;
        continue;
      }
      this.markFinishedPublished(pending.item.data.recordingId);
      await store.removePendingTimeline(pending.item.id);
    }
    return allDone;
  }

  /** Stops (or cancels, before they start) every matching recording. */
  stopWhere(predicate: (recording: Owner) => boolean, reason: StopCode): Promise<unknown> {
    const matching = [...this.pending.values(), ...this.active.values()].filter(predicate);
    return Promise.allSettled(matching.map((recording) => this.stop(recording.browserId, reason)));
  }

  private trackAux<T>(task: Promise<T>): Promise<T> {
    this.auxTasks.add(task);
    void task.finally(() => this.auxTasks.delete(task));
    return task;
  }

  /**
   * Refuses new starts, cancels pending ones and finishes active recordings,
   * returning within `deadlineMs`. Backpressured writes are canceled at once and
   * every ffmpeg/ffprobe child is reaped before the deadline, killed if it must be.
   */
  async shutdown(deadlineMs = SHUTDOWN_DEADLINE_MS): Promise<void> {
    const deadline = Date.now() + deadlineMs;
    this.shuttingDown = true;
    const nextEncoderDeadline = deadline - SHUTDOWN_REAP_MARGIN_MS;
    this.encoderDeadline =
      this.encoderDeadline === undefined ? nextEncoderDeadline : Math.min(this.encoderDeadline, nextEncoderDeadline);
    this.auxCancel.abort(deadline);
    for (const timer of this.flushTimers) clearTimeout(timer);
    this.flushTimers.clear();
    this.flushing.clear();
    const recordings = [...this.active.values()];
    for (const recording of recordings) recording.encoder.cancel();
    const stopping = this.stopWhere(() => true, "plugin_stopped");
    const encoderDeadline = this.encoderDeadline;
    await Promise.allSettled([
      ...recordings.map((recording) => recording.encoder.abort(encoderDeadline)),
      within(Promise.allSettled([...this.auxTasks]), Math.max(0, deadline - Date.now())),
    ]);
    await within(stopping, Math.max(0, deadline - Date.now()));
  }
}

/** Resolves when `promise` settles or after `ms`, whichever comes first. */
async function within(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function pathTaken(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}
