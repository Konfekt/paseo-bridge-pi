import assert from "node:assert/strict";
import test from "node:test";
import * as net from "node:net";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Pi's extension loader resolves the extension's .js imports to TypeScript files.
registerHooks({
  resolve(specifier, context, next) {
    try { return next(specifier, context); }
    catch (error) {
      if (specifier.startsWith(".") && specifier.endsWith(".js") && context.parentURL) {
        const url = new URL(specifier.slice(0, -3) + ".ts", context.parentURL);
        if (existsSync(fileURLToPath(url))) return next(url.href, context);
      }
      throw error;
    }
  },
});
const { default: piPaseoBridge } = await import("../extension/index.ts");
import { BridgeTransport, discardRetainedBridge, retainBridgeForReload } from "../extension/bridge-transport.ts";
import { lineReader } from "../shim/jsonl.js";

test("the extension forwards only tool and subagent completions from a stopped turn", { timeout: 15000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-stopped-turn-"));
  const saved = { HOME: process.env.HOME, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, PI_PASEO_BRIDGE: process.env.PI_PASEO_BRIDGE };
  process.env.HOME = root;
  process.env.XDG_RUNTIME_DIR = root;
  process.env.PI_PASEO_BRIDGE = "1";
  const sessionFile = join(root, "session.jsonl");
  const socketPath = join(root, "bridge.sock");
  const transport = new BridgeTransport(sessionFile, socketPath);
  const handlers = new Map<string, Function[]>();
  let client: net.Socket | undefined;
  let idle = false;
  const emit = async (type: string, event: Record<string, unknown> = {}) => {
    for (const handler of handlers.get(type) ?? []) await handler({ type, ...event }, ctx);
  };
  const sm = SessionManager.inMemory(root);
  const ctx: any = {
    mode: "tui", cwd: root, hasUI: false,
    sessionManager: new Proxy(sm, {
      get(target, key) {
        if (key === "getSessionFile") return () => sessionFile;
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
    ui: { notify() {}, setStatus() {}, setWidget() {} },
    abort() {}, isIdle: () => idle, hasPendingMessages: () => false,
  };
  try {
    transport.start();
    const deadline = Date.now() + 3000;
    for (;;) {
      try {
        client = net.connect(socketPath);
        await once(client, "connect");
        break;
      } catch (error) {
        if (Date.now() > deadline) throw error;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }
    const frames: any[] = [];
    lineReader(client!, (_line: string, msg: any) => frames.push(msg));
    const waitFor = async (predicate: (frame: any) => boolean) => {
      const end = Date.now() + 5000;
      for (;;) {
        const found = frames.find(predicate);
        if (found) return found;
        assert(Date.now() < end, "missing frame: " + JSON.stringify(frames));
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    };
    retainBridgeForReload(transport, null);
    const pi: any = {
      on(name: string, handler: Function) {
        handlers.set(name, [...(handlers.get(name) ?? []), handler]);
      },
      registerCommand() {}, registerTool() {}, registerMessageRenderer() {}, registerShortcut() {},
      getCommands: () => [], getAllTools: () => [], getActiveTools: () => [],
      getThinkingLevel: () => "off",
      events: { on() { return () => {}; }, emit() {} },
    };
    piPaseoBridge(pi);
    await emit("session_start", { reason: "reload" });

    client!.write(JSON.stringify({ id: "abort", type: "abort" }) + "\n");
    assert.equal((await waitFor(frame => frame.id === "abort")).success, true);

    const custom = (customType: string) => ({ message: { role: "custom", customType, content: customType, display: true } });
    await emit("agent_start");
    await emit("message_end", { message: { role: "assistant", content: [] } });
    await emit("tool_execution_start", { toolCallId: "t1", toolName: "bash" });
    await emit("tool_execution_end", { toolCallId: "t1", toolName: "bash", result: { content: [] }, isError: false });
    await emit("message_end", custom("goal"));
    await emit("message_start", custom("subagent-notification"));
    await emit("message_end", custom("subagent-notification"));
    await emit("message_end", custom("subagent-notify"));
    await emit("agent_end", { messages: [] });
    idle = true;
    await emit("agent_settled");

    client!.write(JSON.stringify({ id: "barrier", type: "get_state" }) + "\n");
    await waitFor(frame => frame.id === "barrier");
    const forwarded = frames.filter(frame => ["agent_start", "agent_end", "agent_settled", "tool_execution_start", "tool_execution_end", "message_start", "message_end"].includes(frame.type));
    assert.deepEqual(forwarded.map(frame => [frame.type, frame.message?.customType ?? frame.toolCallId ?? null]), [
      ["tool_execution_end", "t1"],
      ["message_end", "subagent-notification"],
      ["message_end", "subagent-notify"],
    ]);

    await emit("message_end", custom("goal"));
    await waitFor(frame => frame.type === "message_end" && frame.message?.customType === "goal");
  } finally {
    idle = true;
    try { await emit("session_shutdown", { reason: "quit" }); } catch {}
    discardRetainedBridge();
    transport.close();
    client?.destroy();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});
