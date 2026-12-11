import { formatBytes } from "./format";

export const CHUNK_BYTES = 2 * 1024 * 1024;
/** Largest video the card loads into memory for playback or download. */
export const MAX_CLIENT_VIDEO_BYTES = 64 * 1024 * 1024;

export class MissingVideoError extends Error {
  constructor() {
    super("The video file was moved or deleted from disk.");
  }
}

export type GetMeta = (input: { recordingId: string }) => Promise<{ exists: boolean; sizeBytes: number }>;
export type ReadChunk = (input: { recordingId: string; offset: number; length: number }) => Promise<Uint8Array>;
type Progress = (loaded: number, total: number) => void;

/** The load was dropped because no card waits for it any more. */
export class LoadCanceledError extends Error {
  constructor() {
    super("The video load was canceled.");
  }
}

interface SharedLoad {
  promise: Promise<Uint8Array>;
  listeners: Set<Progress>;
  subscribers: number;
  canceled: boolean;
}

/** One in-flight load per recordingId, shared by every Play and Download press. */
const inflight = new Map<string, SharedLoad>();

/**
 * Reads the whole video in chunks, with a size cap and an exact-length check.
 * `isCanceled` is checked before each RPC; once true, no more chunks are asked for.
 */
export async function readWholeVideo(
  recordingId: string,
  getMeta: GetMeta,
  readChunk: ReadChunk,
  onProgress: Progress = () => {},
  isCanceled: () => boolean = () => false,
): Promise<Uint8Array> {
  const meta = await getMeta({ recordingId });
  if (isCanceled()) throw new LoadCanceledError();
  if (!meta.exists) throw new MissingVideoError();
  const total = meta.sizeBytes;
  if (!Number.isSafeInteger(total) || total <= 0) throw new Error("The video file is empty.");
  if (total > MAX_CLIENT_VIDEO_BYTES) {
    throw new Error(
      `The video is ${formatBytes(total)}, over the ${formatBytes(MAX_CLIENT_VIDEO_BYTES)} limit for playing in chat. Use Copy path and open it locally.`,
    );
  }
  const out = new Uint8Array(total);
  let offset = 0;
  onProgress(0, total);
  while (offset < total) {
    if (isCanceled()) throw new LoadCanceledError();
    const want = Math.min(CHUNK_BYTES, total - offset);
    const chunk = await readChunk({ recordingId, offset, length: want });
    if (isCanceled()) throw new LoadCanceledError();
    if (chunk.length === 0 || chunk.length > want) {
      throw new Error(`The video file ended early (${formatBytes(offset)} of ${formatBytes(total)}). It may have changed on disk.`);
    }
    out.set(chunk, offset);
    offset += chunk.length;
    onProgress(offset, total);
  }
  return out;
}

export interface VideoLoadSubscription {
  promise: Promise<Uint8Array>;
  /**
   * Stops listening. When the last subscriber leaves, the shared load asks for
   * no more chunks and is dropped, so a later press starts a fresh one.
   * Idempotent.
   */
  unsubscribe(): void;
}

/** Joins (or starts) the shared load for `recordingId`. */
export function subscribeVideoLoad(
  recordingId: string,
  getMeta: GetMeta,
  readChunk: ReadChunk,
  onProgress: Progress,
): VideoLoadSubscription {
  let load = inflight.get(recordingId);
  if (!load) {
    const entry: SharedLoad = { promise: Promise.resolve(new Uint8Array(0)), listeners: new Set(), subscribers: 0, canceled: false };
    entry.promise = readWholeVideo(
      recordingId,
      getMeta,
      readChunk,
      (loaded, total) => {
        for (const listener of entry.listeners) listener(loaded, total);
      },
      () => entry.canceled,
    ).finally(() => {
      if (inflight.get(recordingId) === entry) inflight.delete(recordingId);
    });
    // Rejections reach each subscriber through its own promise.
    entry.promise.catch(() => {});
    inflight.set(recordingId, entry);
    load = entry;
  }
  const shared = load;
  shared.subscribers += 1;
  shared.listeners.add(onProgress);
  let active = true;
  const unsubscribe = () => {
    if (!active) return;
    active = false;
    shared.listeners.delete(onProgress);
    shared.subscribers -= 1;
    if (shared.subscribers <= 0) {
      shared.canceled = true;
      if (inflight.get(recordingId) === shared) inflight.delete(recordingId);
    }
  };
  const promise = shared.promise.finally(unsubscribe);
  // A caller that unsubscribed may drop its promise: no unhandled rejection.
  promise.catch(() => {});
  return { promise, unsubscribe };
}

/** subscribeVideoLoad for a caller that stays until the load settles. */
export function sharedVideoLoad(recordingId: string, getMeta: GetMeta, readChunk: ReadChunk, onProgress: Progress): Promise<Uint8Array> {
  return subscribeVideoLoad(recordingId, getMeta, readChunk, onProgress).promise;
}
