// Holds a model turn long enough for a mid-turn /btw, and answers side questions at once.
import { appendFileSync } from "node:fs";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

function log(line) {
  const file = process.env.HOLD_TURN_LOG;
  if (file) appendFileSync(file, `${line}\n`);
}

function message(model, text, stopReason) {
  return {
    role: "assistant",
    content: text ? [{ type: "text", text }] : [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason,
    timestamp: Date.now(),
  };
}

export default function (pi) {
  pi.registerProvider("hold", {
    api: "hold-turn",
    baseUrl: "http://127.0.0.1:1",
    apiKey: "offline-fixture-not-a-secret",
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      const side = JSON.stringify(context).includes("side_question")
        || String(context.systemPrompt ?? "").includes("side question");
      if (side) {
        queueMicrotask(() => stream.push({ type: "done", reason: "stop", message: message(model, "held-turn side answer", "stop") }));
        return stream;
      }
      log("HOLD_STARTED");
      const timer = setTimeout(() => {
        stream.push({ type: "done", reason: "stop", message: message(model, "held turn finished", "stop") });
        log("HOLD_FINISHED");
      }, Number(process.env.HOLD_TURN_MS ?? 8000));
      options?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        stream.push({ type: "error", reason: "aborted", error: message(model, "", "aborted") });
        log("HOLD_ABORTED");
      }, { once: true });
      return stream;
    },
    models: [{
      id: "slow",
      name: "slow",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 32768,
      maxTokens: 1024,
    }],
  });
}
