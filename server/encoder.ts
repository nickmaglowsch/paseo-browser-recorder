import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { extname } from "node:path";
import type { Writable } from "node:stream";
import { MkvFrameWriter, mkvHeader } from "./mkv";

export interface PngSize {
  width: number;
  height: number;
}

/** Reads width and height from a PNG's IHDR chunk. */
export function pngSize(png: Buffer): PngSize {
  if (png.length < 24 || png.readUInt32BE(12) !== 0x49484452) {
    throw new Error("Not a PNG image.");
  }
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

function even(value: number): number {
  return Math.max(2, Math.floor(value / 2) * 2);
}

/** Output size: the first frame scaled down to maxWidth, both sides even. */
export function outputSize(first: PngSize, maxWidth: number): PngSize {
  const width = even(Math.min(maxWidth, first.width));
  const height = even((first.height * width) / first.width);
  return { width, height };
}

/**
 * Composites each (possibly transparent) PNG onto white, fits it into the output
 * size, and only then resamples to a constant frame rate, so `fps` repeats cheap
 * opaque frames instead of ffmpeg decoding a PNG twice. The white background
 * comes from the input itself, so there is no infinite source to race EOF, and a
 * frame of a new size (viewport resize) is letterboxed.
 */
export function videoFilter(size: PngSize, fps: number): string {
  const { width, height } = size;
  return (
    "[0:v]format=rgba,split[fg][bgsrc];" +
    "[bgsrc]drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:replace=1[bg];" +
    "[bg][fg]overlay=0:0:format=auto," +
    `scale=${width}:${height}:force_original_aspect_ratio=decrease,` +
    `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=white,` +
    `fps=${fps},format=yuv420p,setsar=1[out]`
  );
}

export function codecArgs(outputPath: string): string[] {
  return extname(outputPath).toLowerCase() === ".webm"
    ? ["-c:v", "libvpx-vp9", "-b:v", "0", "-crf", "40", "-deadline", "realtime", "-cpu-used", "8", "-row-mt", "1"]
    : ["-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-movflags", "+faststart"];
}

export function encoderArgs(outputPath: string, size: PngSize, fps: number): string[] {
  return [
    "-hide_banner", "-loglevel", "error", "-y",
    // Frames arrive as a live Matroska stream stamped with their capture time, so
    // video time tracks real time and each PNG is decoded once.
    "-f", "matroska", "-i", "pipe:0",
    "-filter_complex", videoFilter(size, fps), "-map", "[out]",
    // A viewport resize rebuilds the filter graph, and the old `fps` instance only
    // flushes up to its last input. Output-side CFR fills that gap.
    "-fps_mode", "cfr", "-r", String(fps),
    ...codecArgs(outputPath),
    outputPath,
  ];
}

export interface EncoderResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** ffmpeg had to be killed: a write stalled or it did not exit in time. */
  timedOut: boolean;
  stderr: string;
  width: number;
  height: number;
}

export interface EncoderOptions {
  ffmpegPath?: string;
  /** Longest wait for ffmpeg to take a backpressured frame. */
  writeTimeoutMs?: number;
  /** Longest wait for ffmpeg to finish the file after stdin closes. */
  finishTimeoutMs?: number;
  /** Wait between SIGTERM and SIGKILL. */
  killGraceMs?: number;
}

type WaitOutcome = "drain" | "close" | "error" | "timeout" | "aborted";

/**
 * Waits for a backpressured stream to drain, close or fail, at most `timeoutMs`,
 * or until `signal` aborts. Every listener it adds is removed before it
 * returns, so repeated waits do not pile up listeners.
 */
export async function waitForDrain(stream: Writable, timeoutMs: number, signal?: AbortSignal): Promise<WaitOutcome> {
  if (signal?.aborted) return "aborted";
  let onDrain = () => {};
  let onClose = () => {};
  let onError = () => {};
  let onAbort = () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<WaitOutcome>((resolve) => {
      onDrain = () => resolve("drain");
      onClose = () => resolve("close");
      onError = () => resolve("error");
      onAbort = () => resolve("aborted");
      stream.on("drain", onDrain);
      stream.on("close", onClose);
      stream.on("error", onError);
      signal?.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    });
  } finally {
    clearTimeout(timer);
    stream.removeListener("drain", onDrain);
    stream.removeListener("close", onClose);
    stream.removeListener("error", onError);
    signal?.removeEventListener("abort", onAbort);
  }
}

