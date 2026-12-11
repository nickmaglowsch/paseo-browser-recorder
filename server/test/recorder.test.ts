import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, promises as fsp, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { runTool } from "../encoder";
import { OutputExistsError, publishExclusive } from "../files";
import {
  callDaemonTool,
  DaemonToolError,
  loopbackOrigin,
  MAX_TIMELINE_DATA_BYTES,
  normalizeDaemonUrl,
  Recorder,
  resolveDaemonToken,
  resolveDaemonUrl,
  sanitizeMessage,
  STOP_CODES,
  type CallTool,
} from "../recorder";
import { RecordingStore } from "../store";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const TOKEN = "super-secret-local-credential-value";

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("daemon URL discovery", () => {
  let home = "";
  before(() => {
    home = mkdtempSync(join(tmpdir(), "recorder-home-"));
  });
  after(() => rmSync(home, { recursive: true, force: true }));

  test("normalizes listen values", () => {
    assert.equal(normalizeDaemonUrl("127.0.0.1:6767"), "http://127.0.0.1:6767");
    assert.equal(normalizeDaemonUrl("ws://127.0.0.1:7000/"), "http://127.0.0.1:7000");
    assert.equal(normalizeDaemonUrl("wss://host:8443"), "https://host:8443");
    assert.equal(normalizeDaemonUrl("http://localhost:1"), "http://localhost:1");
    assert.equal(normalizeDaemonUrl("/tmp/paseo.sock"), null);
    assert.equal(normalizeDaemonUrl("unix:///tmp/paseo.sock"), null);
  });

  test("wildcard binds become loopback", () => {
    assert.equal(normalizeDaemonUrl("0.0.0.0:6767"), "http://127.0.0.1:6767");
    assert.equal(normalizeDaemonUrl("ws://0.0.0.0:6767"), "http://127.0.0.1:6767");
    assert.equal(normalizeDaemonUrl("[::]:6767"), "http://[::1]:6767");
    assert.equal(normalizeDaemonUrl("http://[::]:6767"), "http://[::1]:6767");
    writeFileSync(join(home, "paseo.pid"), JSON.stringify({ pid: 1, listen: "0.0.0.0:7001" }));
    assert.equal(resolveDaemonUrl({ PASEO_HOME: home }), "http://127.0.0.1:7001");
    writeFileSync(join(home, "paseo.pid"), JSON.stringify({ pid: 1, listen: "[::]:7002" }));
    assert.equal(resolveDaemonUrl({ PASEO_HOME: home }), "http://[::1]:7002");
    rmSync(join(home, "paseo.pid"));
  });

  test("env override, then paseo.pid, then the default", () => {
    assert.equal(resolveDaemonUrl({ PASEO_RECORDER_DAEMON_URL: "http://x:1/", PASEO_HOME: home }), "http://x:1");
    assert.equal(resolveDaemonUrl({ PASEO_HOME: home }), "http://127.0.0.1:6767");
    writeFileSync(join(home, "paseo.pid"), JSON.stringify({ pid: 1, listen: "127.0.0.1:7777" }));
    assert.equal(resolveDaemonUrl({ PASEO_HOME: home }), "http://127.0.0.1:7777");
  });

  test("token from env, then local-credential, else none", () => {
    assert.equal(resolveDaemonToken({ PASEO_HOME: home }), null);
    writeFileSync(join(home, "local-credential"), "secret-value\n");
    assert.equal(resolveDaemonToken({ PASEO_HOME: home }), "secret-value");
    assert.equal(resolveDaemonToken({ PASEO_HOME: home, PASEO_RECORDER_DAEMON_TOKEN: "env" }), "env");
  });

  test("only loopback http(s) origins count as loopback", () => {
    for (const ok of ["http://127.0.0.1:1", "https://localhost:2", "http://[::1]:3"]) assert.ok(loopbackOrigin(ok), ok);
    for (const bad of [
      "http://example.com:1",
      "http://10.0.0.5:6767",
      "http://127.0.0.1.evil.com",
      "ftp://127.0.0.1",
      "http://user:pw@127.0.0.1:1",
      "http://0.0.0.0:1",
      "not a url",
    ]) {
      assert.equal(loopbackOrigin(bad), null, bad);
    }
  });
});

