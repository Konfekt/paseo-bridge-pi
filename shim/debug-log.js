import fs from "node:fs";
import path from "node:path";
import { bridgeStateDirectory } from "./runtime-registry.js";

/** Parse an on/off environment variable: 0/false/off, 1/true/on, else `fallback`. */
export function envFlag(env, name, fallback = true) {
	const value = env[name]?.trim().toLowerCase();
	if (value === "0" || value === "false" || value === "off") return false;
	if (value === "1" || value === "true" || value === "on") return true;
	return fallback;
}

/**
 * The bridge's one debug log, shared by the extension and the shim and enabled
 * by `PI_PASEO_BRIDGE_DEBUG`. Lines carry the process ID of whoever wrote them.
 */
export function createDebugLog(env = process.env) {
	if (!envFlag(env, "PI_PASEO_BRIDGE_DEBUG", false)) return () => {};
	const file = path.join(bridgeStateDirectory(), "debug.log");
	return (message) => {
		try {
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.appendFileSync(file, `${new Date().toISOString()} ${process.pid} ${message}\n`);
		} catch {
			// never let logging break Pi or the shim
		}
	};
}
