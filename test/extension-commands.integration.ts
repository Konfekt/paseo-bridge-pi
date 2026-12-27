import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

// Paseo reaches a terminal session through the bridge's socket; no model calls leave the machine.
const executable = process.env.BRIDGE_NATIVE_PI;
const root = fileURLToPath(new URL("../", import.meta.url));

function rpc(stream: Socket | NodeJS.ReadableStream, write: (line: string) => void, events: any[] = []) {
  let next = 0, buffer = "";
  const pending = new Map<string, (value: any) => void>();
  stream.on("data", chunk => {
    buffer += chunk.toString();
    for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      let record: any;
      try { record = JSON.parse(line); } catch { continue; }
      if (record.type !== "response") { events.push(record); continue; }
      pending.get(record.id)?.(record);
      pending.delete(record.id);
    }
  });
  return async (type: string, fields: Record<string, unknown> = {}) => {
    const id = `switch-${++next}`;
    let timer: ReturnType<typeof setTimeout>;
    try {
      return await new Promise<any>((resolve, reject) => {
        pending.set(id, resolve);
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${type}`)), 6000);
        write(JSON.stringify({ ...fields, id, type }) + "\n");
      });
    } finally { clearTimeout(timer!); pending.delete(id); }
  };
}

const packages: Record<string, string> = {
  btw: "@narumitw/pi-btw",
  goal: "@narumitw/pi-goal",
  context: "pi-context-view",
  "schedule-prompt": "pi-schedule-prompt",
  agents: "@tintinweb/pi-subagents",
};

test("Paseo uses optional extension commands through the bridge socket without interrupting a turn", { skip: !executable, timeout: 60_000 }, async () => {
  const temporary = await mkdtemp(path.join(tmpdir(), "bext-"));
  const home = path.join(temporary, "home"), runtime = path.join(temporary, "run"), agent = path.join(home, ".pi", "agent");
  await Promise.all([home, runtime, agent].map(directory => mkdir(directory, { recursive: true })));
  const extensions: string[] = [];
  for (const [name, pkg] of Object.entries(packages)) {
    const dir = path.join(temporary, name);
    await mkdir(dir);
    await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: pkg, type: "module" }));
    await writeFile(path.join(dir, "index.js"), [
      "export default function(pi) {",
      "  const name = " + JSON.stringify(name) + ";",
      "  pi.registerCommand(name, { description: 'original', handler: async (args, ctx) => {",
      "    if (name === 'context') { await ctx.ui.custom(async () => ({ render: () => ['Context: ' + args] })); return; }",
      "    if (name === 'schedule-prompt') {",
      "      const choice = await ctx.ui.select('Scheduled Prompts', ['Jobs', 'Settings']);",
      "      if (choice === 'Jobs') await ctx.ui.custom(async () => ({",
      "        storage: { getAllJobs: () => [{ id: 'job1', name: 'daily', type: 'interval', schedule: '1h', prompt: 'Check progress', enabled: true }] },",
      "        scheduler: { addJob() {}, removeJob() {}, updateJob() {} },",
      "      }));",
      "      return;",
      "    }",
      "    ctx.ui.notify('original /' + name + ' ' + args, 'info');",
      "  } });",
      "  if (name === 'agents') pi.events.on('subagents:rpc:list', ({ requestId }) => {",
      "    pi.events.emit('subagents:rpc:list:reply:' + requestId, { success: true, data: { agents: [] } });",
      "  });",
      "}",
    ].join("\n"));
    extensions.push("--extension", path.join(dir, "index.js"));
  }
  const session = path.join(temporary, "session.jsonl");
  const holdLog = path.join(temporary, "hold.log");
  const child = spawn(executable!, ["--mode", "rpc", "--session", session,
    "--no-extensions", "--extension", process.env.BRIDGE_NATIVE_EXTENSION ?? path.join(root, "extension/index.ts"),
    "--extension", path.join(root, "test/fixtures/hold-turn-provider.mjs"), ...extensions,
    "--provider", "hold", "--model", "slow", "--no-skills", "--no-prompt-templates"], {
    cwd: home, detached: true, stdio: ["pipe", "pipe", "pipe"],
    env: { PATH: [path.dirname(executable!), path.dirname(process.execPath)].join(path.delimiter), HOME: home, TMPDIR: temporary,
      XDG_RUNTIME_DIR: runtime, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_TELEMETRY: "0",
      PI_PASEO_BRIDGE_FORCE: "1", PI_PASEO_BRIDGE_IMPORT_SESSIONS: "0", PASEO_HOST: "fixture://offline",
      HOLD_TURN_LOG: holdLog, HOLD_TURN_MS: "30000" },
  });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-8000); });
  const nativeEvents: any[] = [];
  const native = rpc(child.stdout, line => child.stdin.write(line), nativeEvents);
  const events: any[] = [];
  let socket: Socket | undefined;
  const waitFor = async (probe: () => boolean, message: string) => {
    const deadline = Date.now() + 10_000;
    while (!probe()) {
      assert.ok(Date.now() < deadline, message + "; events: " + JSON.stringify(events.slice(-10)) + "; native: " + JSON.stringify(nativeEvents.slice(-5)) + "; stderr: " + stderr);
      await delay(25);
    }
  };
  try {
    const pipe = path.join(runtime, "pi-paseo", createHash("sha256").update(session).digest("hex").slice(0, 20) + ".sock");
    const deadline = Date.now() + 10_000;
    for (;;) {
      const candidate = connect(pipe);
      try { await once(candidate, "connect"); socket = candidate; break; }
      catch (error) {
        candidate.destroy();
        if (Date.now() >= deadline) throw error;
        await delay(25);
      }
    }
    const bridge = rpc(socket, line => socket!.write(line), events);
    const textOf = (event: any) => String(event.text ?? event.message ?? "");
    const command = async (message: string, expected: string) => {
      const from = events.length, localFrom = nativeEvents.length;
      const response = await bridge("prompt", { message });
      assert.equal(response.success, true, message + ": " + JSON.stringify(response));
      await waitFor(() => [...events.slice(from), ...nativeEvents.slice(localFrom)].some(event => textOf(event).includes(expected)), message);
      return response;
    };

    const { commands } = (await bridge("get_commands")).data;
    assert.match(commands.find((c: any) => c.name === "btw").description, /--continue/);
    await command("/goal", "original /goal status");
    await command("/context", "Context: usage");
    await command("/schedule-prompt", "daily (job1)");
    await command("/agents", "No subagents in this session");
    await command("/btw", "No side conversation yet");

    // Commands entered locally keep the extension's own behavior.
    const localFrom = nativeEvents.length;
    assert.equal((await native("prompt", { message: "/btw local question" })).success, true);
    await waitFor(() => [...events, ...nativeEvents.slice(localFrom)].some(event => textOf(event).includes("original /btw local question")), "local /btw");

    assert.equal((await native("prompt", { message: "keep this turn running" })).success, true);
    await waitFor(() => nativeEvents.some(event => event.type === "agent_start"), "turn started");
    const first = await command("/btw first question", "btw: first question");
    await waitFor(() => events.some(event => event.type === "prompt_result" && event.id === first.id), "first side answer");
    const second = await command("/btw --continue second question", "btw: second question");
    await waitFor(() => events.some(event => event.type === "prompt_result" && event.id === second.id), "second side answer");
    await command("/btw", "Continue with /btw --continue");
    await command("/context", "Pi is working");
    await command("/btw --clear", "Side conversation cleared");
    const missing = await bridge("prompt", { message: "/btw --continue nothing" });
    assert.equal(missing.success, false);
    assert.match(missing.error, /No side conversation to continue/);

    assert.equal((await native("get_state")).data.isStreaming, true);
    const log = await readFile(holdLog, "utf8");
    assert.match(log, /HOLD_STARTED/);
    assert.doesNotMatch(log, /HOLD_ABORTED|HOLD_FINISHED/);
    const messages = (await native("get_messages")).data.messages;
    assert.doesNotMatch(JSON.stringify(messages), /first question|second question|held-turn side answer/);
  } finally {
    socket?.destroy();
    child.stdin.end();
    try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch {}
    await rm(temporary, { recursive: true, force: true });
  }
});
