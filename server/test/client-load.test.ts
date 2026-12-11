import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  CHUNK_BYTES,
  LoadCanceledError,
  MAX_CLIENT_VIDEO_BYTES,
  MissingVideoError,
  readWholeVideo,
  sharedVideoLoad,
  subscribeVideoLoad,
} from "../../client/load";

function fakeFile(bytes: Uint8Array, options: { reportedSize?: number; truncateAt?: number } = {}) {
  let chunkCalls = 0;
  let metaCalls = 0;
  return {
    get chunkCalls() {
      return chunkCalls;
    },
    get metaCalls() {
      return metaCalls;
    },
    getMeta: async () => {
      metaCalls += 1;
      return { exists: true, sizeBytes: options.reportedSize ?? bytes.length };
    },
    readChunk: async ({ offset, length }: { recordingId: string; offset: number; length: number }) => {
      chunkCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 1));
      const end = Math.min(offset + length, options.truncateAt ?? bytes.length);
      return bytes.slice(Math.min(offset, end), end);
    },
  };
}

describe("client video loading", () => {
  test("reads the whole file in chunks with progress", async () => {
    const bytes = new Uint8Array(CHUNK_BYTES * 2 + 10).map((_, i) => i % 251);
    const file = fakeFile(bytes);
    const progress: number[] = [];
    const out = await readWholeVideo("r", file.getMeta, file.readChunk, (loaded) => progress.push(loaded));
    assert.deepEqual(out, bytes);
    assert.equal(file.chunkCalls, 3);
    assert.equal(progress.at(-1), bytes.length);
  });

  test("an empty file is an error, not an empty video", async () => {
    const file = fakeFile(new Uint8Array(0));
    await assert.rejects(readWholeVideo("r", file.getMeta, file.readChunk), /empty/);
    assert.equal(file.chunkCalls, 0);
  });

  test("an oversized file is refused before allocating", async () => {
    const file = fakeFile(new Uint8Array(1), { reportedSize: MAX_CLIENT_VIDEO_BYTES + 1 });
    await assert.rejects(readWholeVideo("r", file.getMeta, file.readChunk), /Copy path/);
    assert.equal(file.chunkCalls, 0);
  });

  test("an early end of file is reported", async () => {
    const file = fakeFile(new Uint8Array(5000), { truncateAt: 1000 });
    await assert.rejects(readWholeVideo("r", file.getMeta, file.readChunk), /ended early/);
  });

  test("a missing file throws MissingVideoError", async () => {
    await assert.rejects(
      readWholeVideo("r", async () => ({ exists: false, sizeBytes: 0 }), async () => new Uint8Array(0)),
      MissingVideoError,
    );
  });

  test("concurrent Play and Download share one load per recording", async () => {
    const file = fakeFile(new Uint8Array(CHUNK_BYTES + 5));
    const a: number[] = [];
    const b: number[] = [];
    const [one, two] = await Promise.all([
      sharedVideoLoad("shared", file.getMeta, file.readChunk, (loaded) => a.push(loaded)),
      sharedVideoLoad("shared", file.getMeta, file.readChunk, (loaded) => b.push(loaded)),
    ]);
    assert.equal(one, two);
    assert.equal(file.metaCalls, 1);
    assert.equal(file.chunkCalls, 2);
    assert.ok(b.length > 0, "both callers get progress");
    // Once settled, a new press loads again.
    await sharedVideoLoad("shared", file.getMeta, file.readChunk, () => {});
    assert.equal(file.metaCalls, 2);
  });

  test("when the last subscriber leaves, no more chunks are asked for", async () => {
    const total = CHUNK_BYTES * 5;
    let chunkCalls = 0;
    let metaCalls = 0;
    const gates: Array<() => void> = [];
    const getMeta = async () => {
      metaCalls += 1;
      return { exists: true, sizeBytes: total };
    };
    const readChunk = async ({ length }: { recordingId: string; offset: number; length: number }) => {
      chunkCalls += 1;
      await new Promise<void>((resolve) => gates.push(resolve));
      return new Uint8Array(length);
    };
    const waitFor = async (condition: () => boolean) => {
      for (let i = 0; i < 100 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 1));
    };

    const play = subscribeVideoLoad("cancel-me", getMeta, readChunk, () => {});
    const download = subscribeVideoLoad("cancel-me", getMeta, readChunk, () => {});
    await waitFor(() => gates.length === 1);
    assert.equal(chunkCalls, 1);

    // One card leaves: the other still loads.
    play.unsubscribe();
    play.unsubscribe(); // Idempotent: does not count twice.
    gates.shift()!();
    await waitFor(() => gates.length === 1);
    assert.equal(chunkCalls, 2);

    // The last one leaves mid-chunk: the chunk in flight finishes, nothing more is asked for.
    download.unsubscribe();
    gates.shift()!();
    await assert.rejects(download.promise, LoadCanceledError);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(chunkCalls, 2, "no read-chunk after the last unsubscribe");
    assert.equal(gates.length, 0);

    // The canceled load was dropped: a new press starts a fresh one.
    const again = subscribeVideoLoad("cancel-me", getMeta, readChunk, () => {});
    await waitFor(() => gates.length === 1);
    assert.equal(metaCalls, 2);
    again.unsubscribe();
    gates.shift()!();
    await assert.rejects(again.promise, LoadCanceledError);
  });
});
