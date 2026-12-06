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

// Supply an explicit raw Pi executable, never a permission-gate wrapper.
// Model streams are forbidden; the ordinary fixture prompt is consumed by input.
const executable = process.env.BRIDGE_NATIVE_PI;
const root = fileURLToPath(new URL("../", import.meta.url));
const fixtureProvider = `import { appendFileSync, writeFileSync, existsSync } from "node:fs";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
export default function(pi) {
  let syntheticCompactionAttempt = 0;
  pi.on("session_start", event => {
    appendFileSync(process.env.OFFLINE_LIFECYCLE_FILE, event.reason + "\\n");
  });
  pi.on("agent_start", () => appendFileSync(process.env.OFFLINE_LIFECYCLE_FILE, "AGENT_STARTED\\n"));
  pi.on("session_before_compact", event => {
    appendFileSync(process.env.OFFLINE_LIFECYCLE_FILE, "SYNTHETIC_COMPACTION:" + event.reason + "\\n");
    syntheticCompactionAttempt += 1;
    if (syntheticCompactionAttempt === 2) return { cancel: true };
    return { compaction: { summary: "offline synthetic summary", firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore, details: { offline: true } } };
  });
  pi.on("input", event => {
    if (event.text !== "ordinary offline bridge provenance fixture" && event.text !== "offline remote image fixture") return;
    const imageProbe = event.text === "offline remote image fixture";
    writeFileSync(process.env.OFFLINE_INPUT_RECEIPT + (imageProbe ? ".images" : ""), JSON.stringify({
      source: event.source,
      streamingBehavior: event.streamingBehavior ?? null,
      streamingBehaviorIsUndefined: event.streamingBehavior === undefined,
      ...(imageProbe ? { images: event.images } : {}),
    }));
    return { action: "handled" };
  });
  pi.registerProvider("bridge-offline", {
    api: "bridge-offline-never-stream", baseUrl: "http://127.0.0.1:1",
    apiKey: "offline-fixture-not-a-secret",
    streamSimple() {
      appendFileSync(process.env.OFFLINE_LIFECYCLE_FILE, "PROVIDER_CALLED\\n");
      throw new Error("OFFLINE TEST MUST NOT CALL PROVIDERS");
    },
    models: ["first", "second"].map(id => ({ id, name: id, reasoning: true,
      input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 32768, maxTokens: 1024 }))
  });
  // Answers Paseo's /btw side questions; records the request it received.
  pi.registerProvider("bridge-btw", {
    api: "bridge-btw-answer", baseUrl: "http://127.0.0.1:1",
    apiKey: "offline-fixture-not-a-secret",
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      const question = JSON.stringify(context.messages);
      writeFileSync(process.env.OFFLINE_LIFECYCLE_FILE + ".btw", JSON.stringify({ systemPrompt: context.systemPrompt, messages: context.messages, reasoning: options?.reasoning ?? null }));
      const message = (text, stopReason) => ({ role: "assistant", content: text ? [{ type: "text", text }] : [], api: model.api, provider: model.provider, model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason, timestamp: Date.now() });
      if (question.includes("slow side question")) {
        options?.signal?.addEventListener("abort", () => stream.push({ type: "error", reason: "aborted", error: message("", "aborted") }), { once: true });
      } else {
        queueMicrotask(() => stream.push({ type: "done", reason: "stop", message: message("offline side answer", "stop") }));
      }
      return stream;
    },
    models: [{ id: "answer", name: "answer", reasoning: true, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32768, maxTokens: 1024 }],
  });
  pi.registerCommand("offline-fixture-seed-assistant", { description: "seed a saved exchange", handler: async (_args, ctx) => {
    const sm = ctx.sessionManager;
    sm.appendMessage({ role: "user", content: "side context question", timestamp: Date.now() });
    sm.appendMessage({ role: "assistant", content: [{ type: "text", text: "side context answer" }], api: "bridge-offline-never-stream", provider: "bridge-offline", model: "first",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop", timestamp: Date.now() });
    writeFileSync(process.env.OFFLINE_LIFECYCLE_FILE + ".assistant", "seeded");
  }});
  pi.registerCommand("offline-fixture-seed-compaction", { description: "seed compactable local history", handler: async (_args, ctx) => {
    const huge = "local compaction fixture ".repeat(60000);
    ctx.sessionManager.appendMessage({ role: "user", content: huge, timestamp: Date.now() });
    ctx.sessionManager.appendMessage({ role: "user", content: huge, timestamp: Date.now() });
  }});
  pi.registerCommand("offline-fixture-command", { description: "stock command submission", handler: async (args) => {
    const receipt = process.env.OFFLINE_INPUT_RECEIPT + ".command";
    writeFileSync(receipt + "-start", JSON.stringify({ args }));
    const release = process.env.OFFLINE_INPUT_RECEIPT + ".command-release";
    const deadline = Date.now() + 4000;
    while (!existsSync(release)) {
      if (Date.now() >= deadline) throw new Error("Command fixture release timed out");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    writeFileSync(receipt, JSON.stringify({ args, result: "handled:" + args }));
  }});
  pi.registerCommand("offline-fixture-seed-history", { description: "seed local history", handler: async (_args, ctx) => {
    const sm = ctx.sessionManager;
    const first = sm.appendMessage({ role: "user", content: "original user text", timestamp: Date.now() });
    sm.appendContextEdit(first, { content: "projected replacement text" });
    sm.appendCustomMessageEntry("offline-notice", "visible notice", true);
    const omitted = sm.appendMessage({ role: "user", content: "deleted user text", timestamp: Date.now() });
    sm.appendContextEdit(omitted, null);
    writeFileSync(process.env.OFFLINE_LIFECYCLE_FILE + ".history", JSON.stringify({ first, omitted }));
  }});

}`;

