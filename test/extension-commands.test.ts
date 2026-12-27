import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  btwPreferences, createExtensionCommands, describeExtensionCommands, formatSideHistory,
  headlessExtensionCommands, routeExtensionCommand, sideFollowUpContext,
} from "../extension/extension-commands.ts";

const packages: Record<string, string> = {
  btw: "@narumitw/pi-btw",
  goal: "@narumitw/pi-goal",
  context: "pi-context-view",
  "schedule-prompt": "pi-schedule-prompt",
  agents: "@tintinweb/pi-subagents",
};

function fixture(t: any, installed = Object.keys(packages)) {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-extension-commands-"));
  const commands = installed.map(name => {
    const root = path.join(dir, name);
    mkdirSync(root);
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: packages[name] }));
    writeFileSync(path.join(root, "index.ts"), "");
    return { name, source: "extension", description: "original", sourceInfo: { path: path.join(root, "index.ts") } };
  });
  const listeners = new Map<string, Set<(data: any) => void>>();
  const events = {
    on(event: string, handler: (data: any) => void) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(handler);
      return () => { listeners.get(event)!.delete(handler); };
    },
    emit(event: string, data: unknown) {
      for (const handler of [...(listeners.get(event) ?? [])]) queueMicrotask(() => handler(data));
    },
  };
  const sent: string[] = [];
  const shown: string[] = [];
  const jobs: any[] = [];
  const scheduled = new Set<string>();
  class Scheduler {
    static validateSchedule(type: string, schedule: string) {
      return schedule === "bad" ? { ok: false, error: "Invalid schedule." } : { ok: true, schedule };
    }
    addJob(job: any) { scheduled.add(job.id); }
    removeJob(id: string) { scheduled.delete(id); }
    updateJob(id: string, job: any) { if (job.enabled) scheduled.add(id); else scheduled.delete(id); }
    getNextRun() { return null; }
  }
  const scheduler = new Scheduler();
  const storage = {
    getAllJobs: () => jobs.map(job => ({ ...job })),
    addJob: (job: any) => { jobs.push(job); },
    removeJob: (id: string) => {
      const index = jobs.findIndex(job => job.id === id);
      if (index < 0) return false;
      jobs.splice(index, 1);
      return true;
    },
    updateJob: (id: string, change: any) => {
      const job = jobs.find(item => item.id === id);
      if (!job) return false;
      Object.assign(job, change);
      return true;
    },
  };
  const ui: any = {
    select: async (title: string) => { shown.push(title); return undefined; },
    input: async (title: string) => { shown.push(title); return undefined; },
    confirm: async (title: string) => { shown.push(title); return false; },
    notify: (message: string) => { shown.push(message); },
    custom: async () => { shown.push("terminal view"); return undefined; },
  };
  const originalUi = { ...ui };
  const state = {
    idle: true,
    contextError: "",
    agents: [] as any[],
    workflows: [] as any[],
    branch: [] as any[],
    calls: [] as any[],
    rpcError: "",
    noRpc: false,
  };
  const ctx: any = {
    ui,
    isIdle: () => state.idle,
    abort: () => { throw new Error("must not abort the main turn"); },
    getSystemPrompt: () => "system prompt",
    getContextUsage: () => ({ tokens: 100, contextWindow: 1000, percent: 10 }),
    sessionManager: {
      getSessionId: () => "session",
      getBranch: () => state.branch,
      buildSessionProjection: () => ({ messages: [
        { role: "user", content: "hello" },
        { role: "custom", customType: "memory", content: "remember this" },
      ] }),
    },
  };
  const pi: any = {
    getCommands: () => commands,
    getAllTools: () => [{
      name: "Agent", description: "agent", parameters: { properties: {
        subagent_type: { description: "The type of specialized agent to use. Available types: general-purpose, Explore. Custom agents are also available." },
      } },
    }],
    getActiveTools: () => ["Agent"],
    events,
    sendUserMessage(message: string) {
      sent.push(message);
      void (async () => {
        if (message.startsWith("/context")) {
          if (state.contextError) { ui.notify(state.contextError, "warning"); return; }
          await ui.custom(async (_tui: any, theme: any) => ({
            render: () => ["────", theme.fg("accent", message === "/context injections" ? "Injections" : "Usage"), "", "", "", "Enter Preview · C Copy", "────"],
            dispose() { state.calls.push({ method: "dispose" }); },
          }));
        } else if (message === "/schedule-prompt") {
          const choice = await ui.select("Scheduled Prompts", ["Jobs", "Settings"]);
          if (choice === "Settings") { await ui.select("Settings", ["Back"]); return; }
          if (choice !== "Jobs") return;
          const view: any = {
            storage, scheduler,
            async runAdd() {
              const name = await ui.input("Job Name");
              const type = await ui.select("Job Type", ["Cron (recurring)", "Once (one-shot)", "Interval (periodic)", "Idle (after inactivity)"]);
              const schedule = await ui.input("Schedule");
              const prompt = await ui.input("Prompt");
              const scope = await ui.select("Scope", ["session", "shared"]);
              if (!await ui.confirm("Confirm", "save")) return;
              const job = { id: "job" + (jobs.length + 1), name, type, schedule, prompt, enabled: true, ...(scope === "session" ? { session: "session" } : {}) };
              storage.addJob(job);
              scheduler.addJob(job);
              ui.notify("Created scheduled prompt");
            },
          };
          await ui.custom(async () => view);
        }
      })();
    },
  };
  for (const method of ["list", "get", "stop", "steer", "spawn", "workflow_list"]) {
    events.on("subagents:rpc:" + method, (request: any) => {
      if (state.noRpc) return;
      state.calls.push({ method, ...request });
      let data: any = {};
      if (method === "list") data = { agents: state.agents };
      if (method === "workflow_list") data = { workflows: state.workflows };
      if (method === "get") data = { agent: state.agents.find(agent => agent.id === request.agentId) };
      if (method === "stop") data = { settled: true };
      if (method === "spawn") data = { id: "new-agent" };
      const reply = state.rpcError && method !== "list" && method !== "workflow_list"
        ? { success: false, error: state.rpcError } : { success: true, data };
      events.emit("subagents:rpc:" + method + ":reply:" + request.requestId, reply);
    });
  }
  const adapter = createExtensionCommands(pi);
  t.after(() => { adapter.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, commands, ctx, ui, originalUi, adapter, sent, shown, jobs, scheduled, state, pi };
}

