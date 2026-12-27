import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";

function readTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter(part => part?.type === "text" && typeof part.text === "string").map(part => part.text).join("\n\n");
}

type CommandInfo = { name: string; source?: string; description?: string; sourceInfo?: { path?: string } };
type Pi = {
  getCommands(): CommandInfo[];
  getAllTools(): any[];
  getActiveTools(): string[];
  sendUserMessage(content: string, options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean }): void;
  events: { on(event: string, handler: (data: any) => void): () => void; emit(event: string, data: unknown): void };
};

const EXTENSIONS = {
  btw: { pkg: "@narumitw/pi-btw", description: "Ask a side question: /btw <question> | --continue <question> | --clear" },
  goal: { pkg: "@narumitw/pi-goal", description: "Show or run a goal: /goal [status|pause|resume|clear|edit <goal>|[--tokens 100k] <goal>]" },
  context: { pkg: "pi-context-view", description: "Show context usage or injections: /context [usage|injections|config]" },
  "schedule-prompt": { pkg: "pi-schedule-prompt", description: "Scheduled prompts: /schedule-prompt [list|add <type> <schedule> <prompt>|enable <id>|disable <id>|remove <id>|cleanup|settings]" },
  agents: { pkg: "@tintinweb/pi-subagents", description: "Subagents: /agents [list|show <id>|run <type> <prompt>|steer <id> <message>|stop <id>|types|menu]" },
} as const;

export type ExtensionCommandName = keyof typeof EXTENSIONS;

function packageOf(file: string | undefined): string | undefined {
  if (!file || !path.isAbsolute(file)) return undefined;
  let current = file;
  try { current = fs.realpathSync(file); } catch {}
  let directory = path.dirname(current);
  for (;;) {
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(directory, "package.json"), "utf8"));
      if (typeof manifest.name === "string") return manifest.name;
    } catch {}
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
}

/** The optional extensions are recognized by the package that registered their command. */
export function loadedExtension(commands: ReadonlyArray<CommandInfo>, name: string): boolean {
  if (!Object.hasOwn(EXTENSIONS, name)) return false;
  const command = commands.find(item => item.name === name);
  return command?.source === "extension"
    && packageOf(command.sourceInfo?.path) === EXTENSIONS[name as ExtensionCommandName].pkg;
}

function split(text: string): [string, string] {
  const trimmed = text.trim();
  const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  return match ? [match[1], (match[2] ?? "").trim()] : ["", ""];
}

export type ExtensionRoute =
  | { kind: "forward"; message: string }
  | { kind: "run"; name: Exclude<ExtensionCommandName, "btw">; args: string };

/** Paseo-friendly forms of optional extensions' commands; terminal invocations never come here. */
export function routeExtensionCommand(message: string, commands: ReadonlyArray<CommandInfo>): ExtensionRoute | null {
  const trimmed = message.trim();
  if (!trimmed.startsWith("/")) return null;
  const [first, args] = split(trimmed.slice(1));
  if (first === "btw" || !loadedExtension(commands, first)) return null;
  switch (first) {
    case "goal":
      return args ? null : { kind: "forward", message: "/goal status" };
    case "context": {
      const view = args.toLowerCase();
      return !view || view === "usage" || view === "injections" ? { kind: "run", name: "context", args: view || "usage" } : null;
    }
    case "schedule-prompt":
      return { kind: "run", name: "schedule-prompt", args };
    case "agents":
      return args === "menu" ? { kind: "forward", message: "/agents" } : { kind: "run", name: "agents", args };
    default:
      return null;
  }
}

export function extensionCommandDescriptions(commands: ReadonlyArray<CommandInfo>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of Object.keys(EXTENSIONS) as ExtensionCommandName[]) {
    if (loadedExtension(commands, name)) result[name] = EXTENSIONS[name].description;
  }
  return result;
}

export function describeExtensionCommands<T extends CommandInfo>(commands: T[]): T[] {
  const descriptions = extensionCommandDescriptions(commands);
  return commands.map(command => descriptions[command.name] ? { ...command, description: descriptions[command.name] } : command);
}