describe("daemon calls", () => {
  test("a non-loopback daemon URL is refused before any request", async () => {
    let called = false;
    const fakeFetch = (async () => {
      called = true;
      return new Response("{}");
    }) as typeof fetch;
    await assert.rejects(
      callDaemonTool("agent", "browser_list_tabs", {}, { daemonUrl: "http://example.com:6767", token: TOKEN, fetch: fakeFetch }),
      (error: DaemonToolError) => error.code === "non_loopback" && !error.message.includes(TOKEN),
    );
    assert.equal(called, false);
  });

  test("the credential is sent to loopback, and redirects are refused", async () => {
    const seen: IncomingHttpHeaders[] = [];
    const target = createServer((req, res) => {
      seen.push(req.headers);
      res.end("{}");
    });
    const targetUrl = await listen(target);
    let daemonHeaders: IncomingHttpHeaders | null = null;
    const daemon = createServer((req, res) => {
      daemonHeaders = req.headers;
      if (req.url?.includes("redirect")) {
        res.writeHead(307, { location: `${targetUrl}/steal?token=${TOKEN}` });
        res.end();
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [], structuredContent: { ok: true } } }));
    });
    const daemonUrl = await listen(daemon);
    try {
      await callDaemonTool("agent", "browser_list_tabs", {}, { daemonUrl, token: TOKEN });
      assert.equal(daemonHeaders!["authorization"], `Bearer ${TOKEN}`);

      await assert.rejects(
        callDaemonTool("redirect", "browser_list_tabs", {}, { daemonUrl, token: TOKEN }),
        (error: DaemonToolError) =>
          error.code === "unreachable" && !error.message.includes(TOKEN) && !error.message.includes(targetUrl),
      );
      assert.equal(seen.length, 0, "the redirect target was never called");
    } finally {
      daemon.close();
      target.close();
    }
  });

  test("HTTP and RPC errors are sanitized", async () => {
    const daemon = createServer((req, res) => {
      if (req.url?.includes("http-error")) {
        res.writeHead(500);
        res.end(`boom token=${TOKEN} at http://internal.example/secret`);
        return;
      }
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          error: { message: `failed with Bearer ${TOKEN} via https://internal.example/x?token=${TOKEN}` },
        }),
      );
    });
    const daemonUrl = await listen(daemon);
    try {
      await assert.rejects(callDaemonTool("http-error", "x", {}, { daemonUrl, token: TOKEN }), (error: Error) => {
        assert.equal(error.message.includes(TOKEN), false);
        assert.equal(error.message.includes("internal.example"), false);
        return true;
      });
      await assert.rejects(callDaemonTool("rpc", "x", {}, { daemonUrl, token: TOKEN }), (error: Error) => {
        assert.equal(error.message.includes(TOKEN), false);
        assert.equal(error.message.includes("internal.example"), false);
        assert.ok(error.message.length <= 200);
        return true;
      });
    } finally {
      daemon.close();
    }
  });

  test("an unreachable daemon gives a message without the URL", async () => {
    await assert.rejects(
      callDaemonTool("a", "x", {}, { daemonUrl: "http://127.0.0.1:1", token: TOKEN }),
      (error: DaemonToolError) => error.code === "unreachable" && !error.message.includes("127.0.0.1"),
    );
  });

  test("sanitizeMessage strips secrets, bearer tokens and URLs", () => {
    const out = sanitizeMessage(`x ${TOKEN} Bearer abc.def https://h/p?q=1 token=zzz ${"y".repeat(500)}`, [TOKEN]);
    assert.equal(out.includes(TOKEN), false);
    assert.equal(out.includes("abc.def"), false);
    assert.equal(out.includes("https://"), false);
    assert.equal(out.includes("zzz"), false);
    assert.ok(out.length <= 200);
  });
});

