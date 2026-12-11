import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { RecordingTimelineData } from "../../shared/recording";
import { MAX_RECORDINGS, processDead, RecordingStore, type RecordingTimelineItem } from "../store";

/** The PID of a process that has exited and been reaped. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"]);
  const pid = Number(child.stdout.toString());
  assert.ok(processDead(pid), "the child is gone");
  return pid;
}

/** Makes a FIFO at `path`; false when mkfifo is not available. */
function mkfifo(path: string): boolean {
  const result = spawnSync("mkfifo", [path]);
  return result.status === 0;
}

function entry(id: string, outputPath: string): RecordingTimelineData {
  return {
    recordingId: id,
    browserId: "tab-1",
    outputPath,
    fileName: "clip.mp4",
    mimeType: "video/mp4",
    durationSeconds: 2,
    frames: 10,
    captures: 3,
    fps: 5,
    width: 640,
    height: 400,
    sizeBytes: 10,
    stoppedBy: "stop_tool",
    createdAt: new Date(0).toISOString(),
  };
}

function item(id: string, outputPath: string): RecordingTimelineItem {
  return { type: "plugin", id: `browser-recording-${id}`, kind: "browser-recording", version: 1, data: entry(id, outputPath) };
}

describe("RecordingStore", () => {
  let dir = "";
  let video = "";
  const bytes = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 256));

  before(() => {
    dir = mkdtempSync(join(tmpdir(), "recorder-store-"));
    video = join(dir, "clip.mp4");
    writeFileSync(video, bytes);
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  test("keeps only schema fields and persists with 0600 in a 0700 folder", async () => {
    const store = new RecordingStore(join(dir, "cache"));
    await store.add({ ...entry("rec-1", video), secret: "x" } as RecordingTimelineData, Buffer.from([0xff, 0xd8, 1]));
    const indexPath = join(dir, "cache", "recordings.json");
    const saved = JSON.parse(readFileSync(indexPath, "utf8"));
    assert.equal(saved.recordings.length, 1);
    assert.equal("secret" in saved.recordings[0], false);
    assert.equal(statSync(indexPath).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, "cache")).mode & 0o777, 0o700);
    const poster = store.thumbnailPath("rec-1");
    assert.ok(poster);
    assert.equal(statSync(poster).mode & 0o777, 0o600);
    // A new instance reads the index back.
    assert.equal(new RecordingStore(join(dir, "cache")).get("rec-1")?.outputPath, video);
  });

  test("records the (dev, ino) identity of the video", async () => {
    const store = new RecordingStore(join(dir, "cache"));
    const stat = statSync(video, { bigint: true });
    assert.deepEqual(store.get("rec-1")?.file, { dev: String(stat.dev), ino: String(stat.ino) });
  });

  test("meta reports existence and size", async () => {
    const store = new RecordingStore(join(dir, "cache"));
    assert.deepEqual(await store.meta("rec-1"), {
      exists: true,
      sizeBytes: 1000,
      mimeType: "video/mp4",
      fileName: "clip.mp4",
      outputPath: video,
    });
  });

  test("readChunk returns exact ranges and empty at EOF", async () => {
    const store = new RecordingStore(join(dir, "cache"));
    assert.deepEqual(Buffer.from(await store.readChunk("rec-1", 0, 10)), bytes.subarray(0, 10));
    assert.deepEqual(Buffer.from(await store.readChunk("rec-1", 995, 100)), bytes.subarray(995));
    assert.equal((await store.readChunk("rec-1", 1000, 10)).length, 0);
    assert.equal((await store.readChunk("rec-1", 5000, 10)).length, 0);
    await assert.rejects(store.readChunk("rec-1", -1, 10));
    await assert.rejects(store.readChunk("rec-1", 0, 0));
  });

  test("unknown or path-like IDs are rejected", async () => {
    const store = new RecordingStore(join(dir, "cache"));
    await assert.rejects(store.meta("nope"));
    await assert.rejects(store.meta("../recordings"));
    await assert.rejects(store.thumbnail("/etc/passwd"));
    await assert.rejects(store.readChunk(video, 0, 10));
  });

  test("thumbnail returns the saved JPEG or empty bytes", async () => {
    const store = new RecordingStore(join(dir, "cache"));
    assert.deepEqual(Array.from(await store.thumbnail("rec-1")), [0xff, 0xd8, 1]);
    await store.add(entry("rec-2", video));
    assert.equal((await store.thumbnail("rec-2")).length, 0);
  });

  test("a moved file reports exists: false", async () => {
    const store = new RecordingStore(join(dir, "cache"));
    const gone = join(dir, "gone.mp4");
    writeFileSync(gone, bytes);
    await store.add(entry("rec-gone", gone));
    rmSync(gone);
    assert.equal((await store.meta("rec-gone")).exists, false);
    await assert.rejects(store.readChunk("rec-gone", 0, 10), /moved or deleted/);
  });

  test("add refuses a symlinked video", async () => {
    const store = new RecordingStore(join(dir, "cache"));
    const link = join(dir, "link.mp4");
    symlinkSync(video, link);
    await assert.rejects(store.add(entry("rec-link", link)));
    assert.equal(store.get("rec-link"), null);
  });

  test("a video replaced by another file or a symlink is treated as missing", async () => {
    const store = new RecordingStore(join(dir, "cache"));
    const path = join(dir, "swap.mp4");
    writeFileSync(path, bytes);
    await store.add(entry("rec-swap", path));
    assert.equal((await store.meta("rec-swap")).exists, true);

    // Same path, different inode.
    rmSync(path);
    writeFileSync(join(dir, "other.mp4"), Buffer.from("secret other file"));
    writeFileSync(path, Buffer.from("replacement"));
    assert.equal((await store.meta("rec-swap")).exists, false);
    await assert.rejects(store.readChunk("rec-swap", 0, 10), /moved or deleted/);

    // Same path, now a symlink to some other file.
    rmSync(path);
    symlinkSync(join(dir, "other.mp4"), path);
    assert.equal((await store.meta("rec-swap")).exists, false);
    await assert.rejects(store.readChunk("rec-swap", 0, 10), /moved or deleted/);
  });

  test("a poster replaced by a symlink or another file is not served", async () => {
    const store = new RecordingStore(join(dir, "cache"));
    await store.add(entry("rec-poster", video), Buffer.from([0xff, 0xd8, 9]));
    const poster = store.thumbnailPath("rec-poster");
    assert.ok(poster);
    assert.equal((await store.thumbnail("rec-poster")).length, 3);

    rmSync(poster);
    symlinkSync(video, poster);
    assert.equal((await store.thumbnail("rec-poster")).length, 0);

    rmSync(poster);
    writeFileSync(poster, Buffer.from([1, 2, 3, 4]));
    assert.equal((await store.thumbnail("rec-poster")).length, 0);
  });

  test("evicts past the cap and prunes evicted posters after the index is saved", async () => {
    const store = new RecordingStore(join(dir, "evict"));
    await store.add(entry("old-0", video), Buffer.from([1]));
    const oldThumb = store.thumbnailPath("old-0");
    assert.ok(oldThumb && existsSync(oldThumb));
    for (let i = 1; i <= MAX_RECORDINGS; i++) await store.add(entry(`r-${i}`, video));
    assert.equal(store.list().length, MAX_RECORDINGS);
    assert.equal(store.get("old-0"), null);
    assert.equal(existsSync(oldThumb), false);
    assert.equal(store.list()[0].recordingId, `r-${MAX_RECORDINGS}`);
  });

  test("a failed save leaves disk and memory unchanged", async () => {
    const cache = join(dir, "failing");
    const store = new RecordingStore(cache);
    await store.add(entry("kept", video), Buffer.from([7]));
    const before = readFileSync(join(cache, "recordings.json"), "utf8");
    // A directory where the index goes makes the rename fail.
    rmSync(join(cache, "recordings.json"));
    mkdirSync(join(cache, "recordings.json"));
    writeFileSync(join(cache, "recordings.json", "block"), "x");
    const postersBefore = readdirSync(join(cache, "thumbs")).sort();
    await assert.rejects(store.add(entry("lost", video), Buffer.from([8])));
    assert.equal(store.get("lost"), null);
    assert.ok(store.get("kept"));
    assert.deepEqual(readdirSync(join(cache, "thumbs")).sort(), postersBefore, "the new poster was removed");
    assert.equal(
      readdirSync(cache).filter((name) => name.endsWith(".tmp")).length,
      0,
      "no temp index left behind",
    );
    assert.ok(before.includes("kept"));
  });

  test("concurrent writers in two store instances keep every entry", async () => {
    const cache = join(dir, "concurrent");
    const a = new RecordingStore(cache);
    const b = new RecordingStore(cache);
    const adds: Promise<unknown>[] = [];
    for (let i = 0; i < 20; i++) {
      adds.push(a.add(entry(`a-${i}`, video), Buffer.from([i])));
      adds.push(b.add(entry(`b-${i}`, video), Buffer.from([i])));
    }
    await Promise.all(adds);
    const fresh = new RecordingStore(cache);
    assert.equal(fresh.list().length, 40);
    for (let i = 0; i < 20; i++) {
      assert.ok(fresh.get(`a-${i}`), `a-${i}`);
      assert.ok(fresh.get(`b-${i}`), `b-${i}`);
    }
    assert.equal(readdirSync(join(cache, "thumbs")).length, 40, "one poster each");
    assert.equal(existsSync(join(cache, "lock", "0.lock")), false, "lock released");
  });

  test("a stale lock left by a dead process is retired without unlinking replacement locks", async () => {
    const cache = join(dir, "stale");
    const lockDir = join(cache, "lock");
    mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    const lock = join(lockDir, "0.lock");
    writeFileSync(lock, `${deadPid()} dead-owner\n`);
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    const store = new RecordingStore(cache, { lockTimeoutMs: 2_000 });
    await store.add(entry("after-stale", video));
    assert.ok(new RecordingStore(cache).get("after-stale"));
    assert.equal(existsSync(join(lockDir, "0.dead")), true, "generation 0 retired");
    assert.equal(existsSync(join(lockDir, "1.lock")), false, "generation 1 released");
  });

  test("a 60-second-old lock held by a live PID is never broken", async () => {
    const cache = join(dir, "old-live");
    const lockDir = join(cache, "lock");
    mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    const lock = join(lockDir, "0.lock");
    const content = `${JSON.stringify({ pid: process.pid, token: "live", createdAt: new Date(0).toISOString() })}\n`;
    writeFileSync(lock, content, { mode: 0o600 });
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    const ino = statSync(lock).ino;
    const store = new RecordingStore(cache, { lockTimeoutMs: 300 });
    await assert.rejects(store.add(entry("thief", video)), /Timed out/);
    assert.equal(statSync(lock).ino, ino, "the same lock file is still there");
    assert.equal(readFileSync(lock, "utf8"), content);
    assert.equal(new RecordingStore(cache).get("thief"), null);
    assert.equal(existsSync(join(lockDir, "0.dead")), false, "live generation not retired");
    assert.deepEqual(readdirSync(lockDir).filter((name) => name.startsWith("tmp.")), [], "no temp lock files");
  });

  test("a dead PID's lock is retired cleanly while many writers race for it", async () => {
    const cache = join(dir, "reap-race");
    const lockDir = join(cache, "lock");
    mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    const lock = join(lockDir, "0.lock");
    writeFileSync(lock, `${JSON.stringify({ pid: deadPid(), token: "dead", createdAt: new Date().toISOString() })}\n`);
    const stores = Array.from({ length: 6 }, () => new RecordingStore(cache, { lockTimeoutMs: 5_000 }));
    await Promise.all(stores.flatMap((store, s) => [0, 1, 2].map((i) => store.add(entry(`w${s}-${i}`, video)))));
    const fresh = new RecordingStore(cache);
    assert.equal(fresh.list().length, 18, "every writer's entry survived");
    assert.equal(existsSync(join(lockDir, "0.dead")), true, "generation 0 retired");
    assert.equal(existsSync(join(lockDir, "1.lock")), false, "generation 1 released");
    assert.deepEqual(readdirSync(lockDir).filter((name) => name.startsWith("tmp.")), [], "no temp lock files");
  });

  test("multiple retired generations advance monotonically", async () => {
    const cache = join(dir, "multi-dead");
    const lockDir = join(cache, "lock");
    mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    const dead = deadPid();
    writeFileSync(join(lockDir, "0.lock"), `${JSON.stringify({ pid: dead, token: "d0" })}\n`);
    writeFileSync(join(lockDir, "0.dead"), "");
    writeFileSync(join(lockDir, "1.lock"), `${JSON.stringify({ pid: dead, token: "d1" })}\n`);
    const store = new RecordingStore(cache, { lockTimeoutMs: 2_000 });
    await store.add(entry("after-two-dead", video));
    assert.ok(new RecordingStore(cache).get("after-two-dead"));
    assert.equal(existsSync(join(lockDir, "1.dead")), true);
    assert.equal(existsSync(join(lockDir, "2.lock")), false);
  });

  test("a video or poster replaced by a FIFO is refused without blocking", async (t) => {
    const cache = join(dir, "fifo");
    const clip = join(dir, "fifo-clip.mp4");
    writeFileSync(clip, bytes);
    const store = new RecordingStore(cache);
    await store.add(entry("fifo", clip), Buffer.from([0xff, 0xd8, 9]));
    const poster = store.thumbnailPath("fifo")!;
    rmSync(clip);
    rmSync(poster);
    if (!mkfifo(clip) || !mkfifo(poster)) {
      t.skip("mkfifo is not available");
      return;
    }
    const started = Date.now();
    assert.equal((await store.meta("fifo")).exists, false);
    await assert.rejects(store.readChunk("fifo", 0, 10), /moved or deleted/);
    assert.equal((await store.thumbnail("fifo")).length, 0);
    await assert.rejects(store.add(entry("fifo-2", clip)), /regular file/);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 500, `took ${elapsed}ms`);
  });

  test("a live lock makes a writer wait, then time out", async () => {
    const cache = join(dir, "busy");
    const lockDir = join(cache, "lock");
    mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(lockDir, "0.lock"), `${process.pid} live-owner\n`);
    const store = new RecordingStore(cache, { lockTimeoutMs: 200 });
    await assert.rejects(store.add(entry("blocked", video)), /lock/);
    assert.equal(store.get("blocked"), null);
  });

  test("pending timeline items are kept per agent, pruned on eviction, and removed once added", async () => {
    const cache = join(dir, "pending");
    const store = new RecordingStore(cache);
    await store.add(entry("p1", video), null, undefined, { agentId: "agent-1", item: item("p1", video) });
    await store.add(entry("p2", video), null, undefined, { agentId: "agent-2", item: item("p2", video) });
    await store.addPendingTimeline("agent-1", item("p1", video)); // Same item again: no duplicate.
    const reopened = new RecordingStore(cache);
    assert.equal(reopened.hasPendingTimeline("agent-1"), true);
    assert.equal(reopened.hasPendingTimelineItem("browser-recording-p1"), true);
    assert.deepEqual(
      reopened.pendingTimelineFor("agent-1").map((p) => p.item.id),
      ["browser-recording-p1"],
    );
    await reopened.removePendingTimeline("browser-recording-p1");
    assert.equal(new RecordingStore(cache).hasPendingTimeline("agent-1"), false);
    assert.equal(new RecordingStore(cache).hasPendingTimelineItem("browser-recording-p1"), false);
    assert.equal(new RecordingStore(cache).hasPendingTimeline("agent-2"), true);
    // Evicting p2 also prunes its pending timeline card.
    for (let i = 0; i < 200; i++) await reopened.add(entry(`evict-${i}`, video));
    assert.equal(new RecordingStore(cache).hasPendingTimeline("agent-2"), false);
    assert.equal(new RecordingStore(cache).hasPendingTimelineItem("browser-recording-p2"), false);
    assert.deepEqual(new RecordingStore(cache).pendingTimelineFor("agent-2"), []);
  });

  test("an unreadable live lock is not retired on I/O errors", async () => {
    const cache = join(dir, "unreadable-lock");
    const lockDir = join(cache, "lock");
    mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    const lock = join(lockDir, "0.lock");
    writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "live" }), { mode: 0o000 });
    try {
      const store = new RecordingStore(cache, { lockTimeoutMs: 250 });
      await assert.rejects(store.add(entry("blocked-io", video)), /Timed out/);
      assert.equal(existsSync(join(lockDir, "0.dead")), false, "unreadable lock was not retired");
      assert.equal(new RecordingStore(cache).get("blocked-io"), null);
    } finally {
      (await import("node:fs")).chmodSync(lock, 0o600);
    }
  });

  test("an empty corrupt lock file does not block recovery", async () => {
    const cache = join(dir, "empty-lock");
    const lockDir = join(cache, "lock");
    mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(lockDir, "0.lock"), "");
    const store = new RecordingStore(cache, { lockTimeoutMs: 1_000 });
    await store.add(entry("recovered", video));
    assert.equal(store.get("recovered")?.recordingId, "recovered");
    assert.equal(existsSync(join(lockDir, "0.dead")), true);
  });

  test("a corrupt index starts empty", async () => {
    const cache = join(dir, "corrupt");
    await new RecordingStore(cache).add(entry("ok", video));
    writeFileSync(join(cache, "recordings.json"), "{not json");
    assert.equal(new RecordingStore(cache).list().length, 0);
  });
});
