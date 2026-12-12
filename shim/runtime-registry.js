import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Shared by the shim and the extension, so both derive the same names.
export const bridgeStateDirectory = () => path.join(os.homedir(), ".pi", "paseo-bridge");

export function runtimeRegistryDirectory() {
  return path.join(bridgeStateDirectory(), "runtimes");
}

/** Canonical session identity: resolved, and case-insensitive on Windows. */
export function sessionKey(sessionFile) {
  const resolved = path.resolve(sessionFile);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

const sha256 = value => crypto.createHash("sha256").update(value).digest("hex");

export function pipePathForSession(sessionFile) {
  const hash = sha256(sessionKey(sessionFile)).slice(0, 20);
  if (process.platform === "win32") return `\\\\.\\pipe\\pi-paseo-bridge-${hash}`;
  const directory = process.env.XDG_RUNTIME_DIR
    ? path.join(process.env.XDG_RUNTIME_DIR, "pi-paseo")
    : bridgeStateDirectory();
  return path.join(directory, `${hash}.sock`);
}

/**
 * Private socket of a shim that runs Pi in the background for Paseo. A terminal
 * Pi resuming the same session asks it to hand the session over.
 */
export function handoffPathForSession(sessionFile) {
  const hash = sha256(`handoff:${sessionKey(sessionFile)}`).slice(0, 20);
  if (process.platform === "win32") return `\\\\.\\pipe\\pi-paseo-handoff-${hash}`;
  const directory = process.env.XDG_RUNTIME_DIR
    ? path.join(process.env.XDG_RUNTIME_DIR, "pi-paseo")
    : bridgeStateDirectory();
  return path.join(directory, `${hash}.handoff.sock`);
}

/** A record published by a shim running Pi without a terminal for Paseo. */
export function isHeadlessRecord(record) {
  return record?.kind === "headless";
}

export function runtimeRecordFile(sessionFile, directory = runtimeRegistryDirectory()) {
  return path.join(directory, `${sha256(sessionKey(sessionFile))}.json`);
}

export function readRuntimeRecords(directory = runtimeRegistryDirectory()) {
  let files;
  try { files = fs.readdirSync(directory); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
  return files.filter(file => file.endsWith(".json")).map(file => {
    // Records are atomically published. Corruption is not evidence that an
    // owner has exited: fail closed rather than starting another writer.
    const record = JSON.parse(fs.readFileSync(path.join(directory, file), "utf8"));
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      throw new Error("Invalid Pi runtime registry record");
    }
    if (typeof record.sessionFile !== "string" || !record.sessionFile) {
      throw new Error("Invalid Pi runtime registry record: session file is required");
    }
    if (!Number.isSafeInteger(record.pid) || record.pid < 1) {
      throw new Error("Invalid Pi runtime registry record: process ID is required");
    }
    if (typeof record.bridgeSocket !== "string" || !record.bridgeSocket) {
      throw new Error("Invalid Pi runtime registry record: bridge socket is required");
    }
    if (record.agentId != null && (typeof record.agentId !== "string" || !record.agentId)) {
      throw new Error("Invalid Pi runtime registry record: agent ID must be nonempty");
    }
    if (record.kind != null && record.kind !== "terminal" && record.kind !== "headless") {
      throw new Error("Invalid Pi runtime registry record: unknown owner kind");
    }
    if (record.processStartToken != null && !/^[a-f0-9-]+:\d+$/.test(record.processStartToken)) {
      throw new Error("Invalid Pi runtime registry record: malformed process start token");
    }
    return record;
  });
}

export function processStartToken(pid = process.pid) {
  if (process.platform !== "linux") return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
    const boot = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return `${boot}:${fields[19]}`;
  } catch { return null; }
}

export function runtimeOwnerMayBeAlive(record, options = {}) {
  if (!Number.isSafeInteger(record.pid) || record.pid < 1) return true;
  const kill = options.kill ?? process.kill;
  try { kill(record.pid, 0); }
  catch (error) { return error.code !== "ESRCH"; }
  const startToken = (options.processStartToken ?? processStartToken)(record.pid);
  // Old records and platforms without start tokens remain conservative.
  return !record.processStartToken || !startToken || record.processStartToken === startToken;
}

export function matchingRuntimeRecords(sessionFile, agentId, records = readRuntimeRecords()) {
  const key = sessionFile ? sessionKey(sessionFile) : null;
  return records.filter(record =>
    (agentId && record.agentId === agentId)
    || (key && typeof record.sessionFile === "string" && sessionKey(record.sessionFile) === key));
}

export function assertNoLiveRuntimeOwner(sessionFile, options = {}) {
  const records = matchingRuntimeRecords(sessionFile, options.agentId, options.records);
  const owner = records.find(record => record.pid !== options.ignorePid
    && runtimeOwnerMayBeAlive(record, options));
  if (owner) throw new Error(`Pi session already has a live or unresolved runtime owner (PID ${owner.pid}); bridge unavailable. Refusing to launch a second Pi. Reconnect to the existing runtime first.`);
}

/** Atomically publish a record; a later owner of the same session replaces it. */
export function writeRuntimeRecordFile(record, directory = runtimeRegistryDirectory()) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(directory, 0o700); } catch {}
  const destination = runtimeRecordFile(record.sessionFile, directory);
  const temporary = `${destination}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, destination);
}

/** Remove a session's record only while it still names this process. */
export function removeRuntimeRecordFile(sessionFile, pid = process.pid, directory = runtimeRegistryDirectory()) {
  try {
    const destination = runtimeRecordFile(sessionFile, directory);
    const record = JSON.parse(fs.readFileSync(destination, "utf8"));
    if (record?.pid === pid) fs.unlinkSync(destination);
  } catch {
    // absent, stale, or replaced by a newer owner
  }
}

/** Saved session-to-agent map; a cache that Paseo's agent directory can rebuild. */
export const agentMapFile = () => path.join(bridgeStateDirectory(), "agents.json");

export function readAgentMap(file = agentMapFile()) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Save a session's agent. Pi sessions running in parallel share the map, so a
 * write holds a short lock and replaces the file atomically: neither a
 * concurrent writer nor a half-written file drops another session's entry.
 */
export function writeAgentMapEntry(sessionFile, agentId, file = agentMapFile()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  let locked = false;
  for (let attempt = 0; attempt < 200 && !locked; attempt += 1) {
    try {
      fs.mkdirSync(lock);
      locked = true;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      // Writers hold the lock for milliseconds; an old lock was left by a crash.
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 5000) fs.rmdirSync(lock); } catch {}
      pause(10);
    }
  }
  try {
    const map = readAgentMap(file);
    map[sessionKey(sessionFile)] = agentId;
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(map, null, 2)}\n`);
    fs.renameSync(temporary, file);
  } finally {
    if (locked) try { fs.rmdirSync(lock); } catch {}
  }
}
