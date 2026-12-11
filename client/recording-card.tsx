import { useRpc, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Image, Platform, Pressable, Text, View } from "react-native";
import {
  getRecordingMetaRpc,
  getRecordingThumbnailRpc,
  readRecordingChunkRpc,
  type RecordingTimelineData,
} from "../shared/recording";
import { describeStop, formatBytes, formatDuration, toBase64 } from "./format";
import { CHUNK_BYTES, LoadCanceledError, MissingVideoError, subscribeVideoLoad, type VideoLoadSubscription } from "./load";
import { isWebVideoSupported, triggerWebDownload, useMediaObjectUrl, WebVideoPlayer } from "./web";

type VideoState =
  | { status: "idle" }
  | { status: "loading"; loaded: number; total: number }
  | { status: "ready"; bytes: Uint8Array }
  | { status: "missing" }
  | { status: "error"; message: string };

/** Streams the whole video through readChunk, reporting progress. */
function useVideoBytes(recordingId: string) {
  const getMeta = useRpc(getRecordingMetaRpc);
  const readChunk = useRpc(readRecordingChunkRpc);
  const [state, setState] = useState<VideoState>({ status: "idle" });
  const run = useRef(0);
  const ready = useRef<Uint8Array | null>(null);
  const subscriptions = useRef(new Set<VideoLoadSubscription>());

  // A new recording, or unmount, drops the old state, ignores late results and
  // leaves the shared load synchronously on commit so no microtask for the old
  // recording can fire after the new recording is displayed.
  useLayoutEffect(() => {
    run.current += 1;
    ready.current = null;
    setState({ status: "idle" });
    const subs = subscriptions.current;
    return () => {
      run.current += 1;
      ready.current = null;
      for (const sub of subs) sub.unsubscribe();
      subs.clear();
    };
  }, [recordingId]);

  /** Resolves the bytes, or throws with a message for the user. */
  const load = useCallback(async (): Promise<Uint8Array> => {
    if (ready.current) return ready.current;
    const token = run.current;
    const alive = () => run.current === token;
    const sub = subscribeVideoLoad(recordingId, getMeta, readChunk, (loaded, total) => {
      if (alive()) setState({ status: "loading", loaded, total });
    });
    subscriptions.current.add(sub);
    try {
      const bytes = await sub.promise;
      if (alive()) {
        ready.current = bytes;
        setState({ status: "ready", bytes });
      }
      return bytes;
    } catch (error) {
      if (alive() && !(error instanceof LoadCanceledError)) {
        setState(
          error instanceof MissingVideoError
            ? { status: "missing" }
            : { status: "error", message: error instanceof Error ? error.message : String(error) },
        );
      }
      throw error;
    } finally {
      sub.unsubscribe();
      subscriptions.current.delete(sub);
    }
  }, [getMeta, readChunk, recordingId]);

  return { state, load };
}

