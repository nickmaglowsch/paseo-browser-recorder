import { randomUUID } from "node:crypto";
import { constants, promises as fsp, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join } from "node:path";
import { z } from "zod";
import {
  RECORDING_TIMELINE_KIND,
  RECORDING_TIMELINE_VERSION,
  RecordingTimelineDataSchema,
  type RecordingTimelineData,
} from "../shared/recording";
import type { FileHandle } from "node:fs/promises";
import { ensurePrivateDir, identifyFile, identityOf, openVerified, type FileIdentity } from "./files";

export const MAX_RECORDINGS = 200;
export const MAX_PENDING_TIMELINE = 100;
const MAX_POSTER_BYTES = 2 * 1024 * 1024;
const RECORDING_ID = /^[A-Za-z0-9-]{1,64}$/;
const POSTER_NAME = /^[A-Za-z0-9-]{1,64}\.[A-Za-z0-9-]{1,64}\.jpg$/;
const DIGITS = /^\d{1,40}$/;
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
/** A FIFO planted at a path must not block open() before fstat can refuse it. */
const NONBLOCK = constants.O_NONBLOCK ?? 0;

export function defaultCacheDir(): string {
  return process.env.PASEO_RECORDER_CACHE_DIR ?? join(homedir(), ".cache", "paseo-browser-recorder");
}

export function mimeTypeFor(path: string): RecordingTimelineData["mimeType"] {
  return extname(path).toLowerCase() === ".webm" ? "video/webm" : "video/mp4";
}

const IdentitySchema = z.object({ dev: z.string().regex(DIGITS), ino: z.string().regex(DIGITS) });

const StoredRecordingSchema = RecordingTimelineDataSchema.extend({
  file: IdentitySchema,
  poster: IdentitySchema.extend({ name: z.string().regex(POSTER_NAME) }).nullable(),
});
export type StoredRecording = z.output<typeof StoredRecordingSchema>;

const TimelineItemSchema = z.object({
  type: z.literal("plugin"),
  id: z.string().min(1).max(200),
  kind: z.literal(RECORDING_TIMELINE_KIND),
  version: z.literal(RECORDING_TIMELINE_VERSION),
  data: RecordingTimelineDataSchema,
});
export type RecordingTimelineItem = z.output<typeof TimelineItemSchema>;

const PendingTimelineSchema = z.object({ agentId: z.string().min(1).max(256), item: TimelineItemSchema });
export type PendingTimeline = z.output<typeof PendingTimelineSchema>;

interface IndexState {
  recordings: StoredRecording[];
  pendingTimeline: PendingTimeline[];
}

export interface RecordingMeta {
  exists: boolean;
  sizeBytes: number;
  mimeType: RecordingTimelineData["mimeType"];
  fileName: string;
  outputPath: string;
}

