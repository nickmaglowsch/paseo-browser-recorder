const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Pure-JS base64, for data: URIs on native platforms. */
export function toBase64(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += BASE64[(n >> 18) & 63] + BASE64[(n >> 12) & 63] + BASE64[(n >> 6) & 63] + BASE64[n & 63];
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = bytes[i] << 16;
    out += `${BASE64[(n >> 18) & 63]}${BASE64[(n >> 12) & 63]}==`;
  } else if (rest === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out += `${BASE64[(n >> 18) & 63]}${BASE64[(n >> 12) & 63]}${BASE64[(n >> 6) & 63]}=`;
  }
  return out;
}

export function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

const STOP_REASONS: Record<string, string> = {
  max_seconds: "Stopped at the time limit",
  browser_tab_closed: "Stopped when the tab closed",
  browser_tab_not_found: "Stopped when the tab closed",
  browser_no_host: "Stopped when the browser host went away",
  agent_closed: "Stopped when the agent closed",
  agent_archived: "Stopped when the agent was archived",
  workspace_archived: "Stopped when the workspace was archived",
  plugin_stopped: "Stopped when the plugin stopped",
  ffmpeg_failed: "Stopped because ffmpeg failed",
};

export function describeStop(stoppedBy: string): string | null {
  if (stoppedBy === "stop_tool") return null;
  if (stoppedBy.startsWith("capture_failed")) return "Stopped after repeated capture failures";
  return STOP_REASONS[stoppedBy] ?? `Stopped automatically (${stoppedBy})`;
}