test("only commands registered by the supported extensions are adapted", t => {
  const f = fixture(t);
  assert.deepEqual(routeExtensionCommand("/goal", f.commands), { kind: "forward", message: "/goal status" });
  assert.equal(routeExtensionCommand("/goal pause", f.commands), null);
  assert.equal(routeExtensionCommand("/goal write the docs", f.commands), null);
  assert.deepEqual(routeExtensionCommand("/context", f.commands), { kind: "run", name: "context", args: "usage" });
  assert.deepEqual(routeExtensionCommand("/context INJECTIONS", f.commands), { kind: "run", name: "context", args: "injections" });
  assert.equal(routeExtensionCommand("/context config", f.commands), null);
  assert.deepEqual(routeExtensionCommand("/agents menu", f.commands), { kind: "forward", message: "/agents" });
  assert.deepEqual(routeExtensionCommand("/schedule-prompt", f.commands), { kind: "run", name: "schedule-prompt", args: "" });
  assert.deepEqual(headlessExtensionCommands(f.commands), ["btw", "goal", "context", "schedule-prompt", "agents"]);
  assert.match(describeExtensionCommands(f.commands).find(command => command.name === "agents")!.description, /\/agents/);

  assert.equal(routeExtensionCommand("/goal", []), null);
  const unrelated = f.commands.map(command => ({ ...command, sourceInfo: { path: path.join(f.dir, "other.ts") } }));
  for (const name of ["goal", "context", "schedule-prompt", "agents"]) {
    assert.equal(routeExtensionCommand("/" + name, unrelated), null);
  }
  assert.equal(routeExtensionCommand("/goal", f.commands.map(command => ({ ...command, source: "prompt" }))), null);
  assert.equal(routeExtensionCommand("/tmp/file", f.commands), null);
  assert.deepEqual(headlessExtensionCommands([]), []);
});

test("/context returns the extension's view as text and restores the terminal UI", async t => {
  const f = fixture(t);
  const fence = "```";
  assert.equal(await f.adapter.run("context", "usage", f.ctx), fence + "text\nUsage\n" + fence);
  assert.match((await f.adapter.run("context", "injections", f.ctx))!, /Injections/);
  assert.deepEqual(f.shown, []);
  for (const key of Object.keys(f.originalUi)) assert.equal(f.ui[key], f.originalUi[key]);
  assert.equal(f.state.calls.filter(call => call.method === "dispose").length, 2);

  f.state.contextError = "/context usage is unavailable while compaction is in progress.";
  assert.equal(await f.adapter.run("context", "usage", f.ctx), f.state.contextError);
  assert.equal(f.ui.custom, f.originalUi.custom);
});