function rpc(stream: Socket | NodeJS.ReadableStream, write: (line: string) => void) {
  let next = 0, buffer = "";
  const pending = new Map<string, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  stream.on("data", chunk => {
    buffer += chunk.toString();
    for (;;) {
      const end = buffer.indexOf("\n");
      if (end < 0) break;
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      let record: any;
      try { record = JSON.parse(line); } catch { continue; }
      if (record.type !== "response") continue;
      const waiter = pending.get(record.id);
      if (waiter) { pending.delete(record.id); waiter.resolve(record); }
    }
  });
  return async (type: string, fields: Record<string, unknown> = {}) => {
    const id = `native-${++next}`;
    let timer: ReturnType<typeof setTimeout>;
    try {
      return await new Promise<any>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${type}`)), 4000);
        write(JSON.stringify({ ...fields, id, type }) + "\n");
      });
    } finally { clearTimeout(timer!); pending.delete(id); }
  };
}

test("actual Pi executable and production bridge RPC", { skip: !executable, timeout: 45000 }, async t => {
  // Keep the socket path within the Unix sockaddr_un length limit.
  const temporary = await mkdtemp(path.join(tmpdir(), "brpc-"));
  const home = path.join(temporary, "home"), cwd = path.join(temporary, "cwd");
  const runtime = path.join(temporary, "run"), agent = path.join(home, ".pi", "agent");
  await Promise.all([home, cwd, runtime, agent].map(p => mkdir(p, { recursive: true })));
  const provider = path.join(temporary, "provider.ts");
  await writeFile(provider, fixtureProvider);
  await writeFile(path.join(agent, "settings.json"), JSON.stringify({
    defaultProvider: "bridge-offline", defaultModel: "first", defaultThinkingLevel: "low",
    packages: [], autoCompact: false,
  }));
  const session = path.join(temporary, "session.jsonl");
  const socketPath = path.join(runtime, "pi-paseo", createHash("sha256").update(session).digest("hex").slice(0, 20) + ".sock");
  const bridgeEntry = process.env.BRIDGE_NATIVE_EXTENSION ?? path.join(root, "extension/index.ts");
  t.diagnostic(`Pi executable: ${executable}; bridge entry: ${bridgeEntry}`);
  const child = spawn(executable!, ["--mode", "rpc", "--session", session,
    "--no-extensions", "--extension", bridgeEntry,
    "--extension", provider, "--provider", "bridge-offline", "--model", "first", "--thinking", "low",
    "--no-skills", "--no-prompt-templates"], {
    cwd, detached: true, stdio: ["pipe", "pipe", "pipe"],
    // Allowlist only. In particular no API keys, tmux, service, auth, agent
    // sockets, user Pi configuration, or inherited wrapper environment.
    env: { PATH: [path.dirname(executable!), path.dirname(process.execPath)].join(path.delimiter), HOME: home, TMPDIR: temporary,
      XDG_RUNTIME_DIR: runtime, XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_CACHE_HOME: path.join(home, ".cache"), XDG_DATA_HOME: path.join(home, ".local/share"),
      OFFLINE_LIFECYCLE_FILE: path.join(temporary, "lifecycle"),
      OFFLINE_INPUT_RECEIPT: path.join(temporary, "input-receipt.json"),
      PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_TELEMETRY: "0",
      PI_PASEO_BRIDGE_FORCE: "1", PI_PASEO_BRIDGE_IMPORT_SESSIONS: "0",
      PI_PASEO_BRIDGE_IMPORT_SESSIONS: "0", PASEO_HOST: "fixture://offline" },
  });
  let stderr = "", startupError: Error | undefined;
  child.stderr.on("data", data => { stderr = (stderr + data).slice(-12000); });
  child.on("error", error => { startupError = error; });
  const exited = once(child, "exit");
  const native = rpc(child.stdout, line => child.stdin.write(line));
  let socket: Socket | undefined;
  try {
    const deadline = Date.now() + 12000;
    for (;;) {
      if (startupError) throw startupError;
      assert.equal(child.exitCode, null, `Pi exited during startup: ${stderr}`);
      try {
        socket = connect(socketPath);
        await once(socket, "connect");
        break;
      } catch (error) {
        socket?.destroy();
        if (Date.now() >= deadline) throw new Error(`Bridge socket not ready: ${String(error)}\n${stderr}`);
        await delay(50);
      }
    }
    const extensionNotices: string[] = [];
    const compactionEvents: any[] = [];
    const commandOutputs: string[] = [];
    const promptResults: any[] = [];
    let dialogBuffer = "";
    socket.on("data", chunk => {
      dialogBuffer += chunk.toString();
      for (;;) {
        const end = dialogBuffer.indexOf("\n");
        if (end < 0) break;
        const line = dialogBuffer.slice(0, end); dialogBuffer = dialogBuffer.slice(end + 1);
        try {
          const event = JSON.parse(line);
          if (event.type === "extension_ui_request" && event.method === "notify" && typeof event.message === "string") extensionNotices.push(event.message);
          if (event.type === "compaction_start" || event.type === "compaction_end") compactionEvents.push(event);
          if (event.type === "command_output") commandOutputs.push(event.text);
          if (event.type === "prompt_result") promptResults.push(event);
        } catch { /* Other protocol traffic is owned by the RPC fixture. */ }
      }
    });
    const bridge = rpc(socket, line => socket!.write(line));
    const ok = async (type: string, fields = {}) => {
      const result = await bridge(type, fields);
      assert.equal(result.command, type);
      assert.equal(result.success, true, JSON.stringify(result));
      return result.data;
    };
    const seedHistory = async (message: string) => {
      // Native RPC awaits fixture setup before testing independent bridge reads.
      const response = await native("prompt", { message });
      assert.equal(response.success, true, JSON.stringify(response));
    };
    await t.test("native bridge routes state and commands", async () => {
      const state = await ok("get_state");
      assert.equal(state.model.provider, "bridge-offline");
      assert.equal(state.model.id, "first");
      assert.equal(state.sessionFile, session);
      assert.equal(state.isStreaming, false);
      const { commands } = await ok("get_commands");
      assert.ok(commands.some((c: any) => c.name === "offline-fixture-command"));
      assert.ok(commands.some((c: any) => c.name === "remote-reload"));
    });
    await t.test("bridge-owned management executes on stock and reports real failures", async () => {
      const before = extensionNotices.length;
      for (const type of ["prompt", "steer", "follow_up"]) {
        const result = await ok(type, { message: "/paseo-bridge status" });
        assert.equal(result.agentInvoked, false);
      }
      assert.ok(extensionNotices.slice(before).some(message => message.startsWith("Paseo bridge status\n")));
      const unknown = await bridge("prompt", { message: "/paseo-bridge not-a-command" });
      assert.equal(unknown.success, false);
      assert.match(unknown.error, /Usage: \/paseo-bridge/);
      const image = await bridge("prompt", { message: "/paseo-bridge status", images: [{ type: "image", data: "a", mimeType: "image/png" }] });
      assert.equal(image.success, false);
      assert.match(image.error, /do not accept image attachments/);
      const connecting = extensionNotices.length;
      await ok("prompt", { message: "/paseo-bridge connect" });
      // This session has no saved message, so Pi has not written its file yet.
      assert.ok(extensionNotices.slice(connecting).includes("Connecting session to Paseo once Pi saves its first message..."));
      await ok("prompt", { message: "/paseo-bridge auto off" });
      const autoOff = extensionNotices.length;
      await ok("prompt", { message: "/paseo-bridge status" });
      assert.ok(extensionNotices.slice(autoOff).some(message => message.includes("auto-connect: off")));
      await ok("prompt", { message: "/paseo-bridge auto on" });
      const config = path.join(home, ".paseo", "config.json");
      await mkdir(path.dirname(config), { recursive: true });
      await writeFile(config, "invalid json");
      const failure = await bridge("prompt", { message: "/paseo-bridge install" });
      assert.equal(failure.success, false, "real config failures must not become successful error notifications");
      assert.equal(await readFile(config, "utf8"), "invalid json");
      const foreignConfig = JSON.stringify({ agents: { providers: { pi: { command: ["foreign-pi"] } } } });
      await writeFile(config, foreignConfig);
      for (const operation of ["install", "uninstall"]) {
        const rejected = await bridge("prompt", { message: `/paseo-bridge ${operation}` });
        assert.equal(rejected.success, false, `${operation} must report refusal, not completed success`);
        assert.match(rejected.error, /already overrides|Leaving Paseo config untouched/);
        assert.equal(await readFile(config, "utf8"), foreignConfig);
      }
      await writeFile(config, "{}");
      await ok("prompt", { message: "/paseo-bridge install" });
      assert.ok(JSON.parse(await readFile(config, "utf8")).agents.providers.pi.command);
      await ok("prompt", { message: "/paseo-bridge uninstall" });
      assert.equal(JSON.parse(await readFile(config, "utf8")).agents?.providers?.pi, undefined);
      assert.equal((await ok("get_session_stats")).totalMessages, 0);
    });
    await t.test("native and bridge compaction semantics and explicit capabilities", async () => {
      const state = await ok("get_state");
      assert.equal(state.autoCompactionEnabled, true, "Pi's default setting");
      assert.deepEqual(state.bridgeCapabilities, { supportsRewindConversation: false, supportsAutoCompactionControl: true });
      const nativeCompact = await native("compact");
      const bridgeCompact = await bridge("compact");
      assert.equal(nativeCompact.success, false, JSON.stringify(nativeCompact));
      assert.match(nativeCompact.error, /Nothing to compact/i);
      assert.equal(bridgeCompact.success, false, JSON.stringify(bridgeCompact));
      assert.match(bridgeCompact.error, /Nothing to compact/i);
      // Paseo's /autocompact: off cancels this session's threshold compactions.
      await ok("set_auto_compaction", { enabled: false });
      assert.equal((await ok("get_state")).autoCompactionEnabled, false);
      await ok("set_auto_compaction", { enabled: true });
      assert.equal((await ok("get_state")).autoCompactionEnabled, true);
      const invalid = await bridge("set_auto_compaction", { enabled: "yes" });
      assert.equal(invalid.success, false);
    });
    await t.test("native bridge routes session stats", async () => {
      const stats = await ok("get_session_stats");
      const direct = await native("get_session_stats");
      assert.equal(direct.success, true);
      assert.deepEqual(stats, direct.data);
      assert.equal(stats.sessionFile, session);
      assert.ok(stats.sessionId);
      assert.equal(stats.totalMessages, 0);
      assert.deepEqual(stats.tokens, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
      assert.equal(stats.cost, 0);
    });
    await t.test("native bridge applies thinking and same-model echoes preserve it", async () => {
      await ok("set_thinking_level", { level: "high" });
      assert.equal((await ok("get_state")).thinkingLevel, "high");
      assert.equal((await native("get_state")).data.thinkingLevel, "high");
      for (let i = 0; i < 2; i++) {
        const model = await ok("set_model", { provider: "bridge-offline", modelId: "first" });
        assert.equal(model.id, "first");
        assert.equal((await ok("get_state")).thinkingLevel, "high");
      }
    });
    await t.test("native bridge changes model and invalid model preserves selection", async () => {
      const model = await ok("set_model", { provider: "bridge-offline", modelId: "second" });
      assert.equal(model.id, "second");
      const before = await ok("get_state");
      assert.equal(before.model.id, "second");
      assert.equal((await native("get_state")).data.model.id, "second");
      const failure = await bridge("set_model", { provider: "bridge-offline", modelId: "missing" });
      assert.equal(failure.command, "set_model");
      assert.equal(failure.success, false);
      assert.match(failure.error, /Model not found: bridge-offline\/missing/);
      const after = await ok("get_state");
      assert.deepEqual(after.model, before.model);
      assert.equal(after.thinkingLevel, before.thinkingLevel);
    });
    await t.test("idle bridge prompt reaches actual Pi input as extension provenance without streaming behavior", async () => {
      assert.equal((await ok("get_state")).isStreaming, false);
      const accepted = await ok("prompt", { message: "ordinary offline bridge provenance fixture" });
      assert.equal(Object.hasOwn(accepted, "agentInvoked"), false, "stock submission does not expose input-consumption disposition");
      const deadline = Date.now() + 4000;
      let receipt: any;
      for (;;) {
        try { receipt = JSON.parse(await readFile(path.join(temporary, "input-receipt.json"), "utf8")); break; }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          assert.ok(Date.now() < deadline, "Pi input handler must receive the bridge prompt");
          await delay(20);
        }
      }
      assert.deepEqual(receipt, {
        source: "extension", streamingBehavior: null, streamingBehaviorIsUndefined: true,
      });
      // Barrier behind asynchronous sendUserMessage: Pi's native abort waits
      // for idle. The fixture consumes input before any agent/model work.
      assert.equal((await native("abort")).success, true);
      assert.equal((await ok("get_state")).isStreaming, false);
      const lifecycle = await readFile(path.join(temporary, "lifecycle"), "utf8");
      assert.ok(!lifecycle.includes("AGENT_STARTED"));
      assert.ok(!lifecycle.includes("PROVIDER_CALLED"));
      assert.equal((await ok("get_session_stats")).totalMessages, 0);
    });
    await t.test("prompt, steering and follow-up preserve images through actual Pi input", async () => {
      const images = [{ type: "image", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==", mimeType: "image/png" }];
      const receiptPath = path.join(temporary, "input-receipt.json.images");
      for (const type of ["prompt", "steer", "follow_up"]) {
        await rm(receiptPath, { force: true });
        await ok(type, { message: "offline remote image fixture", images });
        const deadline = Date.now() + 4000;
        let receipt: any;
        for (;;) {
          try { receipt = JSON.parse(await readFile(receiptPath, "utf8")); break; }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            assert.ok(Date.now() < deadline, `${type} must reach Pi input`);
            await delay(20);
          }
        }
        assert.deepEqual(receipt.images, images, `${type} must preserve attached images`);
        assert.equal(receipt.source, "extension");
        assert.equal((await native("abort")).success, true);
      }
      const lifecycle = await readFile(path.join(temporary, "lifecycle"), "utf8");
      assert.ok(!lifecycle.includes("PROVIDER_CALLED"));
      assert.ok(!lifecycle.includes("AGENT_STARTED"));
    });
    await t.test("stock extension commands acknowledge submission and execute the actual handler", async () => {
      const release = path.join(temporary, "input-receipt.json.command-release");
      const receipt = path.join(temporary, "input-receipt.json.command");
      for (const type of ["prompt", "steer", "follow_up"]) {
        await rm(release, { force: true });
        await rm(receipt, { force: true });
        await rm(receipt + "-start", { force: true });
        const result = await ok(type, { message: `/offline-fixture-command ${type}` });
        assert.equal(Object.hasOwn(result, "agentInvoked"), false, "submission is not a handler-completion receipt");
        const deadline = Date.now() + 4000;
        for (;;) {
          try {
            assert.deepEqual(JSON.parse(await readFile(receipt + "-start", "utf8")), { args: type });
            break;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            assert.ok(Date.now() < deadline, "stock Pi must enter the registered handler");
            await delay(10);
          }
        }
        await assert.rejects(readFile(receipt), { code: "ENOENT" });
        await writeFile(release, "release");
        for (;;) {
          try {
            assert.deepEqual(JSON.parse(await readFile(receipt, "utf8")), { args: type, result: `handled:${type}` });
            break;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            assert.ok(Date.now() < deadline, "the actual handler must finish independently of its submission receipt");
            await delay(10);
          }
        }
      }
      for (const type of ["steer", "follow_up"]) {
        const rejected = await bridge(type, { message: "/remote-reload" });
        assert.equal(rejected.success, false);
        assert.match(rejected.error, /ordinary prompt/);
      }
      const lifecycle = await readFile(path.join(temporary, "lifecycle"), "utf8");
      assert.ok(!lifecycle.includes("PROVIDER_CALLED"));
      assert.ok(!lifecycle.includes("AGENT_STARTED"));
    });
    await t.test("native remote-reload keeps the isolated Pi and attached bridge alive", async () => {
      const pid = child.pid;
      const before = await ok("get_state");
      const accepted = await ok("prompt", { message: "/remote-reload" });
      assert.equal(accepted.reloadAccepted, true);
      assert.equal(accepted.agentInvoked, false);
      const deadline = Date.now() + 8000;
      while (!(await readFile(path.join(temporary, "lifecycle"), "utf8")).split("\n").includes("reload")) {
        assert.ok(Date.now() < deadline, `Reload did not reach session_start: ${stderr}`);
        await delay(50);
      }
      // Lifecycle event arrives after production bridge rebind (extension order).
      const after = await ok("get_state");
      assert.equal(child.pid, pid);
      assert.equal(child.exitCode, null);
      assert.equal(socket!.destroyed, false);
      assert.equal(after.sessionId, before.sessionId);
      assert.equal(after.sessionFile, before.sessionFile);
      assert.equal(after.model.id, before.model.id);
      assert.equal((await ok("get_session_stats")).totalMessages, 0);
      assert.ok(!(await readFile(path.join(temporary, "lifecycle"), "utf8")).includes("PROVIDER_CALLED"));
    });
    await t.test("history replay and capture follow Pi's canonical projection", async () => {
      await seedHistory("/offline-fixture-seed-history");
      const seededAt = Date.now() + 4000;
      while (Date.now() < seededAt) {
        try { await readFile(path.join(temporary, "lifecycle.history"), "utf8"); break; }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          await delay(10);
        }
      }
      const ids = JSON.parse(await readFile(path.join(temporary, "lifecycle.history"), "utf8"));
      const history = await ok("get_messages");
      assert.deepEqual(history.messages.map((message: any) => message.content), [
        "projected replacement text", "visible notice",
      ]);
      extensionNotices.length = 0;
      const capturePrompt = ok("prompt", { message: "/paseo_capture_entries" });
      const deadline = Date.now() + 4000;
      let payload: any;
      while (Date.now() < deadline) {
        const notice = extensionNotices.find(value => value.startsWith("PASEO_ENTRY_CAPTURE "));
        if (notice) { payload = JSON.parse(notice.slice("PASEO_ENTRY_CAPTURE ".length)); break; }
        await delay(10);
      }
      assert.ok(payload, "capture should emit its native marker payload");
      assert.deepEqual(payload.treeEntries.map((entry: any) => entry.id), [ids.first, ids.omitted]);
      assert.deepEqual(payload.contextEntries, [{ id: ids.first, parentId: payload.treeEntries[0].parentId, text: "projected replacement text" }]);
      await capturePrompt;
      assert.ok(!(await readFile(path.join(temporary, "lifecycle"), "utf8")).includes("PROVIDER_CALLED"));
    });
    await t.test("manual synthetic compaction reports its true result without a provider call", async () => {
      await seedHistory("/offline-fixture-seed-compaction");
      const compact = await ok("compact");
      assert.equal(compact.summary, "offline synthetic summary");
      assert.equal(compact.details.offline, true);
      const lifecycle = await readFile(path.join(temporary, "lifecycle"), "utf8");
      assert.ok(lifecycle.includes("SYNTHETIC_COMPACTION:manual"), lifecycle);
      assert.ok(!lifecycle.includes("PROVIDER_CALLED"), lifecycle);
      assert.ok(compactionEvents.some(event => event.type === "compaction_start" && event.reason === "manual"));
      assert.ok(compactionEvents.some(event => event.type === "compaction_end" && event.reason === "manual" && event.result?.summary === "offline synthetic summary"));

      await seedHistory("/offline-fixture-seed-compaction");
      const cancelled = await bridge("compact", { customInstructions: "offline-cancel" });
      assert.equal(cancelled.success, false, JSON.stringify(cancelled));
      assert.ok(compactionEvents.some(event => event.type === "compaction_end" && event.reason === "manual" && event.aborted === true));

      assert.ok(compactionEvents.some(event => event.type === "compaction_end" && event.reason === "manual" && /Nothing to compact/i.test(event.errorMessage ?? "") && event.aborted === false));
      assert.ok(!(await readFile(path.join(temporary, "lifecycle"), "utf8")).includes("PROVIDER_CALLED"));
    });
    const waitFor = async (condition: () => boolean | Promise<boolean>, message: string) => {
      const deadline = Date.now() + 4000;
      while (!(await condition())) {
        assert.ok(Date.now() < deadline, message);
        await delay(10);
      }
    };
    const runLocal = async (message: string) => {
      const before = commandOutputs.length;
      const result = await ok("prompt", { message });
      assert.equal(result.agentInvoked, false, `${message} completes without a model turn`);
      return commandOutputs.slice(before).join("\n");
    };
    await t.test("Pi built-ins run in the bridge for Paseo and never reach the model", async () => {
      const messageCount = (await ok("get_session_stats")).totalMessages;
      const { commands } = await ok("get_commands");
      for (const name of ["name", "model", "thinking", "session", "export", "btw", "new", "resume", "clone"]) {
        assert.ok(commands.some((command: any) => command.name === name && command.source === "extension" && command.description), `${name} is listed`);
      }
      assert.equal(commands.filter((command: any) => command.name === "btw").length, 1);
      assert.match(await runLocal("/name Release plan"), /Session name set: Release plan/);
      assert.equal((await native("get_state")).data.sessionName, "Release plan");
      assert.match(await runLocal("/name"), /Session name: Release plan/);
      const models = await runLocal("/model");
      assert.match(models, /Current model: bridge-offline\/second/);
      assert.match(models, /- bridge-offline\/first/);
      assert.match(await runLocal("/model first"), /Model set to bridge-offline\/first/);
      assert.equal((await native("get_state")).data.model.id, "first");
      await runLocal("/model bridge-offline/second");
      assert.equal((await native("get_state")).data.model.id, "second");
      const unknownModel = await bridge("prompt", { message: "/model nowhere/none" });
      assert.equal(unknownModel.success, false);
      assert.match(unknownModel.error, /No available model matches/);
      assert.match(await runLocal("/thinking medium"), /Thinking level set to medium/);
      assert.equal((await native("get_state")).data.thinkingLevel, "medium");
      assert.match(await runLocal("/thinking"), /Thinking level: medium/);
      const badLevel = await bridge("prompt", { message: "/thinking loud" });
      assert.equal(badLevel.success, false);
      assert.match(badLevel.error, /Unknown thinking level/);
      const info = await runLocal("/session");
      assert.match(info, /Session info/);
      assert.match(info, /Name: Release plan/);
      assert.ok(info.includes(String((await native("get_state")).data.sessionId)));
      const image = await bridge("prompt", { message: "/session", images: [{ type: "image", data: "a", mimeType: "image/png" }] });
      assert.equal(image.success, false);
      assert.match(image.error, /does not accept image attachments/);
      for (const name of ["settings", "scoped-models", "hotkeys", "changelog", "login", "logout", "trust", "quit", "copy", "import", "share", "bug", "fork", "tree", "arminsayshi"]) {
        const rejected = await bridge("prompt", { message: `/${name} now` });
        assert.equal(rejected.success, false, `/${name} is refused`);
        assert.match(rejected.error, new RegExp(`^/${name} is a Pi terminal command and is not available from Paseo`));
      }
      const reload = await bridge("prompt", { message: "/reload" });
      assert.match(reload.error, /Use \/remote-reload/);
      for (const type of ["steer", "follow_up"]) {
        const steered = await bridge(type, { message: "/settings" });
        assert.match(steered.error, /not available from Paseo/);
        const local = await bridge(type, { message: "/session" });
        assert.match(local.error, /ordinary prompt/);
      }
      const usage = await bridge("prompt", { message: "/new" });
      assert.match(usage.error, /Usage: \/new <first prompt>/);
      assert.match(await runLocal("/resume"), /No saved Pi sessions|Recent Pi sessions/);
      assert.equal((await ok("get_session_stats")).totalMessages, messageCount, "nothing entered Pi's session");
      const lifecycle = await readFile(path.join(temporary, "lifecycle"), "utf8");
      assert.ok(!lifecycle.includes("PROVIDER_CALLED"));
      assert.ok(!lifecycle.includes("AGENT_STARTED"));
    });
    await t.test("/export and /btw use the saved session without changing it", async () => {
      await seedHistory("/offline-fixture-seed-assistant");
      await waitFor(async () => { try { await readFile(session, "utf8"); return true; } catch { return false; } }, "Pi saves the seeded exchange");
      const jsonl = await runLocal("/export exported/branch.jsonl");
      assert.match(jsonl, /Session exported to: .*exported\/branch\.jsonl/);
      const lines = (await readFile(path.join(cwd, "exported/branch.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
      assert.equal(lines[0].type, "session");
      assert.ok(lines.some(line => line.message?.content?.[0]?.text === "side context answer"));
      const html = await runLocal("/export exported/session.html");
      assert.match(html, /Session exported to: .*exported\/session\.html/);
      assert.match(await readFile(path.join(cwd, "exported/session.html"), "utf8"), /<title>Session Export<\/title>/);

      const messagesBefore = (await ok("get_messages")).messages.length;
      const statsBefore = await ok("get_session_stats");
      await ok("set_model", { provider: "bridge-btw", modelId: "answer" });
      const outputs = commandOutputs.length;
      const accepted = await bridge("prompt", { message: "/btw what comes next?" });
      assert.equal(accepted.success, true, JSON.stringify(accepted));
      assert.equal(accepted.data.agentInvoked, true, "the turn stays open until the answer arrives");
      await waitFor(() => promptResults.some(result => result.id === accepted.id), "the side answer completes the prompt");
      assert.deepEqual(promptResults.find(result => result.id === accepted.id), { type: "prompt_result", id: accepted.id, agentInvoked: false });
      assert.match(commandOutputs.slice(outputs).join("\n"), /^btw: what comes next\?\n\noffline side answer$/m);
      const request = JSON.parse(await readFile(path.join(temporary, "lifecycle.btw"), "utf8"));
      // Providers get the system prompt inside Pi's normalized transcript.
      const sent = JSON.stringify(request);
      assert.match(sent, /You answer a quick side question/);
      assert.match(sent, /side context answer[\s\S]*<side_question>\\nwhat comes next\?/);
      assert.equal(request.reasoning, (await native("get_state")).data.thinkingLevel, "the side question uses the session's thinking level");
      assert.equal((await ok("get_messages")).messages.length, messagesBefore, "the side exchange never enters Pi's session");
      assert.deepEqual(await ok("get_session_stats"), statsBefore);

      // Paseo's Stop cancels the side question, not Pi's own turn.
      const slow = await bridge("prompt", { message: "/btw slow side question" });
      assert.equal(slow.success, true);
      const busy = await bridge("prompt", { message: "/btw another" });
      assert.match(busy.error, /already running/);
      const notices = extensionNotices.length;
      await ok("abort");
      await waitFor(() => promptResults.some(result => result.id === slow.id), "a cancelled side question completes the prompt");
      assert.ok(extensionNotices.slice(notices).includes("Side question cancelled."));
      const usage = await bridge("prompt", { message: "/btw" });
      assert.match(usage.error, /Usage: \/btw <question>/);
      await ok("set_model", { provider: "bridge-offline", modelId: "first" });
      assert.ok(!(await readFile(path.join(temporary, "lifecycle"), "utf8")).includes("PROVIDER_CALLED"));
    });
    await t.test("bridge-owned disconnect acknowledges acceptance, then closes only bridge transport", async () => {
      const closed = once(socket!, "close");
      const result = await ok("prompt", { message: "/paseo-bridge disconnect" });
      assert.deepEqual(result, { agentInvoked: false, disconnectAccepted: true });
      await closed;
      assert.equal(child.exitCode, null);
      assert.equal((await native("get_state")).success, true);
    });
  } finally {
    socket?.destroy();
    child.stdin.end();
    const killGroup = (signal: NodeJS.Signals) => {
      if (child.pid) try { process.kill(-child.pid, signal); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([exited, new Promise<void>(resolve => {
        timer = setTimeout(() => { killGroup("SIGKILL"); resolve(); }, 3000);
      })]);
      if (child.exitCode === null && child.signalCode === null) await exited;
    } finally {
      clearTimeout(timer);
      killGroup("SIGKILL");
      if (child.pid) assert.throws(() => process.kill(child.pid!, 0), { code: "ESRCH" }, "Pi must be reaped");
      await rm(temporary, { recursive: true, force: true });
    }
  }
});
