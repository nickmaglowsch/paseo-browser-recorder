import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { PassThrough, Writable } from "node:stream";
import { AuxDeadlineController, FrameEncoder, pngSize, probeDuration, renderPoster, runTool, waitForDrain } from "../encoder";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function makePng(width: number, height: number, color: string): Promise<Buffer> {
  const result = await runTool("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-f", "lavfi",
    "-i", `color=c=${color}:s=${width}x${height},format=rgba`,
    "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "pipe:1",
  ]);
  assert.equal(result.code, 0, result.stderr);
  return result.stdout;
}

async function probe(path: string) {
  const result = await runTool("ffprobe", [
    "-v", "error", "-count_frames", "-select_streams", "v:0",
    "-show_entries", "stream=codec_name,pix_fmt,width,height,nb_read_frames:format=duration",
    "-of", "json", path,
  ]);
  assert.equal(result.code, 0, result.stderr);
  const json = JSON.parse(result.stdout.toString());
  const stream = json.streams[0];
  return {
    codec: stream.codec_name as string,
    pixFmt: stream.pix_fmt as string,
    width: Number(stream.width),
    height: Number(stream.height),
    frames: Number(stream.nb_read_frames),
    duration: Number(json.format.duration),
  };
}

/** Mean RGB of the frame at `seconds`, sampled from a small box at (x%, y%). */
async function sampleColor(path: string, seconds: number, x = 0.5, y = 0.5): Promise<[number, number, number]> {
  const result = await runTool("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-ss", String(seconds), "-i", path,
    "-frames:v", "1", "-vf", `crop=8:8:(iw-8)*${x}:(ih-8)*${y}`,
    "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
  ]);
  assert.equal(result.code, 0, result.stderr);
  const bytes = result.stdout;
  const sum = [0, 0, 0];
  for (let i = 0; i < bytes.length; i += 3) {
    sum[0] += bytes[i];
    sum[1] += bytes[i + 1];
    sum[2] += bytes[i + 2];
  }
  const n = bytes.length / 3;
  return [sum[0] / n, sum[1] / n, sum[2] / n];
}

/** Writes frames on a wall-clock schedule, then the final copy, like the recorder. */
async function record(path: string, fps: number, schedule: Array<{ at: number; png: Buffer }>, stopAt: number) {
  const encoder = new FrameEncoder(path, fps, 1280);
  const start = performance.now();
  let last: Buffer | null = null;
  for (const step of schedule) {
    const wait = start + step.at - performance.now();
    if (wait > 0) await sleep(wait);
    assert.ok(await encoder.write(step.png));
    last = step.png;
  }
  const wait = start + stopAt - performance.now();
  if (wait > 0) await sleep(wait);
  assert.ok(last);
  const result = await encoder.finish(start + stopAt);
  assert.equal(result.code, 0, result.stderr);
  return { encoder, result };
}

