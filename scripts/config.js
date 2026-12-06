import path from "node:path";
import os from "node:os";

export const paseoConfigPath = path.join(resolvePaseoHome(), "config.json");

/** Paseo's home, as Paseo resolves it: `PASEO_HOME` with `~` expanded, else `~/.paseo`. */
export function resolvePaseoHome(env = process.env) {
  const raw = env.PASEO_HOME?.trim() || "~/.paseo";
  const expanded = raw === "~" ? os.homedir() : raw.startsWith("~/") ? path.join(os.homedir(), raw.slice(2)) : raw;
  return path.resolve(expanded);
}

function norm(p) {
  return p.replaceAll("\\", "/");
}

export function isOurShimCommand(command) {
  return (
    Array.isArray(command) &&
    command.some((part) => typeof part === "string" && norm(part).toLowerCase().endsWith("/shim/pi-paseo-shim.js"))
  );
}

/**
 * Point Paseo's pi provider at the shim. Mutates config only when it changes;
 * Refreshes this bridge's command when its checkout or Node executable moves;
 * never replaces another provider command.
 * @returns {"installed" | "already-installed" | "conflict"}
 */
export function addShimToPaseoConfig(config, command) {
  const current = config.agents?.providers?.pi?.command;
  if (current && !isOurShimCommand(current)) return "conflict";
  if (Array.isArray(current) && current.length === command.length &&
      current.every((part, index) => part === command[index])) return "already-installed";
  config.agents ??= {};
  config.agents.providers ??= {};
  config.agents.providers.pi = { ...config.agents.providers.pi, command };
  return "installed";
}

/**
 * Remove the shim registration, pruning containers it leaves empty.
 * @returns {"removed" | "not-installed" | "conflict"}
 */
export function removeShimFromPaseoConfig(config) {
  const provider = config?.agents?.providers?.pi;
  if (!provider?.command) return "not-installed";
  if (!isOurShimCommand(provider.command)) return "conflict";
  delete provider.command;
  if (Object.keys(provider).length === 0) delete config.agents.providers.pi;
  if (Object.keys(config.agents.providers).length === 0) delete config.agents.providers;
  if (Object.keys(config.agents).length === 0) delete config.agents;
  return "removed";
}