/** Pi runs registered extension commands before input handlers, so the shim redirects these. */
export function headlessExtensionCommands(commands: ReadonlyArray<CommandInfo>): string[] {
  const names: string[] = [];
  if (commands.some(command => command.name === "btw" && command.source === "extension")) names.push("btw");
  for (const name of ["goal", "context", "schedule-prompt", "agents"]) {
    if (loadedExtension(commands, name)) names.push(name);
  }
  return names;
}

export type SideExchange = { question: string; answer: string };

export function btwPreferences(
  ctx: any,
  agentDir: string,
  currentLevel: string | undefined,
): { model: any; level: string | undefined; warning?: string } {
  let settings: any;
  try {
    settings = JSON.parse(fs.readFileSync(path.join(agentDir, "pi-btw.json"), "utf8"));
  } catch (error: any) {
    if (error?.code === "ENOENT") return { model: ctx.model, level: currentLevel };
    return { model: ctx.model, level: currentLevel, warning: "pi-btw settings ignored: cannot read pi-btw.json." };
  }
  const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    return { model: ctx.model, level: currentLevel, warning: "pi-btw settings ignored: invalid pi-btw.json." };
  }
  const warnings: string[] = [];
  let model = ctx.model;
  let level = currentLevel;
  if (settings.thinkingLevel !== undefined) {
    if (levels.includes(settings.thinkingLevel)) level = settings.thinkingLevel;
    else warnings.push("pi-btw thinking level ignored: invalid value.");
  }
  if (settings.model !== undefined) {
    const reference = typeof settings.model === "string" ? settings.model : "";
    const separator = reference.indexOf("/");
    const valid = separator > 0 && separator < reference.length - 1 && !/[\s\p{Cc}]/u.test(reference);
    const configured = valid
      ? ctx.modelRegistry.getAvailable().find((candidate: any) =>
        candidate.provider === reference.slice(0, separator) && candidate.id === reference.slice(separator + 1))
      : undefined;
    if (configured) model = configured;
    else warnings.push(`pi-btw model ${valid ? reference : "(invalid)"} is unavailable; using the current model.`);
  }
  return { model, level, ...(warnings.length ? { warning: warnings.join("\n") } : {}) };
}

export function formatSideHistory(history: readonly SideExchange[]): string {
  if (!history.length) return "No side conversation yet. Ask with /btw <question>.";
  return [
    ...history.map(item => `btw: ${item.question}\n\n${item.answer}`),
    "Continue with /btw --continue <question>, start over with /btw <question>, or discard with /btw --clear.",
  ].join("\n\n");
}

export function sideFollowUpContext(context: string, history: readonly SideExchange[]): string {
  if (!history.length) return context;
  const previous = history.map(item => `Question: ${item.question}\nAnswer: ${item.answer}`).join("\n\n");
  return `${context}\n\n<previous_side_conversation>\n${previous}\n</previous_side_conversation>`;
}

const SCHEDULE_USAGE = [
  "Usage:",
  "/schedule-prompt [list]",
  "/schedule-prompt add once <+10m|ISO time> <prompt>",
  "/schedule-prompt add interval|idle <duration> <prompt>",
  '/schedule-prompt add cron "0 0 9 * * *" <prompt>',
  "/schedule-prompt enable|disable|remove <id|name>",
  "/schedule-prompt cleanup",
  "/schedule-prompt settings",
].join("\n");

const AGENTS_USAGE = [
  "Usage:",
  "/agents [list]",
  "/agents show <id>",
  "/agents run <type> <prompt>",
  "/agents steer <id> <message>",
  "/agents stop <id>",
  "/agents types",
  "/agents menu",
].join("\n");

function pick(items: any[], wanted: string, kind: string, label: (item: any) => string): any {
  const exact = items.filter(item => item.id === wanted);
  if (exact.length === 1) return exact[0];
  const matches = items.filter(item =>
    (typeof item.id === "string" && item.id.startsWith(wanted)) || item.name === wanted || item.handle === wanted);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) throw new Error(`"${wanted}" matches several ${kind}s: ${matches.map(label).join(", ")}. Use the full ID.`);
  throw new Error(`No ${kind} matches "${wanted}".`);
}