export function RecordingCard({ item, theme, layout }: PluginTimelineItemProps<RecordingTimelineData>) {
  const data = item.data;
  const colors = theme.colors;
  const fontSize = {
    xs: (theme.fontSize?.sm ?? 13) - 1,
    sm: theme.fontSize?.sm ?? 13,
    base: theme.fontSize?.base ?? 14,
  };
  const compact = layout.compact;
  const toast = useToast();
  const canPlayInline = isWebVideoSupported();

  const getMeta = useRpc(getRecordingMetaRpc);
  const getThumbnail = useRpc(getRecordingThumbnailRpc);
  const meta = useQuery({
    queryKey: ["browser-recorder", "meta", data.recordingId],
    queryFn: () => getMeta({ recordingId: data.recordingId }),
    staleTime: 30_000,
  });
  const thumbnail = useQuery({
    queryKey: ["browser-recorder", "thumbnail", data.recordingId],
    queryFn: () => getThumbnail({ recordingId: data.recordingId }),
    staleTime: Number.POSITIVE_INFINITY,
  });

  const webPosterUrl = useMediaObjectUrl(Platform.OS === "web" ? thumbnail.data : null, "image/jpeg");
  const posterUri = useMemo(() => {
    if (Platform.OS === "web") return webPosterUrl;
    const bytes = thumbnail.data;
    return bytes && bytes.length > 0 ? `data:image/jpeg;base64,${toBase64(bytes)}` : null;
  }, [thumbnail.data, webPosterUrl]);

  const { state: video, load } = useVideoBytes(data.recordingId);
  const [playing, setPlaying] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  /** Single-flight guard: set synchronously, so a fast second press is ignored. */
  const downloadingRef = useRef(false);
  const mounted = useRef(true);
  /** Incremented synchronously on unmount and recordingId changes so switching A → B or A → B → A invalidates earlier downloads before microtasks fire. */
  const generation = useRef(0);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      generation.current += 1;
    };
  }, []);
  useLayoutEffect(() => {
    generation.current += 1;
    downloadingRef.current = false;
    setPlaying(false);
    setDownloadError(null);
    setDownloading(false);
    return () => {
      generation.current += 1;
      downloadingRef.current = false;
    };
  }, [data.recordingId]);

  const missing = meta.data?.exists === false || video.status === "missing";
  const aspectRatio = data.width > 0 && data.height > 0 ? data.width / data.height : 16 / 10;
  const stopNote = describeStop(data.stoppedBy);

  const play = useCallback(() => {
    setPlaying(true);
    if (video.status !== "ready") void load().catch(() => {});
  }, [load, video.status]);

  const copyPath = useCallback(async () => {
    try {
      await copyText(data.outputPath);
      toast.show("Path copied", { variant: "success" });
    } catch {
      toast.error("Could not copy. Select the path and copy it.");
    }
  }, [data.outputPath, toast]);

  const download = useCallback(async () => {
    if (downloadingRef.current) return;
    // Bound to this exact card lifetime/generation: switching away and back
    // (A -> B -> A) or unmounting invalidates the token.
    const token = generation.current;
    const current = () => mounted.current && generation.current === token;
    downloadingRef.current = true;
    setDownloadError(null);
    setDownloading(true);
    try {
      const bytes = await load();
      if (!current()) return;
      if (!triggerWebDownload(bytes, data.mimeType, data.fileName)) {
        setDownloadError("Download is not available here. Use Copy path and open the file locally.");
      }
    } catch (error) {
      if (!current() || error instanceof MissingVideoError || error instanceof LoadCanceledError) return;
      setDownloadError(error instanceof Error ? error.message : String(error));
    } finally {
      if (current()) {
        downloadingRef.current = false;
        setDownloading(false);
      }
    }
  }, [data.fileName, data.mimeType, data.recordingId, load]);

  const badge = (label: string) => (
    <View
      key={label}
      style={{
        paddingHorizontal: 8,
        paddingVertical: 2,
        borderRadius: 999,
        backgroundColor: colors.surface2,
        borderWidth: 1,
        borderColor: colors.border,
      }}
    >
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.xs }}>{label}</Text>
    </View>
  );

  const button = (label: string, onPress: () => void, accessibilityLabel: string) => (
    <Pressable
      key={label}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      onPress={onPress}
      style={({ pressed }) => ({
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: pressed ? colors.surface2 : colors.surface1,
      })}
    >
      <Text style={{ color: colors.foreground, fontSize: fontSize.sm }}>{label}</Text>
    </Pressable>
  );

  const poster = (overlay: ReactNode) => (
    <View style={{ width: "100%", aspectRatio, maxHeight: 420, backgroundColor: colors.surface2 }}>
      {posterUri ? (
        <Image
          source={{ uri: posterUri }}
          resizeMode="contain"
          accessibilityLabel={`First look at ${data.fileName}`}
          style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
        />
      ) : null}
      <View
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          alignItems: "center",
          justifyContent: "center",
          padding: 16,
        }}
      >
        {overlay}
      </View>
      <View
        style={{
          position: "absolute",
          right: 8,
          bottom: 8,
          paddingHorizontal: 6,
          paddingVertical: 2,
          borderRadius: 4,
          backgroundColor: colors.surface0,
          opacity: 0.9,
        }}
      >
        <Text style={{ color: colors.foreground, fontSize: fontSize.xs }}>{formatDuration(data.durationSeconds)}</Text>
      </View>
    </View>
  );

  let media: ReactNode;
  if (meta.isError && !playing) {
    media = (
      <View style={{ padding: compact ? 12 : 16, gap: 8, backgroundColor: colors.surface2, alignItems: "flex-start" }}>
        <Text style={{ color: colors.statusDanger, fontSize: fontSize.sm }}>
          Could not check the video file: {meta.error instanceof Error ? meta.error.message : String(meta.error)}
        </Text>
        {button("Retry", () => void meta.refetch(), "Check the video file again")}
      </View>
    );
  } else if (missing) {
    media = (
      <View style={{ padding: compact ? 12 : 16, gap: 4, backgroundColor: colors.surface2 }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.sm }}>
          Video file was moved or deleted from disk
        </Text>
        <Text selectable style={{ color: colors.foregroundMuted, fontSize: fontSize.xs }}>
          {data.outputPath}
        </Text>
      </View>
    );
  } else if (!canPlayInline) {
    media = (
      <View>
        {poster(null)}
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.sm, padding: compact ? 10 : 12 }}>
          Inline video playback is available in Paseo desktop and web.
        </Text>
      </View>
    );
  } else if (playing && video.status === "ready") {
    media = (
      <View style={{ padding: 8 }}>
        <WebVideoPlayer bytes={video.bytes} mimeType={data.mimeType} backgroundColor={colors.surface0} />
      </View>
    );
  } else if (playing && video.status === "error") {
    media = poster(
      <View style={{ alignItems: "center", gap: 8 }}>
        <Text style={{ color: colors.statusDanger, fontSize: fontSize.sm, textAlign: "center" }}>
          Could not load the video: {video.message}
        </Text>
        {button("Retry", () => void load().catch(() => {}), "Try loading the video again")}
      </View>,
    );
  } else if (playing) {
    const percent = video.status === "loading" && video.total > CHUNK_BYTES ? Math.floor((video.loaded / video.total) * 100) : null;
    media = poster(
      <View
        style={{
          alignItems: "center",
          gap: 8,
          paddingHorizontal: 14,
          paddingVertical: 10,
          borderRadius: 8,
          backgroundColor: colors.surface0,
          opacity: 0.92,
        }}
      >
        <ActivityIndicator color={colors.accent} />
        <Text style={{ color: colors.foreground, fontSize: fontSize.sm }}>
          {percent === null ? "Loading video…" : `Loading video… ${percent}%`}
        </Text>
      </View>,
    );
  } else {
    media = poster(
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Play ${data.fileName}`}
        onPress={play}
        style={({ pressed }) => ({
          width: 56,
          height: 56,
          borderRadius: 28,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: colors.accent,
          opacity: pressed ? 0.85 : 1,
        })}
      >
        <Text style={{ color: colors.accentForeground, fontSize: 22, marginLeft: 3 }}>{"▶︎"}</Text>
      </Pressable>,
    );
  }

  return (
    <View
      style={{
        marginVertical: 6,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
        overflow: "hidden",
        maxWidth: 760,
      }}
    >
      <View style={{ padding: compact ? 10 : 12, gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: colors.statusDanger }} />
          <Text numberOfLines={1} style={{ flex: 1, color: colors.foreground, fontSize: fontSize.base, fontWeight: "600" }}>
            {data.fileName}
          </Text>
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {badge(formatDuration(data.durationSeconds))}
          {data.width > 0 ? badge(`${data.width}×${data.height}`) : null}
          {badge(`${data.fps} fps`)}
          {badge(formatBytes(data.sizeBytes))}
        </View>
      </View>
      <View style={{ borderTopWidth: 1, borderBottomWidth: 1, borderColor: colors.border }}>{media}</View>
      <View
        style={{
          flexDirection: compact ? "column" : "row",
          alignItems: compact ? "stretch" : "center",
          gap: 8,
          padding: compact ? 10 : 12,
        }}
      >
        <View style={{ flexDirection: "row", gap: 8 }}>
          {button("Copy path", () => void copyPath(), `Copy the path of ${data.fileName}`)}
          {canPlayInline && !missing
            ? button(downloading ? "Downloading…" : "Download", () => void download(), `Download ${data.fileName}`)
            : null}
        </View>
        {downloadError ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 1 }}>
            <Text style={{ flexShrink: 1, color: colors.statusDanger, fontSize: fontSize.xs }}>
              Download failed: {downloadError}
            </Text>
            {button("Retry download", () => void download(), `Try downloading ${data.fileName} again`)}
          </View>
        ) : null}
        {stopNote ? (
          <Text style={{ flex: compact ? undefined : 1, textAlign: compact ? "left" : "right", color: colors.statusWarning, fontSize: fontSize.xs }}>
            {stopNote}
          </Text>
        ) : null}
      </View>
    </View>
  );
}
