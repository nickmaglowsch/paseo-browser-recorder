import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const RECORDING_TIMELINE_KIND = "browser-recording";
export const RECORDING_TIMELINE_VERSION = 1;

export const RecordingMimeTypeSchema = z.enum(["video/mp4", "video/webm"]);

export const RecordingTimelineDataSchema = z.object({
  recordingId: z.string(),
  browserId: z.string(),
  outputPath: z.string(),
  fileName: z.string(),
  mimeType: RecordingMimeTypeSchema,
  durationSeconds: z.number(),
  frames: z.number(),
  captures: z.number(),
  fps: z.number(),
  width: z.number(),
  height: z.number(),
  sizeBytes: z.number(),
  stoppedBy: z.string(),
  createdAt: z.string(),
});

export type RecordingTimelineData = z.output<typeof RecordingTimelineDataSchema>;

/** Largest chunk the client may ask for in one readChunk call. */
export const MAX_CHUNK_BYTES = 4 * 1024 * 1024;

export const getRecordingMetaRpc = defineRpc({
  name: "recording.meta",
  input: z.object({ recordingId: z.string().min(1) }),
  output: z.object({
    exists: z.boolean(),
    sizeBytes: z.number(),
    mimeType: RecordingMimeTypeSchema,
    fileName: z.string(),
    outputPath: z.string(),
  }),
});

/** JPEG poster bytes, or an empty array when no poster is available. */
export const getRecordingThumbnailRpc = defineRpc({
  name: "recording.thumbnail",
  input: z.object({ recordingId: z.string().min(1) }),
  output: z.instanceof(Uint8Array),
});

/** Raw bytes of the video file. A short or empty result means end of file. */
export const readRecordingChunkRpc = defineRpc({
  name: "recording.read-chunk",
  input: z.object({
    recordingId: z.string().min(1),
    offset: z.number().int().min(0),
    length: z.number().int().min(1).max(MAX_CHUNK_BYTES),
  }),
  output: z.instanceof(Uint8Array),
});