/** Longest SIGTERM grace and SIGKILL reap waits when a deadline applies. */
export const DEADLINE_KILL_GRACE_MS = 800;
export const DEADLINE_REAP_MS = 400;

interface Budget {
  /** Wait for ffmpeg to exit on its own after stdin closes. */
  finishMs: number;
  /** Wait between SIGTERM and SIGKILL. */
  graceMs: number;
  /** Wait for the SIGKILLed child to be reaped. */
  reapMs: number;
}

/** Resolves true when `promise` settles within `ms`, false otherwise. */
async function within(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Streams PNG frames into one ffmpeg process. ffmpeg starts on the first frame. */
export class FrameEncoder {
  private child: ChildProcess | null = null;
  private stderr = "";
  private spawnError = "";
  private closed: Promise<unknown> = Promise.resolve();
  private exited: Promise<unknown> = Promise.resolve();
  private timedOut = false;
  /** Aborts backpressure waits at once, e.g. on plugin shutdown. */
  private readonly cancelation = new AbortController();
  private readonly mkv = new MkvFrameWriter();
  private firstAt = 0;
  private lastPng: Buffer | null = null;
  private readonly ffmpegPath: string;
  private readonly writeTimeoutMs: number;
  private readonly finishTimeoutMs: number;
  private readonly killGraceMs: number;
  size: PngSize | null = null;
  framesWritten = 0;

  constructor(
    readonly outputPath: string,
    readonly fps: number,
    readonly maxWidth: number,
    options: EncoderOptions = {},
  ) {
    this.ffmpegPath = options.ffmpegPath ?? process.env.PASEO_RECORDER_FFMPEG ?? "ffmpeg";
    this.writeTimeoutMs = options.writeTimeoutMs ?? 5_000;
    this.finishTimeoutMs = options.finishTimeoutMs ?? 10_000;
    this.killGraceMs = options.killGraceMs ?? 2_000;
  }

  /** Media time of the last frame written, in seconds. */
  get lastFrameSeconds(): number {
    return Math.max(0, this.mkv.lastTimeMs) / 1000;
  }

  /** Length of one output frame, in milliseconds. */
  get frameMs(): number {
    return 1000 / this.fps;
  }

  /** True once cancel() or abort() was called: writes return false at once. */
  get canceled(): boolean {
    return this.cancelation.signal.aborted;
  }

  get started(): boolean {
    return this.child !== null;
  }

  get failed(): boolean {
    const child = this.child;
    return (
      this.timedOut ||
      this.spawnError !== "" ||
      (child !== null && (child.exitCode !== null || child.signalCode !== null))
    );
  }

  private spawn(first: Buffer, at: number): ChildProcess {
    const firstSize = pngSize(first);
    this.size = outputSize(firstSize, this.maxWidth);
    this.firstAt = at;
    const child = spawn(this.ffmpegPath, encoderArgs(this.outputPath, this.size, this.fps), {
      stdio: ["pipe", "ignore", "pipe"],
    });
    this.closed = once(child, "close").catch(() => undefined);
    this.exited = once(child, "exit").catch(() => undefined);
    child.stderr?.on("data", (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString()).slice(-4000);
    });
    child.stdin?.on("error", () => {});
    child.on("error", (error) => {
      this.spawnError = String(error);
    });
    child.stdin?.write(mkvHeader(firstSize.width, firstSize.height, this.frameMs));
    return child;
  }

  /**
   * Writes one PNG captured at `at` (ms, any monotonic clock). Returns false once
   * ffmpeg is gone, or after killing it when it took no input for writeTimeoutMs.
   */
  async write(png: Buffer, at = performance.now()): Promise<boolean> {
    if (this.failed || this.canceled) return false;
    this.child ??= this.spawn(png, at);
    const stdin = this.child.stdin;
    if (this.failed || !stdin || stdin.destroyed || !stdin.writable) return false;
    let ok: boolean;
    try {
      ok = stdin.write(this.mkv.frame(png, at - this.firstAt));
    } catch {
      return false;
    }
    this.lastPng = png;
    this.framesWritten += 1;
    if (!ok) {
      const outcome = await waitForDrain(stdin, this.writeTimeoutMs, this.cancelation.signal);
      if (outcome === "aborted") return false;
      if (outcome === "timeout") {
        this.timedOut = true;
        await this.terminate(this.budget());
        return false;
      }
    }
    return !this.failed && !this.canceled;
  }

  /**
   * The waits for finish and terminate. With `deadline` (a Date.now() time) they
   * are cut so ffmpeg is gone by then: at most DEADLINE_REAP_MS to reap a
   * SIGKILLed child, DEADLINE_KILL_GRACE_MS of SIGTERM grace, and whatever is
   * left for ffmpeg to finish the file by itself.
   */
  private budget(deadline?: number): Budget {
    if (deadline === undefined) {
      return { finishMs: this.finishTimeoutMs, graceMs: this.killGraceMs, reapMs: Math.max(5_000, this.killGraceMs) };
    }
    const remaining = Math.max(0, deadline - Date.now());
    const reapMs = Math.min(DEADLINE_REAP_MS, remaining);
    const graceMs = Math.max(0, Math.min(this.killGraceMs, DEADLINE_KILL_GRACE_MS, remaining - reapMs));
    const finishMs = Math.max(0, Math.min(this.finishTimeoutMs, remaining - reapMs - graceMs));
    return { finishMs, graceMs, reapMs };
  }

  private get running(): boolean {
    const child = this.child;
    return child !== null && child.exitCode === null && child.signalCode === null;
  }

  /** SIGTERM, then SIGKILL after graceMs; waits up to reapMs for the child to be reaped. */
  private async terminate(budget: Budget): Promise<void> {
    const child = this.child;
    if (!child || !this.running) return;
    child.kill("SIGTERM");
    if (budget.graceMs > 0 && (await within(this.exited, budget.graceMs))) return;
    if (!this.running) return;
    child.kill("SIGKILL");
    await within(this.exited, budget.reapMs);
  }

  /** Closes stdin, waits up to finishMs for ffmpeg to exit, then kills it. */
  private async closeAndWait(budget: Budget): Promise<void> {
    const child = this.child;
    if (!child) return;
    if (this.running) {
      try {
        child.stdin?.end();
      } catch {
        // Already closed.
      }
    }
    if (!(await within(this.closed, budget.finishMs))) {
      if (this.running) this.timedOut = true;
      await this.terminate(budget);
    }
  }

  /** Makes every pending and later write return false at once. Synchronous. */
  cancel(): void {
    this.cancelation.abort();
  }

  /**
   * Cancels writes and makes sure ffmpeg has exited and been reaped by
   * `deadline` (a Date.now() time): stdin is closed so it can finish the file,
   * then SIGTERM, then SIGKILL.
   */
  async abort(deadline: number): Promise<void> {
    this.cancel();
    await this.closeAndWait(this.budget(deadline));
  }

  /**
   * Closes stdin and waits for ffmpeg to finish the file, at most finishTimeoutMs
   * before it is killed. With `holdUntil` (same clock as `write`), first sends one
   * more copy of the last PNG so its frame ends exactly then: video length
   * matches wall-clock time even when the page stopped changing. With
   * `deadline` (a Date.now() time), every wait is cut so ffmpeg is reaped by then.
   */
  async finish(holdUntil?: number, deadline?: number): Promise<EncoderResult> {
    const child = this.child;
    if (child && this.lastPng && holdUntil !== undefined && !this.failed && !this.canceled) {
      const finalMs = holdUntil - this.firstAt - this.frameMs;
      if (finalMs > this.mkv.lastTimeMs) await this.write(this.lastPng, this.firstAt + finalMs);
    }
    if (child) {
      const budget = this.budget(deadline);
      await this.closeAndWait(budget);
      // stdio may close a moment after exit.
      await within(this.closed, deadline === undefined ? this.killGraceMs : Math.max(0, deadline - Date.now()));
    }
    return {
      code: child ? child.exitCode : null,
      signal: child ? child.signalCode : null,
      timedOut: this.timedOut,
      stderr: (this.spawnError ? `${this.spawnError}\n` : "") + this.stderr.trim(),
      width: this.size?.width ?? 0,
      height: this.size?.height ?? 0,
    };
  }

  /** Kills ffmpeg now and waits for it to be reaped. */
  async kill(): Promise<void> {
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGKILL");
    await within(this.exited, 5_000);
  }
}

