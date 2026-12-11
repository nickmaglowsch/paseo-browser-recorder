import type { PluginClientContext } from "@getpaseo/plugin/client";
import { RecordingCard } from "./client/recording-card";
import {
  RECORDING_TIMELINE_KIND,
  RECORDING_TIMELINE_VERSION,
  RecordingTimelineDataSchema,
} from "./shared/recording";

export default function contribute(client: PluginClientContext) {
  return client.addTimelineRenderer({
    kind: RECORDING_TIMELINE_KIND,
    version: RECORDING_TIMELINE_VERSION,
    schema: RecordingTimelineDataSchema,
    Component: RecordingCard,
  });
}
