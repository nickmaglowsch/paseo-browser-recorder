// A minimal live Matroska writer for PNG frames with millisecond timestamps.
//
// ffmpeg's image2pipe demuxer gives frames timestamps by count, and it reads
// ahead, so wall-clock stamping on its side lands every frame at EOF. A Matroska
// stream carries each frame's capture time with it, so each PNG is sent once
// and ffmpeg's `fps` filter fills the gaps between captures.

const UNKNOWN_SIZE = Buffer.from([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
/** Cluster-relative block times are signed 16-bit milliseconds. */
const MAX_CLUSTER_SPAN_MS = 30_000;

function size8(length: number): Buffer {
  const out = Buffer.alloc(8);
  out[0] = 0x01;
  out.writeUIntBE(length, 2, 6);
  return out;
}

function element(id: number[], payload: Buffer): Buffer {
  return Buffer.concat([Buffer.from(id), size8(payload.length), payload]);
}

function uint(id: number[], value: number): Buffer {
  const bytes: number[] = [];
  let rest = value;
  do {
    bytes.unshift(rest % 256);
    rest = Math.floor(rest / 256);
  } while (rest > 0);
  return element(id, Buffer.from(bytes));
}

function text(id: number[], value: string): Buffer {
  return element(id, Buffer.from(value, "utf8"));
}

/** BITMAPINFOHEADER for the VFW codec mapping, with the MPNG fourcc. */
function bitmapInfoHeader(width: number, height: number): Buffer {
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(width, 4);
  header.writeInt32LE(height, 8);
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(24, 14);
  header.write("MPNG", 16, "latin1");
  header.writeUInt32LE(width * height * 3, 20);
  return header;
}

/** EBML header, Segment (unknown size), Info, and one PNG video track. */
export function mkvHeader(width: number, height: number, frameMs: number): Buffer {
  const ebml = element(
    [0x1a, 0x45, 0xdf, 0xa3],
    Buffer.concat([
      uint([0x42, 0x86], 1),
      uint([0x42, 0xf7], 1),
      uint([0x42, 0xf2], 4),
      uint([0x42, 0xf3], 8),
      text([0x42, 0x82], "matroska"),
      uint([0x42, 0x87], 4),
      uint([0x42, 0x85], 2),
    ]),
  );
  const info = element(
    [0x15, 0x49, 0xa9, 0x66],
    Buffer.concat([
      uint([0x2a, 0xd7, 0xb1], 1_000_000),
      text([0x4d, 0x80], "paseo-browser-recorder"),
      text([0x57, 0x41], "paseo-browser-recorder"),
    ]),
  );
  const track = element(
    [0xae],
    Buffer.concat([
      uint([0xd7], 1),
      uint([0x73, 0xc5], 1),
      uint([0x83], 1),
      // Each block lasts one output frame unless the next one comes sooner. ffmpeg
      // otherwise guesses the last frame's length from the gap before it.
      uint([0x23, 0xe3, 0x83], Math.round(frameMs * 1_000_000)),
      text([0x86], "V_MS/VFW/FOURCC"),
      element([0x63, 0xa2], bitmapInfoHeader(width, height)),
      element([0xe0], Buffer.concat([uint([0xb0], width), uint([0xba], height)])),
    ]),
  );
  const tracks = element([0x16, 0x54, 0xae, 0x6b], track);
  return Buffer.concat([ebml, Buffer.from([0x18, 0x53, 0x80, 0x67]), UNKNOWN_SIZE, info, tracks]);
}

/** Splits frames into clusters and encodes each as a keyframe SimpleBlock. */
export class MkvFrameWriter {
  private clusterStart = -1;
  private lastMs = -1;

  /** Bytes for one frame. Times must not go backwards; equal times are nudged by 1 ms. */
  frame(png: Buffer, ms: number): Buffer {
    const time = Math.max(Math.round(ms), this.lastMs + 1);
    this.lastMs = time;
    const parts: Buffer[] = [];
    if (this.clusterStart < 0 || time - this.clusterStart > MAX_CLUSTER_SPAN_MS) {
      this.clusterStart = time;
      parts.push(Buffer.from([0x1f, 0x43, 0xb6, 0x75]), UNKNOWN_SIZE, uint([0xe7], time));
    }
    const blockHeader = Buffer.alloc(4);
    blockHeader[0] = 0x81; // track 1
    blockHeader.writeInt16BE(time - this.clusterStart, 1);
    blockHeader[3] = 0x80; // keyframe
    parts.push(Buffer.from([0xa3]), size8(blockHeader.length + png.length), blockHeader, png);
    return Buffer.concat(parts);
  }

  get lastTimeMs(): number {
    return this.lastMs;
  }
}