export interface StoreOptions {
  /** How long to wait for the lock before failing. */
  lockTimeoutMs?: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** True only when `pid` provably no longer exists (kill(pid, 0) fails with ESRCH). */
export function processDead(pid: number | null): boolean {
  if (pid === null || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

type LockRead =
  | { kind: "missing" }
  | { kind: "io_error" }
  | { kind: "held"; ino: bigint; pid: number | null; token: string | null };

/**
 * Reads a lock file's inode, owner PID, and token without following links or
 * blocking. Distinguishes ENOENT ("missing"), transient/permission I/O errors
 * ("io_error", which must never trigger lock retirement), and genuinely read
 * files or non-regular entries ("held").
 */
async function readLockHolder(path: string): Promise<LockRead> {
  let handle: FileHandle;
  try {
    handle = await fsp.open(path, constants.O_RDONLY | NOFOLLOW | NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { kind: "missing" };
    // Only a symlink (ELOOP) or non-regular entry cannot belong to a live writer.
    // Transient errors like EMFILE/ENFILE/EACCES must never retire a live lock.
    if (code === "ELOOP") {
      const stat = await fsp.lstat(path, { bigint: true }).catch(() => null);
      return stat ? { kind: "held", ino: stat.ino, pid: null, token: null } : { kind: "io_error" };
    }
    return { kind: "io_error" };
  }
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) return { kind: "held", ino: stat.ino, pid: null, token: null };
    const text = (await handle.readFile("utf8")).slice(0, 1024);
    let pid: number | null = null;
    let token: string | null = null;
    try {
      const parsed = JSON.parse(text) as { pid?: unknown; token?: unknown };
      if (typeof parsed.pid === "number") pid = parsed.pid;
      if (typeof parsed.token === "string") token = parsed.token;
    } catch {
      // Older "<pid> <token>" format.
      const parts = text.trim().split(" ");
      const value = Number.parseInt(parts[0] ?? "", 10);
      if (Number.isSafeInteger(value)) pid = value;
      if (parts[1]) token = parts[1];
    }
    return { kind: "held", ino: stat.ino, pid, token };
  } catch {
    return { kind: "io_error" };
  } finally {
    await handle.close().catch(() => {});
  }
}

/** Creates `path` exclusively as 0600 with this process as owner; returns its inode. */
async function createOwnedFile(path: string, token: string): Promise<bigint> {
  const handle = await fsp.open(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW, 0o600);
  try {
    await handle.writeFile(`${JSON.stringify({ pid: process.pid, token, createdAt: new Date().toISOString() })}\n`);
    return (await handle.stat({ bigint: true })).ino;
  } catch (error) {
    await fsp.unlink(path).catch(() => {});
    throw error;
  } finally {
    await handle.close();
  }
}

/** Unlinks `path` only while it is still the file with inode `ino`. */
async function unlinkIfSame(path: string, ino: bigint): Promise<void> {
  const stat = await fsp.lstat(path, { bigint: true }).catch(() => null);
  if (stat && stat.ino === ino) await fsp.unlink(path).catch(() => {});
}

/**
 * The index of finished recordings. RPCs resolve a recordingId to a path only
 * through this index; the client never names a file. Each entry records the
 * (dev, ino) identity of its video and poster, and every read checks it.
 *
 * Writers in any process take the active generation lock (`lock/<gen>.lock`)
 * and re-read the index before changing it, so concurrent writers keep each
 * other's entries. A lock is a private file hard-linked into place, so it
 * appears with its owner's PID and token already in it. Dead locks are never
 * unlinked by other processes: recovery retires a dead generation atomically by
 * creating `lock/<gen>.dead`, eliminating any unlink race against live locks.
 */
export class RecordingStore {
  private readonly indexPath: string;
  private readonly lockDir: string;
  private readonly thumbsDir: string;
  private readonly lockTimeoutMs: number;
  private state: IndexState;
  /** Identity of the index file `state` was read from. */
  private loadedKey = "";
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly dir = defaultCacheDir(),
    options: StoreOptions = {},
  ) {
    this.indexPath = join(dir, "recordings.json");
    this.lockDir = join(dir, "lock");
    this.thumbsDir = join(dir, "thumbs");
    this.lockTimeoutMs = options.lockTimeoutMs ?? 10_000;
    this.state = { recordings: [], pendingTimeline: [] };
    this.load();
  }

  private indexKey(): string {
    try {
      const stat = statSync(this.indexPath, { bigint: true });
      return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
    } catch {
      return "missing";
    }
  }

  /** Reads the index from disk into memory. */
  private load(): void {
    this.loadedKey = this.indexKey();
    this.state = this.readIndex();
  }

  /** Re-reads the index when the file on disk is not the one last read. */
  private refresh(): void {
    if (this.indexKey() !== this.loadedKey) this.load();
  }

  private readIndex(): IndexState {
    try {
      const raw = JSON.parse(readFileSync(this.indexPath, "utf8")) as { recordings?: unknown; pendingTimeline?: unknown };
      const recordings = Array.isArray(raw.recordings)
        ? raw.recordings.flatMap((entry) => {
            const parsed = StoredRecordingSchema.safeParse(entry);
            return parsed.success && RECORDING_ID.test(parsed.data.recordingId) ? [parsed.data] : [];
          })
        : [];
      const pendingTimeline = Array.isArray(raw.pendingTimeline)
        ? raw.pendingTimeline.flatMap((entry) => {
            const parsed = PendingTimelineSchema.safeParse(entry);
            return parsed.success ? [parsed.data] : [];
          })
        : [];
      return { recordings, pendingTimeline };
    } catch {
      return { recordings: [], pendingTimeline: [] };
    }
  }

  private writeIndex(state: IndexState): void {
    const tmp = `${this.indexPath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, `${JSON.stringify({ version: 2, ...state }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      renameSync(tmp, this.indexPath);
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    }
  }

  /** Active lock generation: one past the highest retired `<gen>.dead` marker. */
  private async currentGen(): Promise<number> {
    const entries = await fsp.readdir(this.lockDir).catch(() => []);
    let maxDead = -1;
    for (const name of entries) {
      const match = /^(\d+)\.dead$/.exec(name);
      if (!match) continue;
      const gen = Number(match[1]);
      if (Number.isSafeInteger(gen) && gen > maxDead) maxDead = gen;
    }
    return maxDead + 1;
  }

  /**
   * Takes the index lock for the active generation: writes `{ pid, token, createdAt }`
   * to a private temp file and hard-links it to `lock/<gen>.lock`, which fails
   * while another writer holds it. After linking, re-checks `currentGen()` so a
   * link landing on an already-retired generation is discarded immediately.
   */
  private async acquireLock(): Promise<() => Promise<void>> {
    await ensurePrivateDir(this.lockDir);
    const token = randomUUID();
    const deadline = Date.now() + this.lockTimeoutMs;
    const tempPath = join(this.lockDir, `tmp.${process.pid}.${token}`);
    const ino = await createOwnedFile(tempPath, token);
    try {
      for (;;) {
        const gen = await this.currentGen();
        const lockPath = join(this.lockDir, `${gen}.lock`);
        try {
          await fsp.link(tempPath, lockPath);
          if ((await this.currentGen()) === gen) {
            return () => unlinkIfSame(lockPath, ino);
          }
          await unlinkIfSame(lockPath, ino);
          continue;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
        if (await this.retireDeadGen(gen)) continue;
        if (Date.now() > deadline) throw new Error("Timed out waiting for the recordings index lock.");
        await sleep(5 + Math.random() * 20);
      }
    } finally {
      await unlinkIfSame(tempPath, ino);
    }
  }

  /**
   * Retires generation `gen` when `lock/<gen>.lock` belongs to a provably dead
   * PID (or is corrupt/empty, which a live writer never publishes). Recovery
   * never unlinks `<gen>.lock`; instead it creates `<gen>.dead`, advancing all
   * writers to `gen + 1` without ever racing to unlink a replacement lock.
   */
  private async retireDeadGen(gen: number): Promise<boolean> {
    const lockPath = join(this.lockDir, `${gen}.lock`);
    const seen = await readLockHolder(lockPath);
    if (seen.kind === "missing") return true;
    if (seen.kind === "io_error") return false;
    if (seen.pid !== null && !processDead(seen.pid)) return false;
    // Re-read AFTER proving the owner PID is dead: if the owner released and
    // exited before we checked, `lockPath` now has a different inode/token (or
    // is gone) and we abort. Otherwise the dead owner's file stays put forever.
    const again = await readLockHolder(lockPath);
    if (
      again.kind !== "held" ||
      again.ino !== seen.ino ||
      again.token !== seen.token ||
      again.pid !== seen.pid
    ) {
      return false;
    }
    const deadPath = join(this.lockDir, `${gen}.dead`);
    try {
      const handle = await fsp.open(deadPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW, 0o600);
      await handle.close();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    return true;
  }

  /** Runs `fn` with the index lock held, on a fresh copy of the index from disk. */
  private locked<T>(fn: (state: IndexState) => Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      await ensurePrivateDir(this.dir);
      const release = await this.acquireLock();
      try {
        return await fn(this.readIndex());
      } finally {
        await release();
      }
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Commits `next` to disk; memory changes only when the rename succeeded. */
  private commit(next: IndexState): void {
    this.writeIndex(next);
    this.state = next;
    this.loadedKey = this.indexKey();
  }

  thumbnailPath(recordingId: string): string | null {
    const poster = this.get(recordingId)?.poster;
    return poster ? join(this.thumbsDir, poster.name) : null;
  }

  private async writePoster(recordingId: string, poster: Buffer): Promise<StoredRecording["poster"]> {
    await ensurePrivateDir(this.thumbsDir);
    const name = `${recordingId}.${randomUUID()}.jpg`;
    const path = join(this.thumbsDir, name);
    const handle = await fsp.open(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW, 0o600);
    try {
      await handle.writeFile(poster);
      const stat = await handle.stat({ bigint: true });
      return { name, ...identityOf(stat) };
    } catch (error) {
      await fsp.unlink(path).catch(() => {});
      throw error;
    } finally {
      await handle.close();
    }
  }

  /**
   * Adds a recording (only schema fields are kept) and evicts the oldest past the
   * cap. The poster is written first, the index is renamed into place second,
   * and evicted posters are removed only after that succeeded. With `pending`,
   * its timeline item is committed in the same write as the entry.
   */
  async add(
    entry: RecordingTimelineData,
    poster?: Buffer | null,
    identity?: FileIdentity,
    pending?: { agentId: string; item: RecordingTimelineItem },
  ): Promise<StoredRecording> {
    const clean = RecordingTimelineDataSchema.parse(entry);
    if (!RECORDING_ID.test(clean.recordingId)) throw new Error("Invalid recordingId.");
    const pendingItem = pending ? PendingTimelineSchema.parse(pending) : null;
    const file = identity ? { dev: identity.dev, ino: identity.ino } : await identifyFile(clean.outputPath);
    return this.locked(async (state) => {
      const posterRef = poster && poster.length > 0 ? await this.writePoster(clean.recordingId, poster) : null;
      const stored: StoredRecording = { ...clean, file: { dev: file.dev, ino: file.ino }, poster: posterRef };
      const replaced = state.recordings.filter((e) => e.recordingId === clean.recordingId);
      const all = [stored, ...state.recordings.filter((e) => e.recordingId !== clean.recordingId)];
      const kept = all.slice(0, MAX_RECORDINGS);
      const keptIds = new Set(kept.map((e) => e.recordingId));
      const evicted = [...replaced, ...all.slice(MAX_RECORDINGS)];
      const basePending = state.pendingTimeline.filter((p) => keptIds.has(p.item.data.recordingId));
      const pendingTimeline = pendingItem
        ? [...basePending.filter((p) => p.item.id !== pendingItem.item.id), pendingItem].slice(-MAX_PENDING_TIMELINE)
        : basePending;
      try {
        this.commit({ recordings: kept, pendingTimeline });
      } catch (error) {
        if (posterRef) await fsp.unlink(join(this.thumbsDir, posterRef.name)).catch(() => {});
        throw error;
      }
      for (const old of evicted) {
        if (old.poster) await fsp.unlink(join(this.thumbsDir, old.poster.name)).catch(() => {});
      }
      return stored;
    });
  }

  get(recordingId: string): StoredRecording | null {
    return this.state.recordings.find((entry) => entry.recordingId === recordingId) ?? null;
  }

  list(): readonly StoredRecording[] {
    return this.state.recordings;
  }

  async meta(recordingId: string): Promise<RecordingMeta> {
    const entry = this.require(recordingId);
    const opened = await openVerified(entry.outputPath, entry.file);
    if (opened) await opened.handle.close().catch(() => {});
    return {
      exists: opened !== null,
      sizeBytes: opened?.size ?? 0,
      mimeType: entry.mimeType,
      fileName: entry.fileName || basename(entry.outputPath),
      outputPath: entry.outputPath,
    };
  }

  /** JPEG poster bytes, or empty when there is none or it was replaced. */
  async thumbnail(recordingId: string): Promise<Uint8Array> {
    const entry = this.require(recordingId);
    if (!entry.poster) return new Uint8Array(0);
    const opened = await openVerified(join(this.thumbsDir, entry.poster.name), entry.poster);
    if (!opened) return new Uint8Array(0);
    try {
      if (opened.size <= 0 || opened.size > MAX_POSTER_BYTES) return new Uint8Array(0);
      const buffer = Buffer.alloc(opened.size);
      const { bytesRead } = await opened.handle.read(buffer, 0, opened.size, 0);
      return new Uint8Array(buffer.buffer, buffer.byteOffset, bytesRead);
    } finally {
      await opened.handle.close().catch(() => {});
    }
  }

  /** Reads up to `length` bytes at `offset`. Empty at or past the end of the file. */
  async readChunk(recordingId: string, offset: number, length: number): Promise<Uint8Array> {
    const entry = this.require(recordingId);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("Invalid offset.");
    if (!Number.isSafeInteger(length) || length < 1) throw new Error("Invalid length.");
    const opened = await openVerified(entry.outputPath, entry.file);
    if (!opened) throw new Error("The video file was moved or deleted.");
    try {
      const available = Math.max(0, Math.min(length, opened.size - offset));
      if (available === 0) return new Uint8Array(0);
      const buffer = Buffer.alloc(available);
      const { bytesRead } = await opened.handle.read(buffer, 0, available, offset);
      return new Uint8Array(buffer.buffer, buffer.byteOffset, bytesRead);
    } finally {
      await opened.handle.close().catch(() => {});
    }
  }

  /** Keeps a timeline item that could not be appended, to retry when the agent reopens. */
  async addPendingTimeline(agentId: string, item: RecordingTimelineItem): Promise<void> {
    const pending = PendingTimelineSchema.parse({ agentId, item });
    await this.locked(async (state) => {
      const others = state.pendingTimeline.filter((p) => p.item.id !== pending.item.id);
      this.commit({ ...state, pendingTimeline: [...others, pending].slice(-MAX_PENDING_TIMELINE) });
    });
  }

  /** Whether `agentId` has pending items on disk for live indexed recordings. */
  hasPendingTimeline(agentId: string): boolean {
    this.refresh();
    const liveIds = new Set(this.state.recordings.map((e) => e.recordingId));
    return this.state.pendingTimeline.some((p) => p.agentId === agentId && liveIds.has(p.item.data.recordingId));
  }

  /** Whether a specific timeline item is still queued on disk for a live indexed recording. */
  hasPendingTimelineItem(itemId: string): boolean {
    this.refresh();
    const liveIds = new Set(this.state.recordings.map((e) => e.recordingId));
    return this.state.pendingTimeline.some((p) => p.item.id === itemId && liveIds.has(p.item.data.recordingId));
  }

  /** Pending items for `agentId` whose recordings are still indexed, read fresh from disk. */
  pendingTimelineFor(agentId: string): PendingTimeline[] {
    this.load();
    const liveIds = new Set(this.state.recordings.map((e) => e.recordingId));
    return this.state.pendingTimeline.filter((p) => p.agentId === agentId && liveIds.has(p.item.data.recordingId));
  }

  async removePendingTimeline(itemId: string): Promise<void> {
    await this.locked(async (state) => {
      if (!state.pendingTimeline.some((p) => p.item.id === itemId)) {
        this.state = state;
        return;
      }
      this.commit({ ...state, pendingTimeline: state.pendingTimeline.filter((p) => p.item.id !== itemId) });
    });
  }

  private require(recordingId: string): StoredRecording {
    if (!RECORDING_ID.test(recordingId)) throw new Error("Unknown recording.");
    let entry = this.get(recordingId);
    if (!entry) {
      // Another store instance may have added it since this one loaded.
      this.load();
      entry = this.get(recordingId);
    }
    if (!entry) throw new Error("Unknown recording.");
    return entry;
  }
}