/** Runs a short ffmpeg/ffprobe command and collects stdout. */
const AUX_TERM_GRACE_MS = 100;
const AUX_REAP_RESERVE_MS = 50;

/**
 * Cancellation handle for auxiliary commands (ffprobe/poster). Supports
 * tightening the termination deadline when overlapping shutdowns arrive.
 */
export interface AuxCancellation {
  readonly aborted: boolean;
  readonly deadline: number | null;
  onUpdate(listener: (deadline: number | null) => void): () => void;
}

export class AuxDeadlineController implements AuxCancellation {
  private _aborted = false;
  private _deadline: number | null = null;
  private readonly listeners = new Set<(deadline: number | null) => void>();

  get aborted(): boolean {
    return this._aborted;
  }

  get deadline(): number | null {
    return this._deadline;
  }

  abort(deadline?: number): void {
    this._aborted = true;
    if (deadline !== undefined) {
      this._deadline = this._deadline === null ? deadline : Math.min(this._deadline, deadline);
    }
    for (const listener of [...this.listeners]) listener(this._deadline);
  }

  onUpdate(listener: (deadline: number | null) => void): () => void {
    this.listeners.add(listener);
    if (this._aborted) listener(this._deadline);
    return () => this.listeners.delete(listener);
  }
}

export async function runTool(
  command: string,
  args: string[],
  input?: Buffer,
  timeoutMs = 15_000,
  cancel?: AuxCancellation,
): Promise<{ code: number | null; stdout: Buffer; stderr: string }> {
  if (cancel?.aborted) return { code: null, stdout: Buffer.alloc(0), stderr: "aborted" };
  const child = spawn(command, args, { stdio: [input ? "pipe" : "ignore", "pipe", "pipe"] });
  const out: Buffer[] = [];
  let stderr = "";
  let aborted = false;
  let termSent = false;
  child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-4000);
  });
  child.stdin?.on("error", () => {});
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let resolveDone: (() => void) | undefined;
  const terminate = (deadline: number | null) => {
    aborted = true;
    if (child.exitCode !== null || child.signalCode !== null) {
      resolveDone?.();
      return;
    }
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = undefined;
    }
    const graceMs =
      deadline === null
        ? AUX_TERM_GRACE_MS
        : Math.min(AUX_TERM_GRACE_MS, deadline - Date.now() - AUX_REAP_RESERVE_MS);
    if (graceMs <= 0) {
      child.kill("SIGKILL");
      return;
    }
    if (!termSent) {
      termSent = true;
      child.kill("SIGTERM");
    }
    killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }, graceMs);
    killTimer.unref?.();
  };
  const unsubscribe = cancel?.onUpdate(terminate);
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
    child.once("close", resolve);
    child.once("error", (error) => {
      stderr += String(error);
      resolve();
    });
    child.once("exit", () => {
      if (aborted) resolve();
    });
  });
  if (input) child.stdin?.end(input);
  await done;
  clearTimeout(timer);
  if (killTimer) clearTimeout(killTimer);
  unsubscribe?.();
  return { code: child.exitCode, stdout: Buffer.concat(out), stderr };
}