test("/context during a running turn returns a summary without waiting or starting a probe", async t => {
  const f = fixture(t);
  f.state.idle = false;
  const usage = (await f.adapter.run("context", "usage", f.ctx))!;
  assert.match(usage, /100 of 1,000 tokens \(10%\)/);
  assert.match(usage, /user \(1\)/);
  const injections = (await f.adapter.run("context", "injections", f.ctx))!;
  assert.match(injections, /Active tools \(1\): Agent/);
  assert.match(injections, /memory/);
  assert.deepEqual(f.sent, []);
});

test("/schedule-prompt lists, adds, disables, enables and removes jobs in the live scheduler", async t => {
  const f = fixture(t);
  assert.match((await f.adapter.run("schedule-prompt", "", f.ctx))!, /No scheduled prompts/);
  f.jobs.push({ id: "foreign", name: "foreign", type: "interval", schedule: "5m", prompt: "other", enabled: true, session: "another" });

  const added = (await f.adapter.run("schedule-prompt", "add once +10m Check the build", f.ctx))!;
  assert.match(added, /Scheduled prompt created/);
  assert.match(added, /Check the build/);
  const id = f.jobs[1].id;
  assert.equal(f.jobs[1].session, "session");
  assert.ok(f.scheduled.has(id));

  await f.adapter.run("schedule-prompt", 'add cron "0 0 9 * * *" Morning report', f.ctx);
  assert.equal(f.jobs[2].schedule, "0 0 9 * * *");
  await f.adapter.run("schedule-prompt", "add cron 0 0 10 * * * Later report", f.ctx);
  assert.equal(f.jobs[3].prompt, "Later report");

  const list = (await f.adapter.run("schedule-prompt", "list", f.ctx))!;
  assert.match(list, /Morning report/);
  assert.doesNotMatch(list, /foreign/);

  assert.match((await f.adapter.run("schedule-prompt", "disable " + id, f.ctx))!, /Disabled/);
  assert.ok(!f.scheduled.has(id));
  assert.match((await f.adapter.run("schedule-prompt", "disable " + id, f.ctx))!, /already disabled/);
  assert.match((await f.adapter.run("schedule-prompt", "enable " + id, f.ctx))!, /Enabled/);
  assert.ok(f.scheduled.has(id));
  assert.match((await f.adapter.run("schedule-prompt", "remove " + id, f.ctx))!, /Removed/);
  assert.ok(!f.scheduled.has(id));

  await f.adapter.run("schedule-prompt", "disable " + f.jobs[1].id, f.ctx);
  assert.equal(await f.adapter.run("schedule-prompt", "cleanup", f.ctx), "Removed 1 disabled scheduled prompt.");
  assert.equal(await f.adapter.run("schedule-prompt", "cleanup", f.ctx), "No disabled scheduled prompts.");
  assert.deepEqual(f.shown, []);
  for (const key of Object.keys(f.originalUi)) assert.equal(f.ui[key], f.originalUi[key]);
});

test("/schedule-prompt refuses invalid arguments, unknown jobs and other sessions' jobs", async t => {
  const f = fixture(t);
  f.jobs.push(
    { id: "abc1", name: "one", type: "interval", schedule: "5m", prompt: "a", enabled: true, session: "session" },
    { id: "abc2", name: "two", type: "interval", schedule: "5m", prompt: "b", enabled: true },
    { id: "foreign", name: "foreign", type: "interval", schedule: "5m", prompt: "c", enabled: true, session: "another" },
    { id: "past", name: "past", type: "once", schedule: "2000-01-01T00:00:00Z", prompt: "d", enabled: false, session: "session" },
  );
  await assert.rejects(f.adapter.run("schedule-prompt", "add once +10m", f.ctx), /Usage:/);
  await assert.rejects(f.adapter.run("schedule-prompt", "unknown", f.ctx), /Usage:/);
  assert.deepEqual(f.sent, []);
  await assert.rejects(f.adapter.run("schedule-prompt", "add interval bad prompt", f.ctx), /Invalid schedule/);
  await assert.rejects(f.adapter.run("schedule-prompt", "remove abc", f.ctx), /matches several/);
  await assert.rejects(f.adapter.run("schedule-prompt", "remove missing", f.ctx), /No scheduled prompt/);
  await assert.rejects(f.adapter.run("schedule-prompt", "remove foreign", f.ctx), /No scheduled prompt/);
  await assert.rejects(f.adapter.run("schedule-prompt", "enable past", f.ctx), /past time/);
  assert.equal(f.jobs.length, 4);
  assert.equal(f.ui.select, f.originalUi.select);

  await f.adapter.run("schedule-prompt", "settings", f.ctx);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.shown, ["Settings"]);
  assert.equal(f.ui.select, f.originalUi.select);
});

