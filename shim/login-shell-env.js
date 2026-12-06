// Opt-in fallback for a Paseo daemon started without the user's environment.
// Give the daemon that environment instead (environment.d, EnvironmentFile= or
// the provider env). With PI_PASEO_BRIDGE_SHELL_ENV=1, read the login shell's
// environment once, as editors do, and add what Paseo's environment lacks.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";

const TIMEOUT_MS = 10_000;
const IGNORED = new Set(["_", "PWD", "OLDPWD", "SHLVL", "ELECTRON_RUN_AS_NODE", "ELECTRON_NO_ATTACH_CONSOLE"]);

function loginShell(env) {
	if (env.SHELL && path.isAbsolute(env.SHELL)) return env.SHELL;
	try {
		const { shell } = os.userInfo();
		return shell && path.isAbsolute(shell) ? shell : null;
	} catch {
		return null;
	}
}

function readShellEnv(shell, env) {
	const mark = randomUUID().replaceAll("-", "");
	const node = process.execPath;
	if (node.includes("'")) return Promise.reject(new Error(`unquotable Node path ${node}`));
	const command = `'${node}' -p '"${mark}" + JSON.stringify(process.env) + "${mark}"'`;
	const name = path.basename(shell);
	const flags = name === "csh" || name === "tcsh" ? ["-ic"] : ["-i", "-l", "-c"];
	return new Promise((resolve, reject) => {
		const child = execFile(shell, [...flags, command], {
			env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
			encoding: "utf8",
			timeout: TIMEOUT_MS,
			maxBuffer: 16 * 1024 * 1024,
			detached: true,
		}, (error, stdout) => {
			const match = new RegExp(`${mark}(\\{.*\\})${mark}`, "s").exec(stdout ?? "");
			if (match) resolve(JSON.parse(match[1]));
			else reject(error ?? new Error("no environment in its output"));
		});
		child.stdin?.end();
	});
}

/**
 * Paseo's environment plus the variables the user's login shell sets that it
 * lacks, with the shell's missing PATH entries appended. Paseo's values win,
 * so provider and agent environment settings still apply. Returns `env`
 * unchanged unless `PI_PASEO_BRIDGE_SHELL_ENV=1`, on Windows, or when the shell
 * fails, after reporting why through `warn`.
 */
export async function withLoginShellEnv(env = process.env, warn = () => {}) {
	if (process.platform === "win32" || env.PI_PASEO_BRIDGE_SHELL_ENV !== "1") return env;
	const shell = loginShell(env);
	if (!shell) return env;
	let shellEnv;
	try {
		shellEnv = await readShellEnv(shell, env);
	} catch (error) {
		warn(`could not read the environment of ${shell} (${error.message}); Pi keeps the Paseo daemon's environment.`);
		return env;
	}
	const merged = { ...env };
	for (const [key, value] of Object.entries(shellEnv)) {
		if (merged[key] === undefined && !IGNORED.has(key) && typeof value === "string") merged[key] = value;
	}
	const entries = (merged.PATH ?? "").split(path.delimiter).filter(Boolean);
	for (const entry of (shellEnv.PATH ?? "").split(path.delimiter)) {
		if (entry && !entries.includes(entry)) entries.push(entry);
	}
	if (entries.length) merged.PATH = entries.join(path.delimiter);
	return merged;
}
