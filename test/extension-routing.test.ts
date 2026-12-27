import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const piCli = path.join(path.dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "cli.js");

const packages: Record<string, string> = {
  btw: "@narumitw/pi-btw",
  goal: "@narumitw/pi-goal",
  context: "pi-context-view",
  "schedule-prompt": "pi-schedule-prompt",
  agents: "@tintinweb/pi-subagents",
};

// Serialized into a temporary package, so the optional extensions need not be installed.
function fakeExtension(pi: any, name: string) {
  pi.registerCommand(name, {
    description: "original",
    handler: async (args: string, ctx: any) => {
      if (name === "context" && args !== "config") {
        await ctx.ui.custom(async () => ({ render: () => ["Context from extension: " + args], invalidate() {} }));
        return;
      }
      if (name === "schedule-prompt") {
        const choice = await ctx.ui.select("Scheduled Prompts", ["Jobs", "Settings"]);
        if (choice === "Settings") ctx.ui.notify("original schedule settings", "info");
        if (choice === "Jobs") {
          const jobs: any[] = [];
          class Scheduler {
            static validateSchedule(_type: string, schedule: string) { return { ok: true, schedule }; }
            addJob() {}
            removeJob() {}
            updateJob() {}
          }
          await ctx.ui.custom(async () => ({
            storage: { getAllJobs: () => jobs, removeJob: () => true, updateJob: () => true },
            scheduler: new Scheduler(),
            async runAdd() {
              const jobName = await ctx.ui.input("Job Name");
              await ctx.ui.select("Job Type", ["Once (one-shot)"]);
              const schedule = await ctx.ui.input("Schedule");
              const prompt = await ctx.ui.input("Prompt");
              if (await ctx.ui.confirm("Confirm", "Add?")) jobs.push({ id: "job1", name: jobName, type: "once", schedule, prompt, enabled: true });
            },
          }));
        }
        return;
      }
      ctx.ui.notify("original /" + name + " " + args, "info");
    },
  });
  if (name === "agents") {
    pi.events.on("subagents:rpc:list", ({ requestId }: any) => {
      pi.events.emit("subagents:rpc:list:reply:" + requestId, { success: true, data: { agents: [
        { id: "agent1", type: "Explore", status: "running", description: "Look around" },
      ] } });
    });
  }
}