export function plainView(lines: readonly string[]): string {
  const cleaned = lines
    .map(line => stripVTControlCharacters(line).trimEnd())
    .filter(line => !/^\s*─+\s*$/.test(line))
    .filter(line => !/^\s*Enter Preview\b/.test(line));
  const text = cleaned.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  const fence = text.includes("```") ? "````" : "```";
  return `${fence}text\n${text}\n${fence}`;
}

const plainTheme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  italic: (text: string) => text,
  underline: (text: string) => text,
  inverse: (text: string) => text,
  strikethrough: (text: string) => text,
  getColorMode: () => "truecolor",
};

type CaptureOptions = {
  command: string;
  select?: string;
  consume: (component: any, dialogs: Dialogs) => unknown | Promise<unknown>;
};
type Dialogs = {
  set(handlers: { select?: (title: string, options: string[]) => string | undefined;
    input?: (title: string, placeholder?: string) => string | undefined;
    confirm?: (title: string, message: string) => boolean;
    notify?: (message: string) => void }): void;
};

export function createExtensionCommands(pi: Pi) {
  let activeCapture: { close(error?: Error): void } | null = null;

  function dispatch(message: string, ctx: any): void {
    pi.sendUserMessage(message, { expandPromptTemplates: true, ...(!ctx.isIdle() ? { deliverAs: "followUp" as const } : {}) });
  }

  /**
   * Run an extension's own command and take the custom view it opens, without
   * showing that view in the terminal. Only the view this command opens is taken.
   */
  function capture(ctx: any, options: CaptureOptions): Promise<string | undefined> {
    if (activeCapture) return Promise.reject(new Error("Another extension view is being read. Try again in a moment."));
    const ui = ctx.ui;
    return new Promise((resolve, reject) => {
      const original = { select: ui.select, custom: ui.custom, input: ui.input, confirm: ui.confirm, notify: ui.notify };
      let closed = false;
      let selected = options.select === undefined;
      let consuming = false;
      let dialogs: Parameters<Dialogs["set"]>[0] = {};
      const wrapped: Record<string, any> = {};

      const close = (error?: Error, result?: string) => {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        for (const key of Object.keys(wrapped)) {
          if (ui[key] === wrapped[key]) ui[key] = original[key as keyof typeof original];
        }
        if (activeCapture === handle) activeCapture = null;
        if (error) reject(error);
        else resolve(result);
      };
      const handle = { close: (error?: Error) => close(error ?? new Error("Extension view closed.")) };
      const timer = setTimeout(() => close(new Error(`${options.command} did not return a view. Try again while Pi is idle.`)), 10_000);
      timer.unref?.();

      wrapped.select = (title: string, choices: string[], settings?: any) => {
        if (!selected && title === "Scheduled Prompts") {
          selected = true;
          const choice = options.select!;
          if (choice === "Settings") {
            // The remaining settings dialogs are ordinary selectors, already mirrored to Paseo.
            close();
          }
          return Promise.resolve(choice);
        }
        if (consuming && dialogs.select) return Promise.resolve(dialogs.select(title, choices));
        return original.select.call(ui, title, choices, settings);
      };
      wrapped.input = (title: string, placeholder?: string, settings?: any) =>
        consuming && dialogs.input ? Promise.resolve(dialogs.input(title, placeholder)) : original.input.call(ui, title, placeholder, settings);
      wrapped.confirm = (title: string, message: string, settings?: any) =>
        consuming && dialogs.confirm ? Promise.resolve(dialogs.confirm(title, message)) : original.confirm.call(ui, title, message, settings);
      wrapped.notify = (message: string, type?: any) => {
        if (consuming && dialogs.notify) {
          dialogs.notify(message);
          return;
        }
        if (!consuming && options.command.startsWith("/context") && typeof message === "string" && message.startsWith("/context")) {
          close(undefined, message);
          return;
        }
        return original.notify.call(ui, message, type);
      };
      wrapped.custom = async (factory: any, settings?: any) => {
        if (!selected || consuming) return original.custom.call(ui, factory, settings);
        consuming = true;
        let component: any;
        try {
          const tui = {
            terminal: { rows: 50, columns: 100 },
            requestRender() {},
          };
          component = await factory(tui, plainTheme, { matches: () => false, getKeys: () => [] }, () => {});
          if (closed) return undefined;
          const result = await options.consume(component, { set: handlers => { dialogs = handlers; } });
          close(undefined, typeof result === "string" ? result : undefined);
        } catch (error) {
          close(error instanceof Error ? error : new Error(String(error)));
        } finally {
          try { component?.dispose?.(); } catch {}
        }
        return undefined;
      };

      activeCapture = handle;
      Object.assign(ui, wrapped);
      try {
        dispatch(options.command, ctx);
      } catch (error) {
        close(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  function contextFallback(ctx: any, view: string): string {
    const estimate = (text: string) => Math.ceil(text.length / 4);
    const system = ctx.getSystemPrompt?.() ?? "";
    const active = new Set<string>(pi.getActiveTools());
    const tools = pi.getAllTools().filter(tool => active.has(tool.name));
    const messages: any[] = ctx.sessionManager.buildSessionProjection?.().messages ?? [];
    if (view === "injections") {
      const lines = ["Context injections", "", `- System prompt: ~${estimate(system)} tokens`,
        `- Active tools (${tools.length}): ${tools.map(tool => tool.name).join(", ") || "(none)"}`];
      const custom = messages.filter(message => message?.role === "custom" || message?.role === "compactionSummary" || message?.role === "branchSummary");
      for (const message of custom) {
        const text = typeof message.summary === "string" ? message.summary : readTextContent(message.content);
        lines.push(`- ${message.customType ?? message.role}: ~${estimate(text)} tokens`);
      }
      return lines.join("\n");
    }
    const usage = ctx.getContextUsage?.();
    const counts = new Map<string, { count: number; tokens: number }>();
    for (const message of messages) {
      const role = String(message?.role ?? "other");
      const entry = counts.get(role) ?? { count: 0, tokens: 0 };
      entry.count += 1;
      entry.tokens += estimate(typeof message?.summary === "string" ? message.summary
        : typeof message?.content === "string" ? message.content : JSON.stringify(message?.content ?? ""));
      counts.set(role, entry);
    }
    const lines = ["Context usage", ""];
    lines.push(usage?.tokens != null && usage.contextWindow
      ? `Context: ${usage.tokens.toLocaleString("en-US")} of ${usage.contextWindow.toLocaleString("en-US")} tokens${usage.percent != null ? ` (${Math.round(usage.percent)}%)` : ""}`
      : "Context usage is not available yet.");
    lines.push(`- System prompt: ~${estimate(system)} tokens`);
    lines.push(`- Active tools (${tools.length}): ~${estimate(JSON.stringify(tools.map(tool => ({ name: tool.name, description: tool.description, parameters: tool.parameters }))))} tokens`);
    for (const [role, entry] of counts) lines.push(`- ${role} (${entry.count}): ~${entry.tokens} tokens`);
    return lines.join("\n");
  }

  async function schedule(args: string, ctx: any): Promise<string | undefined> {
    const [action, rest] = split(args);
    let addition: { type: string; schedule: string; prompt: string } | undefined;
    if (action === "add") {
      const [type, remainder] = split(rest);
      if (!["once", "interval", "idle", "cron"].includes(type)) throw new Error(SCHEDULE_USAGE);
      let when = "";
      let prompt = "";
      if (type === "cron") {
        const quoted = /^(["'])(.*?)\1(?:\s+([\s\S]*))?$/.exec(remainder);
        if (quoted) {
          when = quoted[2].trim();
          prompt = (quoted[3] ?? "").trim();
        } else {
          const fields = /^((?:\S+\s+){5}\S+)(?:\s+([\s\S]*))?$/.exec(remainder);
          if (fields) {
            when = fields[1];
            prompt = (fields[2] ?? "").trim();
          }
        }
      } else {
        [when, prompt] = split(remainder);
      }
      if (!when || !prompt) throw new Error(SCHEDULE_USAGE);
      addition = { type, schedule: when, prompt };
    } else if (action === "settings") {
      if (rest) throw new Error(SCHEDULE_USAGE);
      return capture(ctx, { command: "/schedule-prompt", select: "Settings", consume: () => undefined });
    } else if (["enable", "disable", "remove"].includes(action)) {
      if (!rest) throw new Error(SCHEDULE_USAGE);
    } else if (!["", "list", "cleanup"].includes(action) || rest) {
      throw new Error(SCHEDULE_USAGE);
    }

    return capture(ctx, {
      command: "/schedule-prompt",
      select: "Jobs",
      consume: async (view, dialogs) => {
        const storage = view?.storage;
        const scheduler = view?.scheduler;
        if (!storage || typeof storage.getAllJobs !== "function" || !scheduler
          || typeof scheduler.addJob !== "function" || typeof scheduler.removeJob !== "function"
          || typeof scheduler.updateJob !== "function") {
          throw new Error("This version of pi-schedule-prompt does not expose its scheduled prompts to Paseo.");
        }
        const session = ctx.sessionManager.getSessionId();
        const mine = (): any[] => storage.getAllJobs().filter((job: any) => !job.session || job.session === session);
        const describe = (job: any) => {
          const next = job.enabled ? scheduler.getNextRun?.(job.id) : null;
          return `- ${job.name} (${job.id}): ${job.enabled ? "enabled" : "disabled"}, ${job.type} ${job.schedule}${job.session ? "" : ", shared"}${next instanceof Date ? `, next ${next.toLocaleString("en-US", { timeZoneName: "short" })}` : ""}\n  ${String(job.prompt ?? "").replace(/\s+/g, " ").slice(0, 200)}`;
        };
        if (!action || action === "list") {
          const jobs = mine();
          return jobs.length ? ["Scheduled prompts:", ...jobs.map(describe)].join("\n")
            : "No scheduled prompts. Add one with /schedule-prompt add once +10m <prompt>.";
        }
        if (action === "cleanup") {
          const disabled = mine().filter(job => !job.enabled);
          for (const job of disabled) {
            storage.removeJob(job.id);
            scheduler.removeJob(job.id);
          }
          return disabled.length ? `Removed ${disabled.length} disabled scheduled prompt${disabled.length === 1 ? "" : "s"}.` : "No disabled scheduled prompts.";
        }
        if (addition) {
          const validate = scheduler.constructor?.validateSchedule;
          if (typeof validate !== "function") throw new Error("This version of pi-schedule-prompt cannot validate scheduled prompts from Paseo.");
          const validated = validate.call(scheduler.constructor, addition.type, addition.schedule);
          if (!validated?.ok) throw new Error(validated?.error ?? "Invalid schedule.");
          if (typeof view.runAdd !== "function") throw new Error("This version of pi-schedule-prompt cannot add scheduled prompts from Paseo.");

          // Use the extension's own add flow, which also applies its default scope.
          const name = `job-${randomUUID().slice(0, 8)}`;
          const types: Record<string, string> = {
            cron: "Cron (recurring)", once: "Once (one-shot)", interval: "Interval (periodic)", idle: "Idle (after inactivity)",
          };
          let scheduleAnswered = false;
          let problem: string | undefined;
          const before = new Set(storage.getAllJobs().map((job: any) => job.id));
          dialogs.set({
            input: (title, placeholder) => {
              if (title === "Job Name") return name;
              if (title === "Schedule") {
                if (scheduleAnswered) { problem = placeholder ?? "Invalid schedule."; return undefined; }
                scheduleAnswered = true;
                return addition!.schedule;
              }
              if (title === "Prompt") return addition!.prompt;
              problem = `Unexpected scheduling dialog: ${title}`;
              return undefined;
            },
            select: (title, choices) => {
              if (title === "Job Type") return choices.find(choice => choice === types[addition!.type]);
              if (title === "Scope") return choices[0];
              problem = `Unexpected scheduling dialog: ${title}`;
              return undefined;
            },
            confirm: title => title === "Confirm",
            notify: message => { if (!problem) problem = message; },
          });
          await view.runAdd();
          const created = storage.getAllJobs().find((job: any) => !before.has(job.id) && job.name === name);
          if (!created) throw new Error(problem ?? "The scheduled prompt was not created.");
          return `Scheduled prompt created:\n${describe(created)}`;
        }

        const job = pick(mine(), rest, "scheduled prompt", item => `${item.name} (${item.id})`);
        if (action === "remove") {
          if (!storage.removeJob(job.id)) throw new Error(`Could not remove scheduled prompt ${job.name}.`);
          scheduler.removeJob(job.id);
          return `Removed scheduled prompt ${job.name} (${job.id}).`;
        }
        const enabled = action === "enable";
        if (job.enabled === enabled) return `Scheduled prompt ${job.name} is already ${enabled ? "enabled" : "disabled"}.`;
        if (enabled && job.type === "once" && new Date(job.schedule).getTime() <= Date.now()) {
          throw new Error(`Scheduled prompt ${job.name} was for a past time. Add a new one instead.`);
        }
        if (!storage.updateJob(job.id, { enabled })) throw new Error(`Could not update scheduled prompt ${job.name}.`);
        scheduler.updateJob(job.id, { ...job, enabled });
        return `${enabled ? "Enabled" : "Disabled"} scheduled prompt ${job.name} (${job.id}).`;
      },
    });
  }

  function rpc(method: string, params: Record<string, unknown> = {}, timeoutMs = 10_000): Promise<any> {
    return new Promise((resolve, reject) => {
      const channel = `subagents:rpc:${method}`;
      const requestId = randomUUID();
      let unsubscribe: (() => void) | undefined;
      const timer = setTimeout(() => {
        unsubscribe?.();
        reject(new Error(`pi-subagents did not answer ${method}.`));
      }, timeoutMs);
      timer.unref?.();
      unsubscribe = pi.events.on(`${channel}:reply:${requestId}`, reply => {
        clearTimeout(timer);
        unsubscribe?.();
        if (reply?.success) resolve(reply.data ?? {});
        else reject(new Error(String(reply?.error ?? `pi-subagents ${method} failed.`)));
      });
      try {
        pi.events.emit(channel, { requestId, ...params });
      } catch (error) {
        clearTimeout(timer);
        unsubscribe?.();
        reject(error);
      }
    });
  }

  function agentTypes(): string[] {
    const tool = pi.getAllTools().find(item => item.name === "Agent");
    const description = tool?.parameters?.properties?.subagent_type?.description;
    if (typeof description !== "string") return [];
    const match = /Available types: (.*?)\.(?:\s|$)/.exec(description);
    return match ? match[1].split(",").map(item => item.trim()).filter(Boolean) : [];
  }

  async function agents(args: string, ctx: any): Promise<string> {
    const [action, rest] = split(args);
    if (!["", "list", "show", "run", "steer", "stop", "types"].includes(action)) throw new Error(AGENTS_USAGE);
    if (action === "types") {
      if (rest) throw new Error(AGENTS_USAGE);
      const types = agentTypes();
      return types.length ? `Agent types: ${types.join(", ")}\nStart one with /agents run <type> <prompt>.` : "No agent types are listed by pi-subagents.";
    }
    if (action === "run") {
      const [type, prompt] = split(rest);
      if (!type || !prompt) throw new Error(AGENTS_USAGE);
      const types = agentTypes();
      const exact = types.find(item => item.toLowerCase() === type.toLowerCase());
      if (types.length && !exact) throw new Error(`Unknown agent type "${type}". Available: ${types.join(", ")}.`);
      const result = await rpc("spawn", {
        type: exact ?? type, prompt,
        options: { description: prompt.replace(/\s+/g, " ").slice(0, 80), isBackground: true },
      }, 25_000);
      return `Started subagent ${exact ?? type} (${result.id}).`;
    }
    if ((action === "" || action === "list") && rest) throw new Error(AGENTS_USAGE);
    if (["show", "stop"].includes(action) && !rest) throw new Error(AGENTS_USAGE);
    const [target, message] = action === "steer" ? split(rest) : [rest, ""];
    if (action === "steer" && (!target || !message)) throw new Error(AGENTS_USAGE);

    const listed = await rpc("list");
    const all = new Map<string, any>();
    // Saved records keep finished agents visible after a reload or a move between terminal and background Pi.
    for (const entry of ctx.sessionManager.getBranch() as any[]) {
      if (entry?.type !== "custom" || entry.customType !== "subagents:record" || typeof entry.data?.id !== "string") continue;
      const data = entry.data;
      all.set(data.id, data.status === "queued" || data.status === "running" ? { ...data, status: "stopped" } : data);
    }
    for (const agent of Array.isArray(listed.agents) ? listed.agents : []) {
      const saved = all.get(agent.id);
      all.set(agent.id, { ...(saved?.handle ? { handle: saved.handle } : {}), ...agent });
    }
    const items = [...all.values()];
    const label = (agent: any) => `${agent.id} (${agent.type})`;

    if (!action || action === "list") {
      const lines: string[] = [];
      if (items.length) {
        lines.push("Subagents:");
        for (const agent of items) {
          lines.push(`- ${agent.id}: ${agent.type}${agent.handle ? ` @${agent.handle}` : ""} — ${agent.status}${agent.description ? ` — ${agent.description}` : ""}`);
        }
      } else lines.push("No subagents in this session. Start one with /agents run <type> <prompt>.");
      try {
        const workflows = (await rpc("workflow_list", {}, 2_000)).workflows;
        if (Array.isArray(workflows) && workflows.length) {
          lines.push("", "Workflows:");
          for (const workflow of workflows) {
            lines.push(`- ${workflow.id}: ${workflow.name} — ${workflow.status} (${workflow.doneCount ?? 0}/${workflow.agentCount ?? 0})${workflow.phaseLabel ? ` — ${workflow.phaseLabel}` : ""}`);
          }
        }
      } catch {
        // Older pi-subagents releases have no workflow listing.
      }
      return lines.join("\n");
    }

    const agent = pick(items, target, "subagent", label);
    if (action === "show") {
      const detail = (await rpc("get", { agentId: agent.id })).agent ?? agent;
      const lines = [
        `Subagent ${detail.id}: ${detail.type} — ${detail.status}`,
        ...(detail.description ? [String(detail.description)] : []),
      ];
      if (detail.error) lines.push("", `Error: ${detail.error}`);
      if (detail.result) lines.push("", String(detail.result));
      else if (detail.structuredJson) lines.push("", String(detail.structuredJson));
      else if (!detail.error) lines.push("", "No result yet.");
      return lines.join("\n");
    }
    if (action === "stop") {
      const result = await rpc("stop", { agentId: agent.id });
      return result.settled === false
        ? `Stopping subagent ${agent.id}; it has not finished stopping yet.`
        : `Stopped subagent ${agent.id}.`;
    }
    await rpc("steer", { agentId: agent.id, message });
    return `Sent message to subagent ${agent.id}.`;
  }

  return {
    dispatch,
    async run(name: Exclude<ExtensionCommandName, "btw">, args: string, ctx: any): Promise<string | undefined> {
      switch (name) {
        case "context": {
          if (!ctx.isIdle()) {
            return `${contextFallback(ctx, args)}\n\nPi is working; this is a summary of the current session. Run /context again when it is idle for the full view.`;
          }
          return capture(ctx, {
            command: `/context ${args || "usage"}`,
            consume: component => {
              if (typeof component?.render !== "function") throw new Error("pi-context-view did not return a readable view.");
              return plainView(component.render(100));
            },
          });
        }
        case "schedule-prompt":
          return schedule(args, ctx);
        case "agents":
          return agents(args, ctx);
        default:
          throw new Error(`/${name} is not available here.`);
      }
    },
    close(): void {
      activeCapture?.close(new Error("Pi session closed."));
    },
  };
}