describe("publishExclusive", () => {
  let dir = "";
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "recorder-publish-"));
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  test("links the staging file into place as 0600 and removes the staging name", async () => {
    const staging = join(dir, "s1.mp4");
    writeFileSync(staging, "video", { mode: 0o644 });
    const target = join(dir, "out1.mp4");
    const identity = await publishExclusive(staging, target);
    assert.equal(readFileSync(target, "utf8"), "video");
    assert.equal(statSync(target).mode & 0o777, 0o600);
    assert.equal(existsSync(staging), false);
    assert.equal(identity.ino, String(statSync(target, { bigint: true }).ino));
  });

  test("never replaces an existing file", async () => {
    const staging = join(dir, "s2.mp4");
    writeFileSync(staging, "new");
    const target = join(dir, "out2.mp4");
    writeFileSync(target, "original");
    await assert.rejects(publishExclusive(staging, target), OutputExistsError);
    assert.equal(readFileSync(target, "utf8"), "original");
    assert.equal(existsSync(staging), false);
  });

  /** A link that fails with EXDEV for the staging file, like a staging folder on another device. */
  const crossDevice = (staging: string, then: (a: string, b: string) => Promise<void> = fsp.link) =>
    async (existing: string, target: string) => {
      if (existing === staging) throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
      await then(existing, target);
    };
  const partials = () => readdirSync(dir).filter((name) => name.endsWith(".partial"));

  test("across devices it copies into an exclusive 0600 file", async () => {
    const staging = join(dir, "s3.mp4");
    writeFileSync(staging, Buffer.alloc(3 * 1024 * 1024, 5));
    const target = join(dir, "out3.mp4");
    const identity = await publishExclusive(staging, target, { link: crossDevice(staging) });
    assert.equal(statSync(target).size, 3 * 1024 * 1024);
    assert.equal(statSync(target).mode & 0o777, 0o600);
    assert.equal(identity.size, 3 * 1024 * 1024);
    assert.equal(existsSync(staging), false);

    const staging2 = join(dir, "s4.mp4");
    writeFileSync(staging2, "new");
    await assert.rejects(publishExclusive(staging2, target, { link: crossDevice(staging2) }), OutputExistsError);
    assert.equal(statSync(target).size, 3 * 1024 * 1024, "the existing file is untouched");
    assert.equal(statSync(target, { bigint: true }).ino, BigInt(identity.ino), "same file, not replaced");
    assert.equal(existsSync(staging2), false);
    assert.deepEqual(partials(), [], "the temp copy was removed");
  });

  test("across devices a failed publish leaves no partial target or temp file", async () => {
    const staging = join(dir, "s5.mp4");
    writeFileSync(staging, Buffer.alloc(2 * 1024 * 1024, 9));
    const target = join(dir, "out5.mp4");
    let tempSeen = "";
    const failing = crossDevice(staging, async (existing) => {
      tempSeen = existing;
      // The temp copy is complete and private before it is published.
      assert.equal(statSync(existing).size, 2 * 1024 * 1024);
      assert.equal(statSync(existing).mode & 0o777, 0o600);
      throw Object.assign(new Error("disk error"), { code: "EIO" });
    });
    await assert.rejects(publishExclusive(staging, target, { link: failing }), /disk error/);
    assert.ok(tempSeen.startsWith(join(dir, ".paseo-rec-")), "the temp file sits next to the target");
    assert.equal(existsSync(target), false, "no partial target");
    assert.equal(existsSync(tempSeen), false, "temp copy removed");
    assert.deepEqual(partials(), []);
    assert.equal(existsSync(staging), false);
  });

  test("across devices a 255-byte basename publishes cleanly", async () => {
    const staging = join(dir, "s-long.mp4");
    writeFileSync(staging, "video-long");
    const longName = `${"a".repeat(251)}.mp4`;
    const target = join(dir, longName);
    const identity = await publishExclusive(staging, target, { link: crossDevice(staging) });
    assert.equal(identity.size, 10);
    assert.equal(statSync(target).mode & 0o777, 0o600);
    assert.equal(existsSync(staging), false);
    assert.deepEqual(partials(), []);
  });

  test("across devices cleanup never removes a file that replaced the temp copy", async () => {
    const staging = join(dir, "s6.mp4");
    writeFileSync(staging, "video");
    const target = join(dir, "out6.mp4");
    let swapped = "";
    const swapping = crossDevice(staging, async (existing) => {
      swapped = existing;
      rmSync(existing);
      writeFileSync(existing, "someone else's file");
      throw Object.assign(new Error("disk error"), { code: "EIO" });
    });
    await assert.rejects(publishExclusive(staging, target, { link: swapping }), /disk error/);
    assert.equal(readFileSync(swapped, "utf8"), "someone else's file", "not ours, not removed");
    rmSync(swapped);
  });
});