describe("ffmpeg pipeline", () => {
  let dir = "";
  let transparent: Buffer;
  let blue: Buffer;
  let red: Buffer;
  let tall: Buffer;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "recorder-test-"));
    transparent = await makePng(640, 400, "black@0.0");
    blue = await makePng(640, 400, "blue");
    red = await makePng(640, 400, "red");
    tall = await makePng(400, 640, "red");
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  test("pngSize reads IHDR", () => {
    assert.deepEqual(pngSize(blue), { width: 640, height: 400 });
  });

  test("transparent PNG composites onto white, not black", async () => {
    const path = join(dir, "transparent.mp4");
    await record(path, 5, [{ at: 0, png: transparent }], 1000);
    const [r, g, b] = await sampleColor(path, 0.2);
    assert.ok(r > 235 && g > 235 && b > 235, `expected white, got ${[r, g, b]}`);
  });

  test("one capture held for 1.5s gives a playable ~1.5s video", async () => {
    const path = join(dir, "single.mp4");
    const { encoder } = await record(path, 5, [{ at: 0, png: blue }], 1500);
    assert.equal(encoder.framesWritten, 2, "the PNG is sent once, plus the final copy");
    const info = await probe(path);
    assert.equal(info.codec, "h264");
    assert.equal(info.pixFmt, "yuv420p");
    assert.ok(info.duration > 1.3 && info.duration < 1.9, `duration ${info.duration}`);
    assert.ok(info.frames >= 7, `frames ${info.frames}`);
    const [r, , b] = await sampleColor(path, 1.2);
    assert.ok(b > 180 && r < 60, "the held frame is still the blue capture");
  });

  test("slow captures track wall-clock time without duplicate PNGs", async () => {
    const path = join(dir, "slow.mp4");
    const { encoder } = await record(
      path,
      5,
      [
        { at: 0, png: blue },
        { at: 1000, png: red },
      ],
      2000,
    );
    assert.equal(encoder.framesWritten, 3);
    const info = await probe(path);
    assert.ok(info.duration > 1.8 && info.duration < 2.4, `duration ${info.duration}`);
    assert.ok(info.frames >= 9 && info.frames <= 12, `frames ${info.frames}`);
    const early = await sampleColor(path, 0.5);
    const late = await sampleColor(path, 1.6);
    assert.ok(early[2] > 180, `blue first, got ${early}`);
    assert.ok(late[0] > 180 && late[2] < 60, `red later, got ${late}`);
  });

  test("a mid-recording resize is letterboxed at the first frame's size", async () => {
    const path = join(dir, "resize.mp4");
    await record(
      path,
      5,
      [
        { at: 0, png: blue },
        { at: 500, png: tall },
      ],
      1200,
    );
    const info = await probe(path);
    assert.equal(info.width, 640);
    assert.equal(info.height, 400);
    // The tall frame is centered; its sides are white padding.
    const side = await sampleColor(path, 1.0, 0.02, 0.5);
    const center = await sampleColor(path, 1.0, 0.5, 0.5);
    assert.ok(side[0] > 235 && side[1] > 235 && side[2] > 235, `white bars, got ${side}`);
    assert.ok(center[0] > 180 && center[2] < 60, `red center, got ${center}`);
  });

  test("webm output works", async () => {
    const path = join(dir, "clip.webm");
    await record(
      path,
      5,
      [
        { at: 0, png: blue },
        { at: 400, png: red },
      ],
      1000,
    );
    const info = await probe(path);
    assert.equal(info.codec, "vp9");
    assert.ok(info.duration > 0.8 && info.duration < 1.4, `duration ${info.duration}`);
    assert.equal(await probeDuration(path).then((d) => d !== null), true);
  });

  test("output scales down to maxWidth with even sides", async () => {
    const big = await makePng(2561, 1601, "blue");
    const path = join(dir, "big.mp4");
    const encoder = new FrameEncoder(path, 5, 1280);
    await encoder.write(big);
    const result = await encoder.finish(performance.now() + 300);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual([result.width, result.height], [1280, 800]);
    assert.ok(statSync(path).size > 0);
  });

  test("renderPoster makes a small white-backed JPEG", async () => {
    const poster = await renderPoster(transparent);
    assert.ok(poster);
    assert.equal(poster[0], 0xff);
    assert.equal(poster[1], 0xd8);
    assert.ok(poster.length < 30 * 1024, `poster is ${poster.length} bytes`);
  });
});

/** A buffer that passes pngSize() but is mostly padding, to force backpressure. */
function fakePng(bytes: number): Buffer {
  const png = Buffer.alloc(bytes, 7);
  png.writeUInt32BE(0x49484452, 12);
  png.writeUInt32BE(640, 16);
  png.writeUInt32BE(400, 20);
  return png;
}

