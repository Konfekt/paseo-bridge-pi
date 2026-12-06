import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const shim = join(dirname(fileURLToPath(import.meta.url)), "..", "shim", "pi-paseo-shim.js");

const profile = 'export SHELL_ONLY_KEY=from-profile\nexport PASEO_SET=from-profile\nexport PATH="$PATH:/opt/from-profile/bin"\n';

/** Run the shim with a fake Pi that reports its environment; `extraEnv` configures the shim. */
async function piEnvironment(extraEnv: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), "pi-shell-env-"));
  const report = join(root, "env.json");
  const fakePi = join(root, "pi.mjs");
  await writeFile(join(root, ".profile"), profile);
  await writeFile(fakePi, `import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify({ key: process.env.SHELL_ONLY_KEY, paseo: process.env.PASEO_SET, path: process.env.PATH }));
setInterval(() => {}, 1000);
`);
  const child = spawn(process.execPath, [shim, "--mode", "rpc"], {
    env: { HOME: root, SHELL: "/bin/sh", PATH: "/usr/bin:/bin", PASEO_SET: "from-paseo", XDG_RUNTIME_DIR: root, PI_REAL_BIN: fakePi, ...extraEnv },
    stdio: ["pipe", "ignore", "ignore"],
  });
  try {
    const deadline = Date.now() + 15_000;
    let seen;
    while (!seen) {
      seen = await readFile(report, "utf8").then(JSON.parse, () => undefined);
      assert(Date.now() < deadline, "the shim did not start Pi");
      if (!seen) await new Promise(resolve => setTimeout(resolve, 50));
    }
    return seen;
  } finally {
    child.kill("SIGKILL");
    await rm(root, { recursive: true, force: true });
  }
}

test("with PI_PASEO_BRIDGE_SHELL_ENV=1 a Paseo-started Pi gets the login shell's variables and PATH, keeping Paseo's values", { skip: process.platform === "win32" }, async () => {
  const seen = await piEnvironment({ PI_PASEO_BRIDGE_SHELL_ENV: "1" });
  assert.equal(seen.key, "from-profile");
  assert.equal(seen.paseo, "from-paseo");
  assert.ok(seen.path.startsWith("/usr/bin:/bin"), seen.path);
  assert.ok(seen.path.split(":").includes("/opt/from-profile/bin"), seen.path);
});

test("by default the shim leaves the daemon's environment alone and finds Pi through PI_REAL_BIN", { skip: process.platform === "win32" }, async () => {
  const seen = await piEnvironment({});
  assert.equal(seen.key, undefined);
  assert.equal(seen.paseo, "from-paseo");
  assert.equal(seen.path, "/usr/bin:/bin");
});