/** Duration in seconds reported by ffprobe, or null. */
export async function probeDuration(
  path: string,
  timeoutMs = 15_000,
  cancel?: AuxCancellation,
): Promise<number | null> {
  if (cancel?.aborted) return null;
  const ffprobe = process.env.PASEO_RECORDER_FFPROBE ?? "ffprobe";
  const result = await runTool(
    ffprobe,
    ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", path],
    undefined,
    timeoutMs,
    cancel,
  ).catch(() => null);
  if (!result || result.code !== 0) return null;
  const value = Number.parseFloat(result.stdout.toString().trim());
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** A small JPEG poster from one PNG frame, composited onto white. */
export async function renderPoster(
  png: Buffer,
  maxWidth = 640,
  timeoutMs = 15_000,
  cancel?: AuxCancellation,
): Promise<Buffer | null> {
  if (cancel?.aborted) return null;
  const ffmpeg = process.env.PASEO_RECORDER_FFMPEG ?? "ffmpeg";
  const { width } = pngSize(png);
  const target = even(Math.min(maxWidth, width));
  const result = await runTool(
    ffmpeg,
    [
      "-hide_banner", "-loglevel", "error", "-nostdin",
      "-f", "image2pipe", "-c:v", "png", "-i", "pipe:0",
      "-filter_complex",
      "[0:v]format=rgba,split[fg][bgsrc];" +
        "[bgsrc]drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:replace=1[bg];" +
        `[bg][fg]overlay=0:0,scale=${target}:-2:flags=lanczos,format=yuvj420p[out]`,
      "-map", "[out]", "-frames:v", "1", "-q:v", "6", "-f", "mjpeg", "pipe:1",
    ],
    png,
    timeoutMs,
    cancel,
  );
  return result.code === 0 && result.stdout.length > 0 ? result.stdout : null;
}
