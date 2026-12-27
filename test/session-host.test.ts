import assert from "node:assert/strict";
import test from "node:test";
import * as net from "node:net";
import * as fs from "node:fs";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { handoffPathForSession, pipePathForSession, readRuntimeRecords, removeRuntimeRecordFile, runtimeRegistryDirectory, writeRuntimeRecordFile } from "../shim/runtime-registry.js";
import { lineReader } from "../shim/jsonl.js";
import { mergeCommands, terminalEndpoints, withSessionArg } from "../shim/session-host.js";

const here = dirname(fileURLToPath(import.meta.url));
const shim = join(here, "..", "shim", "pi-paseo-shim.js");
const fakePi = join(here, "fixtures", "fake-pi-rpc.mjs");

/** Run `fn` with HOME and XDG_RUNTIME_DIR pointing at `root`, as the shim sees them. */
function inRoot<T>(root: string, fn: () => T): T {
  const saved = { HOME: process.env.HOME, XDG: process.env.XDG_RUNTIME_DIR };
  process.env.HOME = root;
  process.env.XDG_RUNTIME_DIR = root;
  try { return fn(); } finally {
    process.env.HOME = saved.HOME;
    if (saved.XDG === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = saved.XDG;
  }
}

async function startShim(extraArgs: string[] = [], extraEnv: Record<string, string> = {}, givenRoot?: string) {
  const root = givenRoot ?? await mkdtemp(join(tmpdir(), "pi-session-host-"));
  const sessionFile = join(root, "2026_0123456789abcdef0123.jsonl");
  const log = join(root, "fake.log");
  const env = {
    ...process.env, HOME: root, XDG_RUNTIME_DIR: root, PI_REAL_BIN: fakePi, PASEO_AGENT_ID: "agent-1",
    FAKE_SESSION_FILE: sessionFile, FAKE_LOG: log, PI_PASEO_BRIDGE_TAKEOVER_WAIT_MS: "4000", ...extraEnv,
  };
  const child = spawn(process.execPath, [shim, "--mode", "rpc", ...extraArgs], { env, stdio: ["pipe", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  const frames = () => output.split("\n").filter(Boolean).map(line => JSON.parse(line));
  const waitFor = async (predicate: (frame: any) => boolean, label: string, timeoutMs = 6000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = frames().find(predicate);
      if (found) return found;
      assert(Date.now() < deadline, `timed out waiting for ${label}; got ${output} ${stderr}`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  const send = (value: unknown) => child.stdin.write(`${JSON.stringify(value)}\n`);
  const launches = () => fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  return {
    root, sessionFile, child, send, waitFor, frames, launches,
    async close() {
      child.kill("SIGKILL");
      for (const launch of launches()) { try { process.kill(launch.pid, "SIGKILL"); } catch {} }
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("pure helpers replace --session, merge commands and skip handoff sockets", () => {
  assert.deepEqual(withSessionArg(["--mode", "rpc", "--session", "a", "--session=b", "--model", "m"], "/s.jsonl"),
    ["--mode", "rpc", "--model", "m", "--session", "/s.jsonl"]);
  assert.deepEqual(mergeCommands([{ name: "model" }], [{ name: "model" }, { name: "btw", description: "x" }]),
    [{ name: "model" }, { name: "btw", description: "x", source: "extension" }]);
  const endpoints = terminalEndpoints("/p/s.jsonl", [
    { kind: "headless", bridgeSocket: "/h.sock" }, { kind: "terminal", bridgeSocket: "/t.sock" }, { bridgeSocket: "/old.sock" },
  ]);
  assert(endpoints.includes("/t.sock") && endpoints.includes("/old.sock") && !endpoints.includes("/h.sock"));
});

test("a background Pi lists bridge commands and answers them as Paseo command output", async () => {
  const f = await startShim();
  try {
    f.send({ id: "c", type: "get_commands" });
    const commands = await f.waitFor(frame => frame.id === "c", "get_commands");
    assert.deepEqual(commands.data.commands.map((command: any) => command.name), ["skill:demo", "model", "btw"]);
    f.send({ id: "o", type: "prompt", message: "/out" });
    await f.waitFor(frame => frame.type === "command_output" && frame.text === "hello from pi", "command output");
    const handled = await f.waitFor(frame => frame.id === "o", "prompt response");
    assert.equal(handled.success, true);
    assert.equal(handled.data.agentInvoked, undefined);
    assert(!f.frames().some(frame => frame.type === "extension_ui_request" && String(frame.message).startsWith("PI_PASEO_BRIDGE_FRAME")));
  } finally { await f.close(); }
});

test("a deferred /btw keeps the Paseo prompt open until its answer, and failures fail the prompt", async () => {
  const f = await startShim();
  try {
    f.send({ id: "b", type: "prompt", message: "/btw why" });
    const ack = await f.waitFor(frame => frame.id === "b" && frame.type === "response", "btw ack");
    assert.equal(ack.data.agentInvoked, true);
    await f.waitFor(frame => frame.type === "command_output" && frame.text === "btw answer", "btw answer");
    await f.waitFor(frame => frame.type === "prompt_result" && frame.id === "b" && frame.agentInvoked === false, "btw result");
    f.send({ id: "x", type: "prompt", message: "/bad" });
    const failed = await f.waitFor(frame => frame.id === "x", "failure");
    assert.deepEqual([failed.success, failed.error], [false, "bad command"]);
  } finally { await f.close(); }
});

test("/autocompact from Paseo applies to this session only and shows in get_state", async () => {
  const f = await startShim();
  try {
    f.send({ id: "c", type: "get_commands" });
    await f.waitFor(frame => frame.id === "c", "commands");
    f.send({ id: "a", type: "set_auto_compaction", enabled: false });
    const response = await f.waitFor(frame => frame.id === "a", "set_auto_compaction");
    assert.deepEqual([response.command, response.success], ["set_auto_compaction", true]);
    f.send({ id: "s", type: "get_state" });
    assert.equal((await f.waitFor(frame => frame.id === "s", "state")).data.autoCompactionEnabled, false);
  } finally { await f.close(); }
});

test("a terminal takes a background session over once idle, and Paseo follows it there", async () => {
  const f = await startShim([], { FAKE_BUSY_MS: "800" });
  try {
    f.send({ id: "busy", type: "prompt", message: "/busy" });
    await f.waitFor(frame => frame.id === "busy", "busy ack");
    const deadline = Date.now() + 4000;
    let record: any;
    while (!record && Date.now() < deadline) {
      record = inRoot(f.root, () => readRuntimeRecords(runtimeRegistryDirectory())).find((entry: any) => entry.kind === "headless");
      if (!record) await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert(record, "background record published");
    assert.equal(record.agentId, "agent-1");
    assert.equal(record.bridgeSocket, inRoot(f.root, () => handoffPathForSession(f.sessionFile)));
    // The terminal's controller endpoint, which the shim attaches to after the handoff.
    const controllerPath = inRoot(f.root, () => pipePathForSession(f.sessionFile));
    const controller = net.createServer();
    controller.listen(controllerPath);
    await once(controller, "listening");
    const socket = net.connect(record.bridgeSocket);
    await once(socket, "connect");
    let replies = "";
    socket.on("data", chunk => { replies += chunk; });
    socket.write(`${JSON.stringify({ type: "takeover", pid: process.pid })}\n`);
    const until = async (text: string) => {
      const end = Date.now() + 5000;
      while (!replies.includes(text)) {
        assert(Date.now() < end, `expected ${text}, got ${replies}`);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    };
    await until('"waiting"');
    const connected = once(controller, "connection");
    await until('"released"');
    assert.match(replies, /"agentId":"agent-1"/);
    const [terminal] = await connected as [net.Socket];
    let forwarded = "";
    terminal.on("data", chunk => { forwarded += chunk; });
    f.send({ id: "after", type: "get_state" });
    const end = Date.now() + 3000;
    while (!forwarded.includes('"after"')) {
      assert(Date.now() < end, "Paseo input reaches the terminal");
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    terminal.write(`${JSON.stringify({ id: "after", type: "response", command: "get_state", success: true, data: { fromTerminal: true } })}\n`);
    assert.equal((await f.waitFor(frame => frame.id === "after", "terminal reply")).data.fromTerminal, true);
    assert.equal(inRoot(f.root, () => readRuntimeRecords(runtimeRegistryDirectory())).some((entry: any) => entry.kind === "headless"), false);
    terminal.destroy();
    controller.close();
    socket.destroy();
  } finally { await f.close(); }
});

test("when the terminal Pi closes, the chat continues in a background Pi on the same session", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-session-host-term-"));
  const sessionFile = join(root, "2026_0123456789abcdef0123.jsonl");
  const controllerPath = inRoot(root, () => pipePathForSession(sessionFile));
  fs.mkdirSync(dirname(controllerPath), { recursive: true });
  const controller = net.createServer();
  controller.listen(controllerPath);
  await once(controller, "listening");
  const f = await startShim(["--session", sessionFile, "--model", "m"], {}, root);
  try {
    const [terminal] = await once(controller, "connection") as [net.Socket];
    f.send({ id: "lost", type: "get_state" });
    await new Promise(resolve => setTimeout(resolve, 100));
    terminal.write(`${JSON.stringify({ type: "agent_start" })}\n`);
    await f.waitFor(frame => frame.type === "agent_start", "turn start");
    terminal.destroy();
    const failed = await f.waitFor(frame => frame.id === "lost", "pending request failed");
    assert.equal(failed.success, false);
    await f.waitFor(frame => frame.type === "agent_end", "turn ended");
    await f.waitFor(frame => frame.method === "notify" && /continues this session in the background/.test(frame.message), "notice");
    f.send({ id: "next", type: "get_state" });
    const next = await f.waitFor(frame => frame.id === "next", "background reply");
    assert.equal(next.data.sessionFile, sessionFile);
    const [launch] = f.launches();
    assert.deepEqual(launch.args.slice(-4), ["--model", "m", "--session", sessionFile]);
  } finally {
    controller.close();
    await f.close();
  }
});

/** A controller socket for a live terminal Pi, which this test process stands in for. */
async function liveTerminal(root: string, sessionFile: string) {
  const controllerPath = inRoot(root, () => pipePathForSession(sessionFile));
  fs.mkdirSync(dirname(controllerPath), { recursive: true });
  const controller = net.createServer();
  controller.listen(controllerPath);
  await once(controller, "listening");
  inRoot(root, () => writeRuntimeRecordFile({ kind: "terminal", sessionFile, pid: process.pid, bridgeSocket: controllerPath }, runtimeRegistryDirectory()));
  return controller;
}

test("a terminal that disconnects but still owns the session gets the tombstone, not a second writer", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-session-host-owner-"));
  const sessionFile = join(root, "2026_0123456789abcdef0123.jsonl");
  const controller = await liveTerminal(root, sessionFile);
  const f = await startShim(["--session", sessionFile], {}, root);
  try {
    const [terminal] = await once(controller, "connection") as [net.Socket];
    controller.close();
    terminal.destroy();
    const exit = await f.waitFor(frame => frame.type === "process_exit", "tombstone", 9000);
    assert.match(exit.error, /still owns this session/);
    assert.equal(f.launches().length, 0);
  } finally {
    controller.close();
    await f.close();
  }
});

test("a dropped connection to a terminal Pi that still runs is attached again", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-session-host-reattach-"));
  const sessionFile = join(root, "2026_0123456789abcdef0123.jsonl");
  const controller = await liveTerminal(root, sessionFile);
  const f = await startShim(["--session", sessionFile], {}, root);
  try {
    const [first] = await once(controller, "connection") as [net.Socket];
    first.write(`${JSON.stringify({ type: "agent_start" })}\n`);
    await f.waitFor(frame => frame.type === "agent_start", "turn start");
    f.send({ id: "lost", type: "get_state" });
    await new Promise(resolve => setTimeout(resolve, 100));
    const reconnected = once(controller, "connection");
    first.destroy();
    const failed = await f.waitFor(frame => frame.id === "lost", "pending request failed");
    assert.equal(failed.success, false);
    const [second] = await reconnected as [net.Socket];
    // The turn ended while the connection was down: the shim asks, and ends it for Paseo.
    const [probe] = await once(second, "data");
    const request = JSON.parse(String(probe).split("\n")[0]);
    assert.equal(request.type, "get_state");
    second.write(`${JSON.stringify({ type: "response", id: request.id, command: "get_state", success: true, data: { isStreaming: false } })}\n`);
    await f.waitFor(frame => frame.type === "agent_end", "turn ended");
    f.send({ id: "next", type: "get_state" });
    const [data] = await once(second, "data");
    assert.equal(JSON.parse(String(data).split("\n")[0]).id, "next");
    assert.equal(f.frames().some(frame => frame.type === "process_exit"), false);
    assert.equal(f.launches().length, 0);
  } finally {
    controller.close();
    await f.close();
  }
});

test("a terminal Pi still serving the shim Paseo replaces is attached once it frees up", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-session-host-refused-"));
  const sessionFile = join(root, "2026_0123456789abcdef0123.jsonl");
  const controller = await liveTerminal(root, sessionFile);
  let refusals = 2;
  const accepted: net.Socket[] = [];
  controller.on("connection", socket => {
    if (refusals-- > 0) {
      socket.end(`${JSON.stringify({ type: "response", id: null, command: "connect", success: false, error: "pi-paseo-bridge: another controller is already attached to this session" })}\n`);
      return;
    }
    accepted.push(socket);
  });
  const f = await startShim(["--session", sessionFile], {}, root);
  try {
    const deadline = Date.now() + 6000;
    while (!accepted.length) {
      assert(Date.now() < deadline, `never attached: ${JSON.stringify(f.frames())}`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    f.send({ id: "after", type: "get_state" });
    const peer = terminalPeer(accepted[0]);
    await peer.request(msg => msg.id === "after");
    await peer.accept(null);
    assert.equal(f.frames().some(frame => frame.type === "process_exit" || frame.command === "connect"), false);
  } finally {
    controller.close();
    await f.close();
  }
});

test("closing a terminal Pi ends abandoned foreground tool calls before agent_end", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-session-host-abandoned-"));
  const sessionFile = join(root, "2026_0123456789abcdef0123.jsonl");
  const controllerPath = inRoot(root, () => pipePathForSession(sessionFile));
  fs.mkdirSync(dirname(controllerPath), { recursive: true });
  const controller = net.createServer();
  controller.listen(controllerPath);
  await once(controller, "listening");
  const f = await startShim(["--session", sessionFile], {}, root);
  try {
    const [terminal] = await once(controller, "connection") as [net.Socket];
    terminal.write(
      JSON.stringify({ type: "agent_start" }) + "\n" +
      JSON.stringify({ type: "tool_execution_start", toolCallId: "tc-done", toolName: "subagent" }) + "\n" +
      JSON.stringify({ type: "tool_execution_start", toolCallId: "tc-abandoned", toolName: "subagent" }) + "\n" +
      JSON.stringify({ type: "tool_execution_end", toolCallId: "tc-done", toolName: "subagent", result: { content: [] }, isError: false }) + "\n",
    );
    await f.waitFor(frame => frame.type === "tool_execution_end" && frame.toolCallId === "tc-done", "completed tool");
    terminal.destroy();
    const ended = await f.waitFor(frame => frame.type === "tool_execution_end" && frame.toolCallId === "tc-abandoned", "abandoned tool closed");
    assert.equal(ended.isError, true);
    assert.equal(ended.toolName, "subagent");
    await f.waitFor(frame => frame.type === "agent_end", "turn ended");
    const frames = f.frames();
    const abandonedIdx = frames.findIndex(frame => frame.type === "tool_execution_end" && frame.toolCallId === "tc-abandoned");
    const agentEndIdx = frames.findIndex(frame => frame.type === "agent_end");
    assert.ok(abandonedIdx >= 0 && abandonedIdx < agentEndIdx, "abandoned tool ends before agent_end");
    assert.equal(frames.filter(frame => frame.type === "tool_execution_end" && frame.toolCallId === "tc-done").length, 1);
  } finally {
    controller.close();
    await f.close();
  }
});

function terminalPeer(socket: net.Socket) {
  const requests: any[] = [];
  lineReader(socket, (_line: string, msg: any) => requests.push(msg));
  const send = (...frames: any[]) => socket.write(frames.map(frame => JSON.stringify(frame) + "\n").join(""));
  const request = async (predicate: (msg: any) => boolean) => {
    const deadline = Date.now() + 6000;
    for (;;) {
      const found = requests.find(predicate);
      if (found) return found;
      assert(Date.now() < deadline, "terminal did not receive request: " + JSON.stringify(requests));
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  const accept = async (leafId: string | null, isStreaming = false) => {
    const probe = await request(msg => msg.id === "pi-paseo-shim:reattach");
    send({ type: "response", id: probe.id, command: "get_state", success: true, data: { isStreaming, leafId } });
  };
  return { send, request, accept };
}

test("closing a terminal Pi stops its remaining background subagents in Paseo", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-session-host-background-"));
  const sessionFile = join(root, "2026_0123456789abcdef0123.jsonl");
  const controller = await liveTerminal(root, sessionFile);
  const f = await startShim(["--session", sessionFile], {}, root);
  try {
    const [terminal] = await once(controller, "connection") as [net.Socket];
    const peer = terminalPeer(terminal);
    const args = { subagent_type: "Explore", prompt: "Look around" };
    const ids = ["done", "collected", "running", "steered"];
    peer.send({ type: "agent_start" });
    for (const id of ids) {
      peer.send(
        { type: "tool_execution_start", toolCallId: "call-" + id, toolName: "Agent", args },
        { type: "tool_execution_end", toolCallId: "call-" + id, toolName: "Agent", isError: false,
          result: { content: [], details: { agentId: id, status: "running" } } },
      );
    }
    peer.send(
      { type: "message_end", message: { role: "custom", customType: "subagent-notification", content: "done", display: true,
        details: { id: "done", status: "completed" } } },
      { type: "tool_execution_start", toolCallId: "collect", toolName: "get_subagent_result", args: { agent_id: "collected" } },
      { type: "tool_execution_end", toolCallId: "collect", toolName: "get_subagent_result", isError: false,
        result: { content: [], details: { agentId: "collected", status: "completed" } } },
      { type: "tool_execution_start", toolCallId: "steer", toolName: "steer_subagent", args: { agent_id: "steered" } },
      { type: "tool_execution_end", toolCallId: "steer", toolName: "steer_subagent", isError: false,
        result: { content: [], details: { agentId: "steered", status: "running" } } },
      { type: "agent_end", messages: [] },
    );
    await f.waitFor(frame => frame.type === "agent_end", "turn ended");
    inRoot(root, () => removeRuntimeRecordFile(sessionFile, process.pid, runtimeRegistryDirectory()));
    controller.close();
    terminal.destroy();

    const closed = await f.waitFor(frame => frame.type === "message_end" && frame.message?.details?.status === "stopped", "background subagents stopped");
    assert.equal(closed.message.customType, "subagent-notification");
    assert.deepEqual(closed.message.details, { id: "running", status: "stopped", others: [{ id: "steered", status: "stopped" }] });

    const provider = process.env.BRIDGE_STOCK_PASEO_PI_PROVIDER;
    if (provider) {
      await import(pathToFileURL(provider).href);
      const { tintinwebPiSubagents } = await import(pathToFileURL(join(dirname(provider), "extensions/tintinweb-pi-subagents/index.js")).href);
      const adapter = tintinwebPiSubagents.createSession();
      const states = new Map<string, string>();
      for (const frame of f.frames()) {
        let mapped: any;
        if (frame.type === "tool_execution_start" || frame.type === "tool_execution_end") {
          const start = f.frames().find(other => other.type === "tool_execution_start" && other.toolCallId === frame.toolCallId);
          mapped = adapter.mapToolCall({
            callId: frame.toolCallId, toolName: frame.toolName, args: start?.args,
            status: frame.type === "tool_execution_start" ? "running" : frame.isError ? "failed" : "completed",
            result: frame.result,
          });
        } else if (frame.type === "message_end" && frame.message?.role === "custom") {
          mapped = adapter.mapCustomMessage(frame.message);
        }
        for (const subagent of mapped?.subagents ?? []) states.set(subagent.id, subagent.status);
      }
      assert.deepEqual(Object.fromEntries(states), {
        "call-done": "completed", "call-collected": "completed",
        "call-running": "canceled", "call-steered": "canceled",
      });
    }
  } finally {
    controller.close();
    await f.close();
  }
});

test("reattaching replays only missed subagent and tool completions on the active branch after acceptance", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-session-host-replay-"));
  const sessionFile = join(root, "2026_0123456789abcdef0123.jsonl");
  fs.writeFileSync(sessionFile, JSON.stringify({ type: "session", id: "0123456789abcdef0123" }) + "\n");
  let parent: string | null = null;
  const append = (id: string, entry: Record<string, unknown>, parentId: string | null = parent) => {
    fs.appendFileSync(sessionFile, JSON.stringify({ id, parentId, timestamp: new Date().toISOString(), ...entry }) + "\n");
    parent = id;
  };
  const notice = (id: string, status = "completed") => ({
    customType: "subagent-notification", content: "Background task completed", display: true, details: { id, status },
  });
  append("root", { type: "message", message: { role: "user", content: "start" } });

  const controller = await liveTerminal(root, sessionFile);
  const f = await startShim(["--session", sessionFile], {}, root);
  try {
    const [first] = await once(controller, "connection") as [net.Socket];
    const one = terminalPeer(first);
    const identical = notice("same");
    one.send(
      { type: "tool_execution_start", toolCallId: "tc-seen", toolName: "bash" },
      { type: "tool_execution_start", toolCallId: "tc-missed", toolName: "bash" },
      { type: "tool_execution_start", toolCallId: "tc-abandoned", toolName: "bash" },
      { type: "tool_execution_end", toolCallId: "tc-seen", toolName: "bash", result: { content: [] }, isError: false },
      { type: "message_end", message: { role: "custom", ...identical } },
    );
    await f.waitFor(frame => frame.type === "message_end", "live custom notice");
    append("e1", { type: "message", message: { role: "toolResult", toolCallId: "tc-seen", toolName: "bash", content: [] } });
    append("e2", { type: "custom_message", ...identical });
    append("abandoned", { type: "custom_message", ...notice("abandoned") });
    append("abandoned-tool", { type: "message", message: { role: "toolResult", toolCallId: "tc-abandoned", toolName: "bash", content: [] } });
    append("e3", { type: "custom_message", ...identical }, "e2");
    append("goal", { type: "custom_message", customType: "goal", content: "goal updated", display: true });
    append("e4", { type: "message", message: { role: "toolResult", toolCallId: "tc-missed", toolName: "bash",
      content: [{ type: "text", text: "failed" }], isError: true } });
    append("unobserved", { type: "message", message: { role: "toolResult", toolCallId: "tc-unobserved", toolName: "bash", content: [] } });
    append("e5", { type: "custom_message", customType: "subagent-notify", content: "another adapter", display: true, details: { id: "other" } });
    // The user navigated back to e5; the later persisted entry belongs to an abandoned branch.
    append("later-abandoned", { type: "custom_message", ...notice("later-abandoned") });

    let refuse = true;
    controller.on("connection", socket => {
      if (!refuse) return;
      refuse = false;
      socket.write(JSON.stringify({ type: "response", id: null, command: "connect", success: false, error: "another controller" }) + "\n");
      setTimeout(() => socket.destroy(), 150);
    });
    const refusedConnection = once(controller, "connection");
    first.destroy();
    const [refused] = await refusedConnection as [net.Socket];
    const acceptedConnection = once(controller, "connection");
    await once(refused, "close");
    const replayed = () => f.frames().filter(frame =>
      (frame.type === "message_end" && frame.message?.role === "custom") || frame.type === "tool_execution_end");
    assert.equal(replayed().length, 2, "a refused reconnect replays nothing");

    const [second] = await acceptedConnection as [net.Socket];
    const two = terminalPeer(second);
    await two.request(msg => msg.id === "pi-paseo-shim:reattach");
    assert.equal(replayed().length, 2, "replay waits for the terminal to accept");
    const newer = { type: "message_end", message: { role: "custom", ...notice("same", "running"), customType: "subagent-update" } };
    two.send(newer);
    await two.accept("e5");
    await f.waitFor(frame => frame.type === "message_end" && frame.message?.customType === "subagent-update", "newer live update");

    const frames = replayed();
    assert.deepEqual(frames.filter(frame => frame.type === "message_end").map(frame => [frame.message.customType, frame.message.details.id, frame.message.details.status]), [
      ["subagent-notification", "same", "completed"],
      ["subagent-notification", "same", "completed"],
      ["subagent-notify", "other", undefined],
      ["subagent-update", "same", "running"],
    ]);
    assert.deepEqual(frames.filter(frame => frame.type === "tool_execution_end").map(frame => frame.toolCallId), ["tc-seen", "tc-missed"]);
    const missed = frames.find(frame => frame.toolCallId === "tc-missed");
    assert.equal(missed.isError, true);
    assert.equal(missed.result, "failed");

    // Reattaching a second time must not replay any completion again.
    const reconnectedAgain = once(controller, "connection");
    second.destroy();
    const [third] = await reconnectedAgain as [net.Socket];
    const three = terminalPeer(third);
    await three.accept("e5");
    f.send({ id: "ping", type: "get_state" });
    await three.request(msg => msg.id === "ping");
    three.send({ type: "response", id: "ping", command: "get_state", success: true, data: {} });
    await f.waitFor(frame => frame.id === "ping", "third connection healthy");
    assert.equal(replayed().length, frames.length);
  } finally {
    controller.close();
    await f.close();
  }
});
