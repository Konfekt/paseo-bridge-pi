import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDebugLog, envFlag } from "../shim/debug-log.js";
import { bridgeStateDirectory } from "../shim/runtime-registry.js";

test("one parser reads the on/off spellings and falls back otherwise", () => {
  for (const value of ["0", " FALSE ", "off"]) assert.equal(envFlag({ X: value }, "X"), false, value);
  for (const value of ["1", " TRUE ", "on"]) assert.equal(envFlag({ X: value }, "X", false), true, value);
  assert.equal(envFlag({ X: "maybe" }, "X", true), true);
  assert.equal(envFlag({}, "X", false), false);
});

test("the shared debug log is off by default and, when on, writes one file for every writer", async () => {
  const home = await mkdtemp(join(tmpdir(), "pi-debug-log-"));
  const saved = { HOME: process.env.HOME, XDG: process.env.XDG_RUNTIME_DIR };
  process.env.HOME = home;
  process.env.XDG_RUNTIME_DIR = home;
  try {
    const file = join(bridgeStateDirectory(), "debug.log");
    createDebugLog({})("silent");
    createDebugLog({ PI_PASEO_BRIDGE_DEBUG: "0" })("silent");
    await assert.rejects(readFile(file, "utf8"), { code: "ENOENT" });
    const log = createDebugLog({ PI_PASEO_BRIDGE_DEBUG: "on" });
    log("extension line");
    createDebugLog({ PI_PASEO_BRIDGE_DEBUG: "true" })("->paseo shim line");
    const lines = (await readFile(file, "utf8")).trim().split("\n");
    assert.equal(lines.length, 2);
    assert.match(lines[0], new RegExp(`^\\S+ ${process.pid} extension line$`));
    assert.match(lines[1], /->paseo shim line$/);
  } finally {
    if (saved.HOME === undefined) delete process.env.HOME; else process.env.HOME = saved.HOME;
    if (saved.XDG === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = saved.XDG;
    await rm(home, { recursive: true, force: true });
  }
});