describe("ffmpeg process control", () => {
  let dir = "";
  const script = (name: string, body: string) => {
    const path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  };

  before(() => {
    dir = mkdtempSync(join(tmpdir(), "recorder-proc-"));
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  test("a stalled ffmpeg that ignores SIGTERM is killed and write returns false in bounded time", async () => {
    const stalled = script("stalled.sh", "trap '' TERM\nexec sleep 60");
    const encoder = new FrameEncoder(join(dir, "stall.mp4"), 5, 1280, {
      ffmpegPath: stalled,
      writeTimeoutMs: 300,
      killGraceMs: 200,
      finishTimeoutMs: 300,
    });
    const started = Date.now();
    let ok = true;
    for (let i = 0; i < 5 && ok; i++) ok = await encoder.write(fakePng(256 * 1024), i * 200);
    assert.equal(ok, false, "write reports the stall");
    const result = await encoder.finish(2000);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 4000, `took ${elapsed}ms`);
    assert.equal(result.timedOut, true);
    assert.equal(result.signal, "SIGKILL", "SIGTERM was ignored, so SIGKILL reaped it");
  });

  test("finish kills an ffmpeg that does not exit after stdin closes", async () => {
    const hangs = script("hangs.sh", "trap '' TERM\ncat > /dev/null\nexec sleep 60");
    const encoder = new FrameEncoder(join(dir, "hang.mp4"), 5, 1280, {
      ffmpegPath: hangs,
      finishTimeoutMs: 300,
      killGraceMs: 200,
    });
    assert.equal(await encoder.write(fakePng(1000), 0), true);
    const started = Date.now();
    const result = await encoder.finish();
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 3000, `finish took ${elapsed}ms`);
    assert.equal(result.timedOut, true);
    assert.notEqual(result.signal, null);
  });

  test("25 backpressured writes leave no drain/close/error listeners behind", async () => {
    const sink = script("sink.sh", "exec cat > /dev/null");
    const encoder = new FrameEncoder(join(dir, "sink.mp4"), 5, 1280, { ffmpegPath: sink });
    const warnings: string[] = [];
    const onWarning = (warning: Error) => warnings.push(warning.name);
    process.on("warning", onWarning);
    try {
      assert.equal(await encoder.write(fakePng(200 * 1024), 0), true);
      const stdin = (encoder as unknown as { child: { stdin: Writable } }).child.stdin;
      const base = {
        drain: stdin.listenerCount("drain"),
        close: stdin.listenerCount("close"),
        error: stdin.listenerCount("error"),
      };
      for (let i = 1; i <= 25; i++) {
        assert.equal(await encoder.write(fakePng(200 * 1024), i * 200), true);
        assert.equal(stdin.listenerCount("drain"), base.drain, `drain listeners after write ${i}`);
        assert.equal(stdin.listenerCount("close"), base.close, `close listeners after write ${i}`);
        assert.equal(stdin.listenerCount("error"), base.error, `error listeners after write ${i}`);
      }
      await encoder.finish();
      await sleep(10);
      assert.equal(warnings.includes("MaxListenersExceededWarning"), false);
    } finally {
      process.off("warning", onWarning);
    }
  });

  test("waitForDrain removes its listeners on every outcome", async () => {
    const stream = new PassThrough({ highWaterMark: 4 });
    const counts = () => ["drain", "close", "error"].map((event) => stream.listenerCount(event));
    const before = counts();
    for (let i = 0; i < 25; i++) {
      assert.equal(stream.write(Buffer.alloc(16)), false);
      const waiting = waitForDrain(stream, 1000);
      stream.read();
      assert.equal(await waiting, "drain");
      assert.deepEqual(counts(), before);
    }
    assert.equal(await waitForDrain(stream, 20), "timeout");
    assert.deepEqual(counts(), before);
  });

  test("a crashed ffmpeg makes write return false", async () => {
    const crash = script("crash.sh", "exit 3");
    const encoder = new FrameEncoder(join(dir, "crash.mp4"), 5, 1280, { ffmpegPath: crash, writeTimeoutMs: 500 });
    let ok = true;
    for (let i = 0; i < 20 && ok; i++) {
      ok = await encoder.write(fakePng(64 * 1024), i * 200);
      await sleep(20);
    }
    assert.equal(ok, false);
    const result = await encoder.finish();
    assert.equal(result.code, 3);
  });

  test("runTool escalates immediately to SIGKILL on short or tightened abort deadlines", async () => {
    const pidFile = join(dir, "aux-stall.pid");
    const stalled = script("aux-stall.sh", `echo $$ > '${pidFile}'\ntrap '' TERM\nexec sleep 60`);
    const cancel = new AuxDeadlineController();
    const task = runTool(stalled, [], undefined, 15_000, cancel);
    for (let i = 0; i < 60 && !(statSync(pidFile, { throwIfNoEntry: false })?.size); i++) await sleep(50);
    const pid = Number((await import("node:fs")).readFileSync(pidFile, "utf8").trim());
    assert.ok(pid > 0);
    const started = Date.now();
    // First abort with a generous deadline, then immediately tighten to 25 ms.
    cancel.abort(Date.now() + 1_400);
    cancel.abort(Date.now() + 25);
    await task;
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 100, `tightened abort took ${elapsed}ms`);
    assert.throws(() => process.kill(pid, 0), (error: NodeJS.ErrnoException) => error.code === "ESRCH", "auxiliary child was reaped");
  });
});
