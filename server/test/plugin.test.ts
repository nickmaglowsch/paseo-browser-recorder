import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";

describe("plugin hooks", () => {
  let dir = "";
  const hooks = new Map<string, (input: any) => Promise<any>>();
  let cleanup: () => Promise<void>;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "recorder-plugin-"));
    process.env.PASEO_RECORDER_CACHE_DIR = join(dir, "cache");
    const { default: contribute } = await import("../../index.server");
    const server = {
      addHook: (name: string, handler: (input: any) => Promise<any>) => {
        hooks.set(name, handler);
        return () => hooks.delete(name);
      },
      handle: () => () => {},
    };
    cleanup = contribute(server as never) as unknown as () => Promise<void>;
  });
  after(async () => {
    await cleanup?.();
    delete process.env.PASEO_RECORDER_CACHE_DIR;
    rmSync(dir, { recursive: true, force: true });
  });

  const request = (overrides: Record<string, unknown> = {}, capabilities: Record<string, unknown> = {}) => ({
    agentId: "agent-1",
    workspaceId: "ws-1",
    purpose: "interactive",
    tools: [],
    capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true, ...capabilities },
    ...overrides,
  });

  const toolNames = async (req: unknown): Promise<string[] | null> => {
    const result = await hooks.get("agent.open.before")!({ request: req });
    return result ? result.tools.map((tool: { name: string }) => tool.name) : null;
  };

  test("adds both tools when browser tools are available", async () => {
    assert.deepEqual(await toolNames(request()), ["browser_record_start", "browser_record_stop"]);
  });

  test("leaves out start without a workspace or with browser tools disabled, keeps stop", async () => {
    assert.deepEqual(await toolNames(request({ workspaceId: null })), ["browser_record_stop"]);
    assert.deepEqual(await toolNames(request({}, { disabledTools: ["browser_screenshot"] })), ["browser_record_stop"]);
    assert.deepEqual(await toolNames(request({}, { disabledTools: ["mcp__paseo__browser_list_tabs"] })), [
      "browser_record_stop",
    ]);
  });

  test("adds nothing for history or tool-less sessions", async () => {
    assert.equal(await toolNames(request({ purpose: "history" })), null);
    assert.equal(await toolNames(request({}, { tools: false })), null);
  });
});
