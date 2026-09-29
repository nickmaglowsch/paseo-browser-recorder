import type { PluginServerContext } from "@getpaseo/plugin/server";
import { mcpUrl, startMcpServer } from "./server/mcp";
import { Recorder } from "./server/recorder";

export default function contribute(server: PluginServerContext) {
  const recorder = new Recorder();
  const http = startMcpServer(recorder);
  http.on("error", (error) => console.error("[recorder] MCP server failed:", error));
  console.log(`[recorder] MCP server listening at ${mcpUrl.replace(/[^/]+$/, "<token>")}`);

  // Every new agent gets the recorder tools. Agents created before install don't.
  server.before("agent.create", ({ request }) => ({
    ...request,
    config: {
      ...request.config,
      mcpServers: {
        ...request.config.mcpServers,
        "browser-recorder": { type: "http", url: mcpUrl },
      },
    },
  }));
  server.on("agent.archived", ({ agent }) => {
    void recorder.stopWhere((r) => r.callerAgentId === agent.id, "agent_archived");
  });
  server.on("workspace.archived", ({ workspace }) => {
    void recorder.stopWhere((r) => r.workspaceId === workspace.id, "workspace_archived");
  });

  return async () => {
    await recorder.stopWhere(() => true, "plugin_stopped");
    http.close();
    http.closeAllConnections();
  };
}