test("closing the session releases a pending extension view", async t => {
  const f = fixture(t);
  f.pi.sendUserMessage = () => {};
  const pending = f.adapter.run("context", "usage", f.ctx);
  await assert.rejects(f.adapter.run("schedule-prompt", "list", f.ctx), /Another extension view/);
  f.adapter.close();
  await assert.rejects(pending, /Pi session closed/);
  assert.equal(f.ui.custom, f.originalUi.custom);
});

test("/agents lists, shows, starts, steers and stops subagents through pi-subagents", async t => {
  const f = fixture(t);
  assert.match((await f.adapter.run("agents", "", f.ctx))!, /No subagents/);
  assert.match((await f.adapter.run("agents", "types", f.ctx))!, /general-purpose, Explore/);

  f.state.agents.push(
    { id: "a1", type: "Explore", description: "Look around", status: "running" },
    { id: "b1", type: "Plan", description: "Plan it", status: "completed", result: "The plan" },
  );
  f.state.workflows.push({ id: "w1", name: "review", status: "running", doneCount: 1, agentCount: 2 });
  f.state.branch.push({ type: "custom", customType: "subagents:record", data: { id: "old", type: "Explore", status: "running", description: "Earlier" } });
  const list = (await f.adapter.run("agents", "list", f.ctx))!;
  assert.match(list, /a1: Explore — running — Look around/);
  assert.match(list, /old: Explore — stopped — Earlier/);
  assert.match(list, /w1: review — running \(1\/2\)/);
  assert.match((await f.adapter.run("agents", "show b1", f.ctx))!, /The plan/);
  assert.match((await f.adapter.run("agents", "show a1", f.ctx))!, /No result yet/);

  assert.equal(await f.adapter.run("agents", "run explore Find tests", f.ctx), "Started subagent Explore (new-agent).");
  const spawn = f.state.calls.find(call => call.method === "spawn");
  assert.equal(spawn.prompt, "Find tests");
  assert.equal(spawn.options.isBackground, true);
  assert.equal(await f.adapter.run("agents", "steer a1 Check docs too", f.ctx), "Sent message to subagent a1.");
  assert.equal(f.state.calls.find(call => call.method === "steer").message, "Check docs too");
  assert.equal(await f.adapter.run("agents", "stop a1", f.ctx), "Stopped subagent a1.");
  assert.ok(!f.state.calls.some(call => call.method === "consume"), "showing a result keeps the parent notification");
  assert.deepEqual(f.sent, []);
});

test("/agents reports invalid, ambiguous and failed requests", async t => {
  const f = fixture(t);
  f.state.agents.push({ id: "a1", type: "Explore", status: "running" }, { id: "a2", type: "Explore", status: "running" });
  await assert.rejects(f.adapter.run("agents", "unknown", f.ctx), /Usage:/);
  await assert.rejects(f.adapter.run("agents", "steer a1", f.ctx), /Usage:/);
  await assert.rejects(f.adapter.run("agents", "run missing task", f.ctx), /Unknown agent type/);
  await assert.rejects(f.adapter.run("agents", "stop a", f.ctx), /matches several/);
  await assert.rejects(f.adapter.run("agents", "show z", f.ctx), /No subagent/);
  f.state.rpcError = "Agent is owned by another agent or workflow";
  await assert.rejects(f.adapter.run("agents", "stop a1", f.ctx), /owned by another agent/);
});

test("/btw reads pi-btw's model and thinking settings with exact model matching", t => {
  const f = fixture(t);
  const main = { provider: "main", id: "model" };
  const side = { provider: "side", id: "vendor/model" };
  const ctx = { model: main, modelRegistry: { getAvailable: () => [main, side] } };
  const file = path.join(f.dir, "pi-btw.json");
  assert.deepEqual(btwPreferences(ctx, f.dir, "high"), { model: main, level: "high" });
  writeFileSync(file, JSON.stringify({ model: "side/vendor/model", thinkingLevel: "off" }));
  assert.deepEqual(btwPreferences(ctx, f.dir, "high"), { model: side, level: "off" });
  writeFileSync(file, JSON.stringify({ model: "side/vendor" }));
  const fallback = btwPreferences(ctx, f.dir, "low");
  assert.equal(fallback.model, main);
  assert.match(fallback.warning!, /unavailable/);
  writeFileSync(file, "{");
  assert.match(btwPreferences(ctx, f.dir, "low").warning!, /ignored/);

  assert.match(formatSideHistory([]), /No side conversation/);
  const history = [{ question: "Why?", answer: "Because." }];
  assert.match(formatSideHistory(history), /btw: Why\?[\s\S]*Because/);
  assert.match(sideFollowUpContext("main context", history), /main context[\s\S]*Question: Why\?[\s\S]*Answer: Because/);
});
