import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { LIMITS, Recorder } from "./server/recorder";
import { RecordingStore } from "./server/store";
import { getRecordingMetaRpc, getRecordingThumbnailRpc, readRecordingChunkRpc } from "./shared/recording";

export default function contribute(server: PluginServerContext) {
  const store = new RecordingStore();
  const recorder = new Recorder({ store });

  const browserRecordStart = defineAgentTool({
    name: "browser_record_start",
    title: "Start browser recording",
    description:
      "Start recording a Paseo browser tab to video in the background (no focus change). Captures the viewport on a timer and encodes with ffmpeg. Stops on browser_record_stop, after maxSeconds, when the tab closes, or when this agent closes. The finished video appears as a player in this chat.",
    input: z.object({
      browserId: z.string().min(1).describe("Tab ID from browser_new_tab or browser_list_tabs."),
      fps: z
        .number()
        .min(LIMITS.fps.min)
        .max(LIMITS.fps.max)
        .optional()
        .describe(`Frames per second, ${LIMITS.fps.min}-${LIMITS.fps.max}. Default ${LIMITS.fps.default}.`),
      outputPath: z
        .string()
        .optional()
        .describe("Absolute .mp4 or .webm path that does not exist yet. Default: a new .mp4 under the system temp dir."),
      maxSeconds: z
        .number()
        .min(LIMITS.maxSeconds.min)
        .max(LIMITS.maxSeconds.max)
        .optional()
        .describe(`Safety limit in seconds, ${LIMITS.maxSeconds.min}-${LIMITS.maxSeconds.max}. Default ${LIMITS.maxSeconds.default}.`),
      maxWidth: z
        .number()
        .min(LIMITS.maxWidth.min)
        .max(LIMITS.maxWidth.max)
        .optional()
        .describe(`Largest video width in pixels, ${LIMITS.maxWidth.min}-${LIMITS.maxWidth.max}. Default ${LIMITS.maxWidth.default}.`),
    }),
    async execute(input, { agent, paseo }) {
      recorder.scheduleTimelineFlush(agent.id, paseo);
      const started = await recorder.start(input, { agentId: agent.id, workspaceId: agent.workspaceId, paseo });
      return {
        text: `Recording ${started.browserId} to ${started.outputPath} at ${started.fps} fps (stops by itself after ${started.maxSeconds}s). Call browser_record_stop when done.`,
        structuredContent: started,
      };
    },
  });

  const browserRecordStop = defineAgentTool({
    name: "browser_record_stop",
    title: "Stop browser recording",
    description:
      "Stop recording a Paseo browser tab, finish the video file, and return its path, size, frame count, and duration. The video also appears as an inline player in this chat (timelinePublished says whether it was added).",
    input: z.object({ browserId: z.string().min(1).describe("The browserId passed to browser_record_start.") }),
    async execute({ browserId }, { agent, paseo }) {
      recorder.scheduleTimelineFlush(agent.id, paseo);
      const result = await recorder.stopFor(browserId, { agentId: agent.id, workspaceId: agent.workspaceId });
      const pendingPlayer =
        !result.timelinePublished &&
        result.recordingId !== null &&
        store.hasPendingTimelineItem(`browser-recording-${result.recordingId}`);
      const playerNote = result.timelinePublished
        ? ""
        : pendingPlayer
          ? " The chat player will appear when this agent's chat is reopened."
          : result.detail
            ? ` ${result.detail}`
            : result.recordingId
              ? " The video is saved on disk, without a chat player."
              : " The video is saved on disk, but it could not be indexed so no chat player was added.";
      const summary = result.error
        ? `Recording of ${browserId} failed: ${result.error}`
        : `Saved ${result.durationSeconds}s video (${result.width}x${result.height}, ${result.captures} captures) to ${result.outputPath}.${playerNote}`;
      return {
        text: summary,
        structuredContent: { ...result, timelinePublished: result.timelinePublished },
        isError: Boolean(result.error),
      };
    },
  });

  const hooks = [
    server.addHook("agent.open.before", async ({ request }, context) => {
      // Fire and forget: a player saved while this agent was closed is added
      // once the reopened agent is live. Never blocks the open.
      recorder.scheduleTimelineFlush(request.agentId, context?.paseo);
      if (request.purpose === "history" || !request.capabilities.tools) return undefined;
      const disabled = request.capabilities.disabledTools ?? [];
      const isDisabled = (name: string) => disabled.some((tool) => tool === name || tool.endsWith(`__${name}`));
      const tools = [];
      const canRecord =
        Boolean(request.workspaceId) &&
        !isDisabled("browser_list_tabs") &&
        !isDisabled("browser_screenshot") &&
        !isDisabled("browser_record_start");
      if (canRecord) tools.push(browserRecordStart);
      // Always offered with tools on, so a recording in flight can be stopped.
      if (!isDisabled("browser_record_stop")) tools.push(browserRecordStop);
      if (tools.length === 0) return undefined;
      return { ...request, tools: [...request.tools, ...tools] };
    }),
    server.addHook("agent.close.after", async ({ agent }) => {
      await recorder.stopWhere((r) => r.callerAgentId === agent.id, "agent_closed");
    }),
    server.addHook("agent.archive.after", async ({ agent }) => {
      await recorder.stopWhere((r) => r.callerAgentId === agent.id, "agent_archived");
    }),
    server.addHook("workspace.archive.after", async ({ workspace }) => {
      await recorder.stopWhere((r) => r.workspaceId === workspace.id, "workspace_archived");
    }),
  ];

  // Clients name a recording by ID only; the store maps it to a path.
  server.handle(getRecordingMetaRpc, async ({ recordingId }) => store.meta(recordingId));
  server.handle(getRecordingThumbnailRpc, async ({ recordingId }) => store.thumbnail(recordingId));
  server.handle(readRecordingChunkRpc, async ({ recordingId, offset, length }) =>
    store.readChunk(recordingId, offset, length),
  );

  return async () => {
    for (const remove of hooks) remove();
    await recorder.shutdown();
  };
}
