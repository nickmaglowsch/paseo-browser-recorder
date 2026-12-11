import { randomUUID } from "node:crypto";
import { constants, promises as fsp } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/** A file's identity: device and inode, as decimal strings (bigint stat). */
export interface FileIdentity {
  dev: string;
  ino: string;
}

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
/**
 * Read-only opens are non-blocking, so a FIFO planted at a path returns at once
 * and is refused by fstat instead of blocking open(). No effect on regular files.
 */
const NONBLOCK = constants.O_NONBLOCK ?? 0;
const READ_FLAGS = constants.O_RDONLY | NOFOLLOW | NONBLOCK;

export function identityOf(stat: { dev: bigint | number; ino: bigint | number }): FileIdentity {
  return { dev: String(stat.dev), ino: String(stat.ino) };
}

/**
 * Creates `dir` (and parents) if needed and makes sure it is a real directory,
 * not a symlink, owned by this user and closed to everyone else (0700).
 */
export async function ensurePrivateDir(dir: string): Promise<void> {
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await fsp.lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("The recorder's private directory is not a directory.");
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new Error("The recorder's private directory belongs to another user.");
  }
  if ((stat.mode & 0o077) !== 0) await fsp.chmod(dir, 0o700);
}

/** Creates an empty 0600 file with a fresh name in the private `dir`, exclusively. */
export async function createStagingFile(dir: string, extension: string): Promise<string> {
  await ensurePrivateDir(dir);
  const path = join(dir, `${randomUUID()}${extension}`);
  const handle = await fsp.open(path, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | NOFOLLOW, 0o600);
  await handle.close();
  return path;
}

export class OutputExistsError extends Error {
  constructor() {
    super("outputPath already exists.");
  }
}

const NO_HARD_LINK = new Set(["EXDEV", "EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EMLINK"]);

export interface PublishDeps {
  link?: (existingPath: string, newPath: string) => Promise<void>;
}

/**
 * Moves the finished staging file to `target` without ever replacing a file
 * that is already there. A hard link publishes it atomically. Across devices it
 * is copied into a private temp file next to `target`, synced, and that is
 * hard-linked to `target`, so a partial file never appears there. The staging
 * and temp files are always removed. The result is 0600.
 */
export async function publishExclusive(
  stagingPath: string,
  target: string,
  deps: PublishDeps = {},
): Promise<FileIdentity & { size: number }> {
  const link = deps.link ?? fsp.link;
  try {
    await fsp.chmod(stagingPath, 0o600);
    const stat = await fsp.stat(stagingPath, { bigint: true });
    try {
      await link(stagingPath, target);
      return { ...identityOf(stat), size: Number(stat.size) };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (code === "EEXIST") throw new OutputExistsError();
      if (!NO_HARD_LINK.has(code)) throw error;
    }
    return await copyThenLink(stagingPath, target, link);
  } finally {
    await fsp.unlink(stagingPath).catch(() => {});
  }
}

/** Unlinks `path` only while it is still the file `identity`. */
async function unlinkIfOwned(path: string, identity: FileIdentity): Promise<void> {
  const stat = await fsp.lstat(path, { bigint: true }).catch(() => null);
  if (stat && String(stat.dev) === identity.dev && String(stat.ino) === identity.ino) {
    await fsp.unlink(path).catch(() => {});
  }
}

async function copyThenLink(
  source: string,
  target: string,
  link: (existingPath: string, newPath: string) => Promise<void>,
): Promise<FileIdentity & { size: number }> {
  const tempPath = join(dirname(target), `.paseo-rec-${randomUUID()}.partial`);
  let out: FileHandle | null = await fsp.open(
    tempPath,
    constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | NOFOLLOW,
    0o600,
  );
  let owned: FileIdentity | null = null;
  try {
    owned = identityOf(await out.stat({ bigint: true }));
    const input = await fsp.open(source, READ_FLAGS);
    try {
      const buffer = Buffer.alloc(1024 * 1024);
      let position = 0;
      for (;;) {
        const { bytesRead } = await input.read(buffer, 0, buffer.length, position);
        if (bytesRead === 0) break;
        let written = 0;
        while (written < bytesRead) {
          const result = await out.write(buffer, written, bytesRead - written, position + written);
          written += result.bytesWritten;
        }
        position += bytesRead;
      }
    } finally {
      await input.close();
    }
    await out.chmod(0o600);
    await out.sync();
    const stat = await out.stat({ bigint: true });
    const handle = out;
    out = null;
    await handle.close();
    try {
      await link(tempPath, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new OutputExistsError();
      throw error;
    }
    return { ...identityOf(stat), size: Number(stat.size) };
  } finally {
    if (out) await out.close().catch(() => {});
    // Never unlink by name alone: only the file this call created.
    if (owned) await unlinkIfOwned(tempPath, owned);
  }
}

/**
 * Opens `path` read-only without following a symlink, and checks that it is
 * still the regular file recorded as `expected`. Null when it is gone, replaced
 * or not a regular file.
 */
export async function openVerified(
  path: string,
  expected: FileIdentity,
): Promise<{ handle: FileHandle; size: number } | null> {
  let handle: FileHandle;
  try {
    handle = await fsp.open(path, READ_FLAGS);
  } catch {
    return null;
  }
  try {
    const stat = await handle.stat({ bigint: true });
    if (stat.isFile() && String(stat.dev) === expected.dev && String(stat.ino) === expected.ino) {
      return { handle, size: Number(stat.size) };
    }
  } catch {
    // Fall through.
  }
  await handle.close().catch(() => {});
  return null;
}

/** Identity of the regular file at `path`, without following a symlink. */
export async function identifyFile(path: string): Promise<FileIdentity & { size: number }> {
  const handle = await fsp.open(path, READ_FLAGS);
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) throw new Error("Not a regular file.");
    return { ...identityOf(stat), size: Number(stat.size) };
  } finally {
    await handle.close();
  }
}