describe("Recorder with a fake daemon", () => {
  let dir = "";
  let png = "";
  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "recorder-run-"));
    const result = await runTool("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=800x500",
      "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "pipe:1",
    ]);
    png = result.stdout.toString("base64");
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  interface FakeOptions {
    /** Resolves when browser_list_tabs may answer. */
    listGate?: Promise<void>;
    /** Screenshots after the first one hang until aborted. */
    hangAfterFirst?: boolean;
    screenshotError?: () => Error;
  }

  function fakeDaemon(tabs: string[], fake: FakeOptions = {}): CallTool {
    let shots = 0;
    return async (_agent, name, _args, options) => {
      if (name === "browser_list_tabs") {
        if (fake.listGate) {
          await Promise.race([
            fake.listGate,
            new Promise((_, reject) =>
              options?.signal?.addEventListener("abort", () => reject(new DaemonToolError("canceled", "aborted"))),
            ),
          ]);
        }
        return { content: [], structuredContent: { ok: true, result: { tabs: tabs.map((browserId) => ({ browserId, workspaceId: "ws-1" })) } } };
      }
      if (fake.screenshotError) throw fake.screenshotError();
      shots += 1;
      if (fake.hangAfterFirst && shots > 1) {
        await new Promise((_, reject) => {
          const timer = setTimeout(() => reject(new DaemonToolError("timeout", "timeout")), 20_000);
          options?.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new DaemonToolError("canceled", "aborted"));
          });
        });
      }
      return { content: [{ type: "image", data: png }] };
    };
  }

  const caller = (agentId = "agent-1", paseo: unknown = null) => ({ agentId, workspaceId: "ws-1", paseo: paseo as never });
  const newRecorder = (callTool: CallTool, extra: Partial<ConstructorParameters<typeof Recorder>[0]> = {}) =>
    new Recorder({ callTool, stagingDir: join(dir, "staging"), ...extra });

  function fakePaseo(append: (agentId: string, item: any) => Promise<void>) {
    return { agents: { ref: (id: string) => ({ timeline: { append: (item: unknown) => append(id, item) } }) } };
  }

  test("rejects a tab the agent cannot see", async () => {
    const recorder = newRecorder(fakeDaemon(["other"]));
    await assert.rejects(
      recorder.start({ browserId: "tab-1", outputPath: join(dir, "x.mp4") }, caller("a")),
      /not open in this agent's workspace/,
    );
    assert.equal(recorder.isRecording("tab-1"), false);
  });

  test("records, saves to the store as 0600, and appends the timeline player", async () => {
    const store = new RecordingStore(join(dir, "cache"));
    const appended: Array<{ id: string; item: any }> = [];
    const paseo = fakePaseo(async (id, item) => void appended.push({ id, item }));
    const recorder = newRecorder(fakeDaemon(["tab-1"]), { store });
    const outputPath = join(dir, "run.mp4");
    await recorder.start({ browserId: "tab-1", outputPath, fps: 5 }, caller("agent-1", paseo));
    await sleep(1200);
    const result = await recorder.stop("tab-1");
    assert.equal(result.error, undefined);
    assert.ok(result.recordingId);
    assert.equal(result.timelinePublished, true);
    assert.deepEqual([result.width, result.height], [800, 500]);
    assert.ok(result.durationSeconds > 0.9 && result.durationSeconds < 1.6, `duration ${result.durationSeconds}`);
    assert.ok(result.sizeBytes > 0);
    assert.equal(result.sizeBytes, statSync(outputPath).size);
    assert.equal(statSync(outputPath).mode & 0o777, 0o600);
    assert.equal(result.stoppedBy, "stop_tool");
    assert.equal(store.get(result.recordingId)?.outputPath, outputPath);
    assert.ok((await store.thumbnail(result.recordingId)).length > 0, "poster saved");
    assert.equal(appended.length, 1);
    const { id, item } = appended[0];
    assert.equal(id, "agent-1");
    assert.equal(item.kind, "browser-recording");
    assert.equal(item.id, `browser-recording-${result.recordingId}`);
    assert.equal(item.data.recordingId, result.recordingId);
    assert.ok(Buffer.byteLength(JSON.stringify(item.data), "utf8") <= MAX_TIMELINE_DATA_BYTES);
    assert.deepEqual(readdirSync(join(dir, "staging")), [], "staging is cleaned up");
    assert.equal(statSync(join(dir, "staging")).mode & 0o777, 0o700);
    // Stop is idempotent; stopping again returns the same result.
    assert.equal((await recorder.stop("tab-1")).recordingId, result.recordingId);
  });

  test("an existing outputPath is refused at start", async () => {
    const outputPath = join(dir, "exists.mp4");
    writeFileSync(outputPath, "keep me");
    const recorder = newRecorder(fakeDaemon(["tab-e"]));
    await assert.rejects(recorder.start({ browserId: "tab-e", outputPath }, caller()), /already exists/);
    assert.equal(readFileSync(outputPath, "utf8"), "keep me");
  });

  test("a file created at outputPath during the recording is never overwritten", async () => {
    const outputPath = join(dir, "race.mp4");
    const recorder = newRecorder(fakeDaemon(["tab-r"]));
    await recorder.start({ browserId: "tab-r", outputPath }, caller());
    await sleep(400);
    writeFileSync(outputPath, "planted");
    const result = await recorder.stop("tab-r");
    assert.match(result.error ?? "", /already exists/);
    assert.equal(result.recordingId, null);
    assert.equal(readFileSync(outputPath, "utf8"), "planted");
    assert.deepEqual(readdirSync(join(dir, "staging")), []);
  });

  test("concurrent starts on one tab: the second is refused synchronously", async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const recorder = newRecorder(fakeDaemon(["tab-c"], { listGate: gate }));
    const first = recorder.start({ browserId: "tab-c", outputPath: join(dir, "c1.mp4") }, caller());
    assert.equal(recorder.isRecording("tab-c"), true, "reserved before any await");
    await assert.rejects(
      recorder.start({ browserId: "tab-c", outputPath: join(dir, "c2.mp4") }, caller()),
      /already recording/,
    );
    open();
    await first;
    const result = await recorder.stop("tab-c");
    assert.equal(result.stoppedBy, "stop_tool");
  });

  test("stop cancels a start that is still listing tabs", async () => {
    const recorder = newRecorder(fakeDaemon(["tab-p"], { listGate: new Promise(() => {}) }));
    const starting = recorder.start({ browserId: "tab-p", outputPath: join(dir, "p.mp4") }, caller());
    const stopped = await recorder.stop("tab-p");
    assert.equal(stopped.stoppedBy, "stop_tool");
    assert.match(stopped.error ?? "", /canceled before it started/);
    await assert.rejects(starting, /canceled/);
    assert.equal(recorder.isRecording("tab-p"), false);
    assert.equal(existsSync(join(dir, "p.mp4")), false);
  });

  test("agent close fences both pending and active recordings", async () => {
    const pendingRecorder = newRecorder(fakeDaemon(["tab-x", "tab-y"], { listGate: new Promise(() => {}) }));
    const starting = pendingRecorder.start({ browserId: "tab-x", outputPath: join(dir, "x1.mp4") }, caller("agent-z"));
    await pendingRecorder.stopWhere((r) => r.callerAgentId === "agent-z", "agent_closed");
    await assert.rejects(starting, /canceled/);
    assert.equal(pendingRecorder.isRecording("tab-x"), false);

    const recorder = newRecorder(fakeDaemon(["tab-2"]));
    await recorder.start({ browserId: "tab-2", outputPath: join(dir, "auto.webm") }, caller("agent-2"));
    await sleep(500);
    await recorder.stopWhere((r) => r.callerAgentId === "agent-2", "agent_closed");
    const result = await recorder.stop("tab-2");
    assert.equal(result.stoppedBy, "agent_closed");
    assert.equal(result.error, undefined);
  });

  test("shutdown cancels pending starts, finishes active ones and refuses new starts", async () => {
    const gate = new Promise<void>(() => {});
    const tools = fakeDaemon(["tab-s1", "tab-s2"]);
    const gated = fakeDaemon(["tab-s1", "tab-s2"], { listGate: gate });
    let useGate = false;
    const recorder = newRecorder((agent, name, args, options) => (useGate ? gated : tools)(agent, name, args, options));
    await recorder.start({ browserId: "tab-s1", outputPath: join(dir, "s1.mp4") }, caller());
    useGate = true;
    const starting = recorder
      .start({ browserId: "tab-s2", outputPath: join(dir, "s2.mp4") }, caller())
      .then(() => null, (error: Error) => error);
    await sleep(400);
    await recorder.shutdown();
    assert.match((await starting)?.message ?? "", /canceled/);
    const active = await recorder.stop("tab-s1");
    assert.equal(active.stoppedBy, "plugin_stopped");
    assert.equal(recorder.isRecording("tab-s1"), false);
    assert.equal(recorder.isRecording("tab-s2"), false);
    await assert.rejects(
      recorder.start({ browserId: "tab-s3", outputPath: join(dir, "s3.mp4") }, caller()),
      /shutting down/,
    );
  });

  test("stop does not wait for a screenshot in flight", async () => {
    const recorder = newRecorder(fakeDaemon(["tab-h"], { hangAfterFirst: true }));
    await recorder.start({ browserId: "tab-h", outputPath: join(dir, "h.mp4") }, caller());
    await sleep(500);
    const started = Date.now();
    const result = await recorder.stop("tab-h");
    assert.ok(Date.now() - started < 3000, `stop took ${Date.now() - started}ms`);
    assert.equal(result.error, undefined);
    assert.equal(result.captures, 1);
  });

  test("an ffmpeg crash finalizes the recording and frees the tab", async () => {
    const crash = join(dir, "crash.sh");
    writeFileSync(crash, "#!/bin/sh\nexit 1\n");
    chmodSync(crash, 0o755);
    const recorder = newRecorder(fakeDaemon(["tab-f"]), { encoder: { ffmpegPath: crash, writeTimeoutMs: 500 } });
    await recorder.start({ browserId: "tab-f", outputPath: join(dir, "f.mp4"), fps: 10 }, caller());
    for (let i = 0; i < 40 && recorder.isRecording("tab-f"); i++) await sleep(100);
    assert.equal(recorder.isRecording("tab-f"), false, "the tab is no longer active");
    const result = await recorder.stop("tab-f");
    assert.equal(result.stoppedBy, "ffmpeg_failed");
    assert.ok(result.error);
    assert.equal(existsSync(join(dir, "f.mp4")), false);
    // The tab can be recorded again.
    const again = newRecorder(fakeDaemon(["tab-f"]));
    await again.start({ browserId: "tab-f", outputPath: join(dir, "f2.mp4") }, caller());
    await again.stop("tab-f");
  });

  test("repeated stop calls enforce workspace ownership", async () => {
    const recorder = newRecorder(fakeDaemon(["tab-o"]));
    await recorder.start({ browserId: "tab-o", outputPath: join(dir, "o.mp4") }, caller("agent-1"));
    await assert.rejects(
      recorder.stopFor("tab-o", { agentId: "intruder", workspaceId: "ws-other" }),
      /another workspace/,
    );
    await sleep(300);
    const result = await recorder.stopFor("tab-o", { agentId: "agent-1", workspaceId: "ws-1" });
    assert.equal(result.error, undefined);
    await assert.rejects(
      recorder.stopFor("tab-o", { agentId: "intruder", workspaceId: "ws-other" }),
      /another workspace/,
    );
    await assert.rejects(recorder.stopFor("tab-o", { agentId: "intruder", workspaceId: null }), /another workspace/);
    const sameWorkspace = await recorder.stopFor("tab-o", { agentId: "agent-9", workspaceId: "ws-1" });
    assert.equal(sameWorkspace.outputPath, result.outputPath);
  });

  test("the finished cache is capped at 50 entries", async () => {
    const recorder = newRecorder(fakeDaemon([], { listGate: new Promise(() => {}) }));
    const starts: Promise<unknown>[] = [];
    for (let i = 0; i < 60; i++) {
      starts.push(recorder.start({ browserId: `cap-${i}`, outputPath: join(dir, `cap-${i}.mp4`) }, caller()).catch(() => {}));
      await recorder.stop(`cap-${i}`);
    }
    await Promise.all(starts);
    assert.equal(recorder.ownerOf("cap-0"), null, "oldest evicted");
    assert.ok(recorder.ownerOf("cap-59"));
    await assert.rejects(recorder.stop("cap-0"), /not recording/);
  });

  test("stoppedBy is a bounded stop code and errors are capped and sanitized", async () => {
    const appended: any[] = [];
    const recorder = newRecorder(
      fakeDaemon(["tab-b"], {
        screenshotError: () =>
          new DaemonToolError(`bad Bearer ${TOKEN} https://x/y?token=${TOKEN} ${"z".repeat(5000)}`, "weird code with spaces"),
      }),
    );
    await recorder.start({ browserId: "tab-b", outputPath: join(dir, "b.mp4"), fps: 15 }, caller("agent-1", fakePaseo(async (_id, item) => void appended.push(item))));
    for (let i = 0; i < 40 && recorder.isRecording("tab-b"); i++) await sleep(100);
    const result = await recorder.stop("tab-b");
    assert.equal(result.stoppedBy, "capture_failed");
    assert.ok((STOP_CODES as readonly string[]).includes(result.stoppedBy));
    assert.ok((result.detail ?? "").length <= 200);
    assert.ok((result.error ?? "").length <= 500);
    assert.equal(JSON.stringify(result).includes(TOKEN), false);
    assert.equal(JSON.stringify(result).includes("weird code"), false);
    assert.equal(appended.length, 0, "no player without a video");
  });

  test("a player that cannot be added after the agent closed is added when it reopens", async () => {
    const store = new RecordingStore(join(dir, "pending-cache"));
    let closed = true;
    const appended: Array<{ id: string; item: any }> = [];
    const paseo = fakePaseo(async (id, item) => {
      if (closed) throw new Error(`Agent ${id} not found`);
      appended.push({ id, item });
    });
    const recorder = newRecorder(fakeDaemon(["tab-t"]), { store, timelineFlushDelaysMs: [20, 50] });
    await recorder.start({ browserId: "tab-t", outputPath: join(dir, "t.mp4") }, caller("agent-t", paseo));
    await sleep(400);
    await recorder.stopWhere((r) => r.callerAgentId === "agent-t", "agent_closed");
    const result = await recorder.stop("tab-t");
    assert.equal(result.error, undefined);
    assert.equal(result.timelinePublished, false);
    assert.equal(store.hasPendingTimeline("agent-t"), true);

    // The agent reopens: agent.open.before schedules a flush and returns at once.
    closed = false;
    recorder.scheduleTimelineFlush("agent-t");
    for (let i = 0; i < 40 && appended.length === 0; i++) await sleep(25);
    assert.equal(appended.length, 1);
    assert.equal(appended[0].id, "agent-t");
    assert.equal(appended[0].item.data.recordingId, result.recordingId);
    for (let i = 0; i < 40 && store.hasPendingTimeline("agent-t"); i++) await sleep(25);
    assert.equal(store.hasPendingTimeline("agent-t"), false);
    assert.equal(new RecordingStore(join(dir, "pending-cache")).hasPendingTimeline("agent-t"), false);
  });

  test("a failed flush is retried on the next delay", async () => {
    const store = new RecordingStore(join(dir, "retry-cache"));
    const videoPath = join(dir, "r1.mp4");
    writeFileSync(videoPath, "mp4");
    let failures = 2;
    const appended: any[] = [];
    const paseo = fakePaseo(async (_id, item) => {
      if (failures-- > 0) throw new Error("not live yet");
      appended.push(item);
    });
    const recorder = newRecorder(fakeDaemon([]), { store, timelineFlushDelaysMs: [10, 10, 10] });
    const data = {
      recordingId: "r1", browserId: "b", outputPath: videoPath, fileName: "r1.mp4", mimeType: "video/mp4" as const,
      durationSeconds: 1, frames: 1, captures: 1, fps: 1, width: 2, height: 2, sizeBytes: 3,
      stoppedBy: "agent_closed", createdAt: new Date(0).toISOString(),
    };
    await store.add(data, null, undefined, {
      agentId: "agent-r",
      item: { type: "plugin", id: "browser-recording-r1", kind: "browser-recording", version: 1, data },
    });
    recorder.scheduleTimelineFlush("agent-r", paseo as never);
    for (let i = 0; i < 40 && appended.length === 0; i++) await sleep(25);
    assert.equal(appended.length, 1);
  });

  test("a failed index write adds no chat player and keeps the saved video", async () => {
    const cache = join(dir, "broken-index");
    mkdirSync(join(cache, "recordings.json"), { recursive: true });
    writeFileSync(join(cache, "recordings.json", "block"), "x");
    const store = new RecordingStore(cache);
    const appended: any[] = [];
    const paseo = fakePaseo(async (_id, item) => void appended.push(item));
    const recorder = newRecorder(fakeDaemon(["tab-i"]), { store });
    const outputPath = join(dir, "indexless.mp4");
    await recorder.start({ browserId: "tab-i", outputPath }, caller("agent-i", paseo));
    await sleep(400);
    const result = await recorder.stop("tab-i");
    assert.equal(result.error, undefined);
    assert.equal(result.timelinePublished, false);
    assert.equal(result.recordingId, null);
    assert.match(result.detail ?? "", /could not be indexed/);
    assert.equal(appended.length, 0, "timeline.append was skipped");
    assert.ok(statSync(outputPath).size > 0, "the video file is kept");
    assert.equal(result.sizeBytes, statSync(outputPath).size);
    assert.equal(store.hasPendingTimeline("agent-i"), false);
  });

  test("a published player is committed with its entry and then cleared from pending", async () => {
    const cache = join(dir, "commit-cache");
    const store = new RecordingStore(cache);
    let pendingDuringAppend = false;
    let indexedDuringAppend = false;
    const paseo = fakePaseo(async (_id, item) => {
      const fresh = new RecordingStore(cache);
      pendingDuringAppend = fresh.hasPendingTimeline("agent-c");
      indexedDuringAppend = fresh.get(item.data.recordingId) !== null;
    });
    const recorder = newRecorder(fakeDaemon(["tab-k"]), { store });
    await recorder.start({ browserId: "tab-k", outputPath: join(dir, "k.mp4") }, caller("agent-c", paseo));
    await sleep(400);
    const result = await recorder.stop("tab-k");
    assert.equal(result.timelinePublished, true);
    assert.ok(indexedDuringAppend, "the entry is in the index before the card is appended");
    assert.ok(pendingDuringAppend, "the pending item was committed with it");
    assert.equal(new RecordingStore(cache).hasPendingTimeline("agent-c"), false);
  });

  test("a pending player written by another store instance is flushed", async () => {
    const cache = join(dir, "shared-cache");
    const videoPath = join(dir, "o1.mp4");
    writeFileSync(videoPath, "mp4");
    const store = new RecordingStore(cache);
    const appended: any[] = [];
    const paseo = fakePaseo(async (_id, item) => void appended.push(item));
    const recorder = newRecorder(fakeDaemon([]), { store, timelineFlushDelaysMs: [10] });
    assert.equal(store.hasPendingTimeline("agent-o"), false);
    const other = new RecordingStore(cache);
    const data = {
      recordingId: "o1", browserId: "b", outputPath: videoPath, fileName: "o1.mp4", mimeType: "video/mp4" as const,
      durationSeconds: 1, frames: 1, captures: 1, fps: 1, width: 2, height: 2, sizeBytes: 3,
      stoppedBy: "agent_closed", createdAt: new Date(0).toISOString(),
    };
    await other.add(data, null, undefined, {
      agentId: "agent-o",
      item: { type: "plugin", id: "browser-recording-o1", kind: "browser-recording", version: 1, data },
    });
    recorder.scheduleTimelineFlush("agent-o", paseo as never);
    for (let i = 0; i < 40 && appended.length === 0; i++) await sleep(25);
    assert.equal(appended.length, 1);
    assert.equal(appended[0].id, "browser-recording-o1");
    for (let i = 0; i < 40 && other.hasPendingTimeline("agent-o"); i++) await sleep(25);
    assert.equal(other.hasPendingTimeline("agent-o"), false);
  });

  test("a player committed after the agent reopened is flushed without another open", async () => {
    const store = new RecordingStore(join(dir, "late-cache"));
    let failures = 1;
    const appended: any[] = [];
    const paseo = fakePaseo(async (_id, item) => {
      if (failures-- > 0) throw new Error("Agent not live yet");
      appended.push(item);
    });
    const recorder = newRecorder(fakeDaemon(["tab-l"]), { store, timelineFlushDelaysMs: [20, 50] });
    await recorder.start({ browserId: "tab-l", outputPath: join(dir, "l.mp4") }, caller("agent-l", paseo));
    await sleep(400);
    // agent.open.before fired already: nothing was pending then.
    recorder.scheduleTimelineFlush("agent-l");
    const result = await recorder.stop("tab-l");
    assert.equal(result.timelinePublished, false);
    for (let i = 0; i < 40 && appended.length === 0; i++) await sleep(25);
    assert.equal(appended.length, 1);
    assert.equal(appended[0].data.recordingId, result.recordingId);
    // Repeat stop after the retry succeeded reflects the published state.
    const repeated = await recorder.stop("tab-l");
    assert.equal(repeated.timelinePublished, true);
    assert.equal(store.hasPendingTimelineItem(`browser-recording-${result.recordingId}`), false);
  });

  test("shutdown cancels a stalled ffmpeg and reaps it within the worker deadline", async () => {
    const pidFile = join(dir, "stalled.pid");
    const stalled = join(dir, "stalled-ffmpeg.sh");
    // Never reads stdin, ignores SIGTERM: only SIGKILL ends it.
    writeFileSync(stalled, `#!/bin/sh\necho $$ > '${pidFile}'\ntrap '' TERM\nexec sleep 60\n`);
    chmodSync(stalled, 0o755);
    const recorder = newRecorder(fakeDaemon(["tab-z"]), { encoder: { ffmpegPath: stalled } });
    await recorder.start({ browserId: "tab-z", outputPath: join(dir, "z.mp4"), fps: 15 }, caller());
    for (let i = 0; i < 40 && !existsSync(pidFile); i++) await sleep(50);
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    assert.ok(pid > 0, "ffmpeg started");
    await sleep(500); // The pipe fills and a write waits for drain (default 5s write timeout).
    const started = Date.now();
    await recorder.shutdown();
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1600, `shutdown took ${elapsed}ms`);
    assert.throws(() => process.kill(pid, 0), (error: NodeJS.ErrnoException) => error.code === "ESRCH", "ffmpeg was reaped");
    const result = await recorder.stop("tab-z");
    assert.equal(result.stoppedBy, "plugin_stopped");
    assert.ok(result.error, "no video from a killed ffmpeg");
    assert.equal(existsSync(join(dir, "z.mp4")), false);
  });
});