function sideProvider(pi: any, createStream: any, append: any) {
  pi.registerProvider("side", {
    api: "side-answer", baseUrl: "http://127.0.0.1:1", apiKey: "offline-fixture-not-a-secret",
    streamSimple(model: any, context: any, options: any) {
      append(process.env.SIDE_REQUEST_LOG, JSON.stringify({ model: model.id, context, reasoning: options?.reasoning ?? null }) + "\n");
      const stream = createStream();
      const message = { role: "assistant", content: [{ type: "text", text: "side answer" }], api: model.api, provider: model.provider, model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop", timestamp: Date.now() };
      queueMicrotask(() => stream.push({ type: "done", reason: "stop", message }));
      return stream;
    },
    models: [{ id: "answer", name: "answer", reasoning: true, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32768, maxTokens: 1024 }],
  });
}

test("background Pi routes optional extension commands, and /btw leaves a running turn alone", { timeout: 60_000 }, async () => {
  const home = await mkdtemp(path.join(tmpdir(), "pi-extension-routing-"));
  const agentDir = path.join(home, ".pi", "agent");
  await mkdir(agentDir, { recursive: true });
  const holdLog = path.join(home, "hold.log");
  const requestLog = path.join(home, "requests.log");
  const extensionArgs: string[] = [];
  for (const [name, pkg] of Object.entries(packages)) {
    const dir = path.join(home, name);
    await mkdir(dir);
    await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: pkg, type: "module" }));
    await writeFile(path.join(dir, "index.js"), "export default function (pi) { (" + fakeExtension.toString() + ")(pi, " + JSON.stringify(name) + "); }");
    extensionArgs.push("-e", path.join(dir, "index.js"));
  }
  const recorder = path.join(home, "recorder.mjs");
  await writeFile(recorder, [
    'import { appendFileSync } from "node:fs";',
    'import { createAssistantMessageEventStream } from ' + JSON.stringify(import.meta.resolve("@earendil-works/pi-ai")) + ";",
    "export default function (pi) { (" + sideProvider.toString() + ")(pi, createAssistantMessageEventStream, appendFileSync); }",
  ].join("\n"));
  await writeFile(path.join(agentDir, "pi-btw.json"), JSON.stringify({ model: "side/answer", thinkingLevel: "low" }));

  const child = spawn(process.execPath, [
    path.join(root, "shim/pi-paseo-shim.js"), "--mode", "rpc",
    "-e", path.join(root, "test/fixtures/hold-turn-provider.mjs"),
    "-e", path.join(root, "extension/index.ts"),
    "-e", recorder,
    ...extensionArgs,
  ], {
    cwd: home,
    env: { ...process.env, HOME: home, XDG_RUNTIME_DIR: home, PI_CODING_AGENT_DIR: agentDir,
      PI_REAL_BIN: piCli, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_TELEMETRY: "0",
      HOLD_TURN_LOG: holdLog, HOLD_TURN_MS: "30000", SIDE_REQUEST_LOG: requestLog },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "";
  let errors = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { errors += chunk; });
  const frames = () => output.split("\n").filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
  let sequence = 0;
  const waitFor = async (predicate: (frame: any) => boolean, label: string, from = 0) => {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const found = frames().slice(from).find(predicate);
      if (found) return found;
      assert(Date.now() < deadline, label + ": " + output.slice(-3000) + "\n" + errors.slice(-2000));
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
  const send = (value: unknown) => child.stdin.write(JSON.stringify(value) + "\n");
  const command = async (message: string, expected: string) => {
    const from = frames().length;
    const id = "p" + (++sequence);
    send({ id, type: "prompt", message });
    const pattern = new RegExp(expected);
    return waitFor(f =>
      (f.type === "command_output" && pattern.test(f.text))
      || (f.type === "extension_ui_request" && f.method === "notify" && pattern.test(f.message))
      || (f.type === "response" && f.id === id && f.success === false && pattern.test(f.error)), message, from);
  };
  try {
    send({ id: "c", type: "get_commands" });
    const commands = (await waitFor(f => f.id === "c", "commands")).data.commands;
    assert.match(commands.find((c: any) => c.name === "agents").description, new RegExp("/agents"));
    assert.equal(commands.filter((c: any) => c.name === "btw").length, 1);
    assert.match(commands.find((c: any) => c.name === "btw").description, /--continue/);

    await command("/goal", "original /goal status");
    await command("/goal pause", "original /goal pause");
    await command("/context injections", "Context from extension: injections");
    await command("/context config", "original /context config");
    await command("/schedule-prompt", "No scheduled prompts");
    await command("/schedule-prompt add once +10m check progress", "Scheduled prompt created:[\\s\\S]*check progress");
    await command("/schedule-prompt settings", "original schedule settings");
    await command("/agents", "agent1: Explore — running");
    await command("/agents menu", "original /agents");

    await command("/model hold/slow", "Model set to hold/slow");
    send({ id: "turn", type: "prompt", message: "keep this turn running" });
    await waitFor(f => f.type === "agent_start", "turn started");

    await command("/btw --continue nothing yet", "No side conversation to continue");
    await command("/btw first question", "btw: first question");
    await command("/btw --continue second question", "btw: second question");
    await command("/btw", "btw: first question[\\s\\S]*btw: second question");
    const requests = (await readFile(requestLog, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    assert.equal(requests.length, 2);
    assert.equal(requests[0].model, "answer");
    assert.equal(requests[0].reasoning, "low");
    assert.equal(JSON.stringify(requests[0].context).includes("previous_side_conversation"), false);
    assert.equal(JSON.stringify(requests[1].context).includes("previous_side_conversation"), true);

    await command("/context", "Context usage");
    await command("/goal", "original /goal status");
    await command("/agents", "agent1: Explore — running");

    await command("/btw --clear", "Side conversation cleared");
    await command("/btw", "No side conversation yet");

    send({ id: "state", type: "get_state" });
    assert.equal((await waitFor(f => f.id === "state", "state")).data.isStreaming, true);
    const log = await readFile(holdLog, "utf8");
    assert.match(log, /HOLD_STARTED/);
    assert.doesNotMatch(log, /HOLD_ABORTED|HOLD_FINISHED/);
    assert.equal(output.includes("original /btw"), false);

    send({ id: "messages", type: "get_messages" });
    const messages = (await waitFor(f => f.id === "messages", "messages")).data.messages;
    assert.doesNotMatch(JSON.stringify(messages), /first question|second question|side answer/);
  } finally {
    child.kill("SIGKILL");
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
