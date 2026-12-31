import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { resolvePaseoHome } from "../scripts/config.js";

const DEFAULT_ENDPOINT = "127.0.0.1:6767";

/** The `host:port` of a TCP target, or undefined for sockets, pipes, SSH and relay/pairing URLs. */
function tcpEndpoint(target: string): string | undefined {
  const trimmed = target.trim().replace(/^tcp:\/\//, "").replace(/\/+$/, "");
  if (!trimmed || trimmed.includes("://") || trimmed.startsWith("/") || trimmed.startsWith("\\\\")) return undefined;
  if (/^\d+$/.test(trimmed)) return `127.0.0.1:${trimmed}`;
  return /^(\[[^\]]+\]|[^:/@\s]+):\d+$/.test(trimmed) ? trimmed : undefined;
}

function localSocketPath(target: string): string | undefined {
  const value = target.trim().replace(/^(unix|pipe):\/\//, "");
  if (value.startsWith("\\\\.\\pipe\\")) return value;
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return value.startsWith("/") ? path.normalize(value) : undefined;
}

/** A wildcard listen address is reached through loopback. */
function dialable(endpoint: string): string {
  return endpoint.replace(/^0\.0\.0\.0:/, "127.0.0.1:").replace(/^\[::\]:/, "[::1]:");
}

function sameLocalEndpoint(a: string, b: string): boolean {
  const key = (endpoint: string) => dialable(endpoint).toLowerCase()
    .replace(/^(127\.0\.0\.1|\[::1\]|localhost):/, "localhost:");
  return key(a) === key(b);
}

/** Whether `PASEO_HOST` names the listener the local daemon published. */
function sameDaemon(host: string, listen: string): boolean {
  const socket = localSocketPath(host);
  if (socket) return socket === localSocketPath(listen);
  const endpoint = tcpEndpoint(host);
  const listenEndpoint = tcpEndpoint(listen);
  return !!endpoint && !!listenEndpoint && sameLocalEndpoint(dialable(endpoint), listenEndpoint);
}

function readLock(home: string): { listen?: string; ownerEndpoint?: string } {
  try {
    const lock = JSON.parse(fs.readFileSync(path.join(home, "paseo.pid"), "utf8"));
    return {
      ...(typeof lock?.listen === "string" ? { listen: lock.listen } : {}),
      ...(typeof lock?.ownerEndpoint === "string" && lock.ownerEndpoint ? { ownerEndpoint: lock.ownerEndpoint } : {}),
    };
  } catch {
    return {};
  }
}

interface PaseoWsTarget {
  url: string;
  /** Unix socket or Windows named pipe. No TCP connection is made for this target. */
  socketPath?: string;
}

/**
 * Where the bridge opens its WebSocket: `PASEO_HOST` for TCP or local sockets,
 * else the local daemon's owner endpoint or the address it published in
 * `$PASEO_HOME/paseo.pid`, else Paseo's default. Undefined when only the CLI can reach the daemon
 * (relay/pairing URLs or SSH).
 */
export function resolvePaseoWsTarget(env: NodeJS.ProcessEnv = process.env): PaseoWsTarget | undefined {
  const home = resolvePaseoHome(env);
  const { listen, ownerEndpoint } = readLock(home);
  const listenEndpoint = listen === undefined ? undefined : tcpEndpoint(listen);
  const host = env.PASEO_HOST?.trim();
  if (ownerEndpoint && (!host || (listen !== undefined && sameDaemon(host, listen)))) {
    const ownerSocket = localSocketPath(ownerEndpoint);
    if (ownerSocket) return { url: "ws://localhost/ws", socketPath: ownerSocket };
  }
  const socketPath = localSocketPath(host || listen || "");
  if (socketPath) {
    return { url: "ws://localhost/ws", socketPath };
  }
  let endpoint: string | undefined;
  if (host) endpoint = tcpEndpoint(host);
  else if (listen === undefined) endpoint = DEFAULT_ENDPOINT;
  else endpoint = listenEndpoint && dialable(listenEndpoint);
  if (!endpoint) return undefined;
  return { url: `ws://${endpoint}/ws` };
}
