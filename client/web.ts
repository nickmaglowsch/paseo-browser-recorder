// The only client module that touches DOM, Blob, or URL APIs. Every export is
// gated on Platform.OS === "web" and has a native no-op.
import { createElement, useEffect, useState, type ReactElement } from "react";
import { Platform } from "react-native";

interface WebBlobUrlApi {
  createObjectURL(blob: unknown): string;
  revokeObjectURL(url: string): void;
}

interface WebGlobals {
  Blob?: new (parts: unknown[], options?: { type?: string }) => unknown;
  URL?: WebBlobUrlApi;
  document?: {
    createElement(tag: string): {
      href: string;
      download: string;
      rel: string;
      style: { display: string };
      click(): void;
      remove(): void;
    };
    body?: { appendChild(node: unknown): void };
  };
}

function web(): WebGlobals | null {
  if (Platform.OS !== "web") return null;
  return globalThis as unknown as WebGlobals;
}

export function isWebVideoSupported(): boolean {
  const g = web();
  return Boolean(g?.Blob && g.URL?.createObjectURL && g.document);
}

/** A blob: URL for the bytes, or null on native. Call revoke when done. */
export function createMediaObjectUrl(
  bytes: Uint8Array,
  mimeType: string,
): { url: string; revoke: () => void } | null {
  const g = web();
  if (!g?.Blob || !g.URL?.createObjectURL) return null;
  const url = g.URL.createObjectURL(new g.Blob([bytes], { type: mimeType }));
  let revoked = false;
  return {
    url,
    revoke: () => {
      if (revoked) return;
      revoked = true;
      g.URL?.revokeObjectURL(url);
    },
  };
}

/** Same as createMediaObjectUrl, tied to a component's lifetime. */
export function useMediaObjectUrl(bytes: Uint8Array | null | undefined, mimeType: string): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!bytes || bytes.length === 0) {
      setUrl(null);
      return;
    }
    const media = createMediaObjectUrl(bytes, mimeType);
    setUrl(media?.url ?? null);
    return () => media?.revoke();
  }, [bytes, mimeType]);
  return url;
}

export interface WebVideoPlayerProps {
  bytes: Uint8Array;
  mimeType: string;
  backgroundColor: string;
  autoPlay?: boolean;
}

/** An HTML video element over a blob: URL that is revoked on unmount or change. */
export function WebVideoPlayer({ bytes, mimeType, backgroundColor, autoPlay = true }: WebVideoPlayerProps): ReactElement | null {
  const url = useMediaObjectUrl(bytes, mimeType);
  if (!url || Platform.OS !== "web") return null;
  return createElement("video" as string, {
    src: url,
    controls: true,
    playsInline: true,
    autoPlay,
    style: {
      width: "100%",
      maxHeight: 420,
      display: "block",
      borderRadius: 8,
      backgroundColor,
    },
  });
}

/** Saves the bytes through the browser's download flow. False when it cannot. */
export function triggerWebDownload(bytes: Uint8Array, mimeType: string, fileName: string): boolean {
  const g = web();
  const doc = g?.document;
  if (!doc?.createElement || !doc.body || !g?.Blob || !g.URL?.createObjectURL) {
    return false;
  }
  let media: ReturnType<typeof createMediaObjectUrl> = null;
  let link: ReturnType<NonNullable<WebGlobals["document"]>["createElement"]> | null = null;
  let started = false;
  try {
    media = createMediaObjectUrl(bytes, mimeType);
    if (!media) return false;
    link = doc.createElement("a");
    link.href = media.url;
    link.download = fileName;
    link.rel = "noopener";
    link.style.display = "none";
    doc.body.appendChild(link);
    link.click();
    started = true;
    return true;
  } catch {
    return false;
  } finally {
    try {
      link?.remove();
    } catch {
      // Already detached.
    }
    if (media) {
      // The browser reads the blob after click() returns; give it time.
      if (started) setTimeout(media.revoke, 60_000);
      else media.revoke();
    }
  }
}
