import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { Recorder } from "./recorder";

const PORT = Number(process.env.PASEO_RECORDER_PORT ?? 6790);
const SESSION_GRACE_MS = 15_000;

// The URL is saved into each agent's config, so the token must survive plugin reloads.
function loadToken(): string {
  const dir = join(homedir(), ".cache", "paseo-browser-recorder");
  const file = join(dir, "token");
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    const token = randomUUID();
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, token, { mode: 0o600 });
    return token;
  }
}

export const mcpToken = loadToken();
export const mcpUrl = `http://127.0.0.1:${PORT}/mcp/${mcpToken}`;

const StartArgs = z.object({
  browserId: z.string().min(1),
  fps: z.number().optional(),
  outputPath: z.string().optional(),
  maxSeconds: z.number().optional(),
});
const StopArgs = z.object({ browserId: z.string().min(1) });

const TOOLS = [
  {
    name: "browser_record_start",
    description:
      "Start recording a Paseo browser tab to video in the background (no focus change). Captures the viewport on a timer and encodes with ffmpeg. Stops on browser_record_stop, after maxSeconds, when the tab closes, or when this agent session ends.",
    inputSchema: {
      type: "object",
      properties: {
        browserId: { type: "string", description: "Tab ID from browser_new_tab or browser_list_tabs." },
        fps: { type: "number", description: "Frames per second, 1-15. Default 5." },
        outputPath: { type: "string", description: "Absolute .mp4 or .webm path that does not exist yet. Default: a new file under the system temp dir." },
        maxSeconds: { type: "number", description: "Safety limit, 5-3600. Default 600." },
      },
      required: ["browserId"],
    },
  },
  {
    name: "browser_record_stop",
    description: "Stop recording a Paseo browser tab, finish the video file, and return its path, frame count, and duration.",
    inputSchema: {
      type: "object",
      properties: { browserId: { type: "string" } },
      required: ["browserId"],
    },
  },
];

async function callTool(recorder: Recorder, name: string, args: unknown, sessionId: string | undefined) {
  try {
    let result: unknown;
    if (name === "browser_record_start") {
      result = await recorder.start({ ...StartArgs.parse(args), sessionId });
    } else if (name === "browser_record_stop") {
      result = await recorder.stop(StopArgs.parse(args).browserId);
    } else {
      throw new Error(`Unknown tool ${name}`);
    }
    const failed = typeof result === "object" && result !== null && "error" in result;
    return { content: [{ type: "text", text: JSON.stringify(result) }], isError: failed };
  } catch (error) {
    return { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true };
  }
}

async function handleMessage(recorder: Recorder, message: any, sessionId: string | undefined) {
  if (message.id === undefined) return null; // notification
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: message.id, result });
  switch (message.method) {
    case "initialize":
      return reply({
        protocolVersion: message.params?.protocolVersion ?? "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "paseo-browser-recorder", version: "0.1.0" },
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS });
    case "tools/call":
      return reply(await callTool(recorder, message.params?.name, message.params?.arguments ?? {}, sessionId));
    default:
      return { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } };
  }
}

async function readBody(req: IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 1_000_000) throw new Error("body too large");
  }
  return body;
}

// Minimal MCP Streamable HTTP server. Sessions exist only so a recording can stop when the
// agent that started it goes away: clients hold a GET event stream open for the session's
// lifetime, and DELETE ends it explicitly.
export function startMcpServer(recorder: Recorder): Server {
  const openStreams = new Map<string, number>();
  const graceTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const endSession = (sessionId: string, reason: string) => {
    void recorder.stopWhere((recording) => recording.sessionId === sessionId, reason);
  };

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (path !== `/mcp/${mcpToken}`) {
      res.writeHead(404).end();
      return;
    }
    const sessionId = req.headers["mcp-session-id"] as string | undefined;

    if (req.method === "GET") {
      if (!sessionId) {
        res.writeHead(405).end();
        return;
      }
      clearTimeout(graceTimers.get(sessionId));
      openStreams.set(sessionId, (openStreams.get(sessionId) ?? 0) + 1);
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(": open\n\n");
      const keepAlive = setInterval(() => res.write(": ping\n\n"), 25_000);
      req.on("close", () => {
        clearInterval(keepAlive);
        const remaining = (openStreams.get(sessionId) ?? 1) - 1;
        openStreams.set(sessionId, remaining);
        if (remaining > 0) return;
        graceTimers.set(sessionId, setTimeout(() => endSession(sessionId, "agent_session_closed"), SESSION_GRACE_MS));
      });
      return;
    }

    if (req.method === "DELETE") {
      if (sessionId) endSession(sessionId, "agent_session_closed");
      res.writeHead(200).end();
      return;
    }

    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }

    try {
      const payload = JSON.parse(await readBody(req));
      const isInitialize = !Array.isArray(payload) && payload.method === "initialize";
      // Unknown session IDs are accepted so agents keep working across plugin reloads.
      const effectiveSession = isInitialize ? randomUUID() : sessionId;
      const messages = Array.isArray(payload) ? payload : [payload];
      const replies = (await Promise.all(messages.map((m) => handleMessage(recorder, m, effectiveSession)))).filter(Boolean);
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (isInitialize && effectiveSession) headers["mcp-session-id"] = effectiveSession;
      if (replies.length === 0) {
        res.writeHead(202, headers).end();
        return;
      }
      res.writeHead(200, headers).end(JSON.stringify(Array.isArray(payload) ? replies : replies[0]));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" }).end(
        JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: String(error) } }),
      );
    }
  });
  // Event streams live as long as the agent; don't let Node's default request timeout cut them.
  server.requestTimeout = 0;
  server.listen(PORT, "127.0.0.1");
  return server;
}
