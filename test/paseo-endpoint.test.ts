import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { resolvePaseoHome } from "../scripts/config.js";
import { resolvePaseoWsTarget } from "../extension/paseo-endpoint.ts";

function home(lock?: Record<string, unknown>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-endpoint-"));
  if (lock) fs.writeFileSync(path.join(dir, "paseo.pid"), JSON.stringify({ pid: 1, ...lock }));
  return dir;
}

const owner = { url: "ws://localhost/ws", socketPath: "/run/user/1/paseo/owner.sock" };

test("PASEO_HOME expands ~ like Paseo", () => {
  assert.equal(resolvePaseoHome({}), path.join(os.homedir(), ".paseo"));
  assert.equal(resolvePaseoHome({ PASEO_HOME: "~/alt" }), path.join(os.homedir(), "alt"));
  assert.equal(resolvePaseoHome({ PASEO_HOME: "/srv/paseo" }), "/srv/paseo");
});

test("the local daemon is reached through its owner endpoint, also when PASEO_HOST names its listener", () => {
  const dir = home({ listen: "127.0.0.1:7788", ownerEndpoint: owner.socketPath });
  assert.deepEqual(resolvePaseoWsTarget({ PASEO_HOME: dir }), owner);
  for (const host of ["localhost:7788", "tcp://127.0.0.1:7788", "7788", "[::1]:7788"])
    assert.deepEqual(resolvePaseoWsTarget({ PASEO_HOME: dir, PASEO_HOST: host }), owner, host);
  const socket = home({ listen: "/run/paseo.sock", ownerEndpoint: owner.socketPath });
  assert.deepEqual(resolvePaseoWsTarget({ PASEO_HOME: socket }), owner);
  assert.deepEqual(resolvePaseoWsTarget({ PASEO_HOME: socket, PASEO_HOST: "unix:///run/paseo.sock" }), owner);
});

test("PASEO_HOST naming another daemon dials that daemon", () => {
  const dir = home({ listen: "127.0.0.1:7788", ownerEndpoint: owner.socketPath });
  assert.deepEqual(resolvePaseoWsTarget({ PASEO_HOME: dir, PASEO_HOST: "127.0.0.1:9000" }), {
    url: "ws://127.0.0.1:9000/ws",
  });
  assert.deepEqual(resolvePaseoWsTarget({ PASEO_HOME: dir, PASEO_HOST: "other-box:7788" }), {
    url: "ws://other-box:7788/ws",
  });
  assert.deepEqual(resolvePaseoWsTarget({ PASEO_HOME: dir, PASEO_HOST: "/run/other.sock" }), {
    url: "ws://localhost/ws", socketPath: "/run/other.sock",
  });
});

test("without an owner endpoint the published listener is dialed", () => {
  assert.deepEqual(resolvePaseoWsTarget({ PASEO_HOME: home({ listen: "127.0.0.1:7788" }) }), {
    url: "ws://127.0.0.1:7788/ws",
  });
  assert.deepEqual(resolvePaseoWsTarget({ PASEO_HOME: home({ listen: "0.0.0.0:7000" }) }), {
    url: "ws://127.0.0.1:7000/ws",
  });
  assert.deepEqual(resolvePaseoWsTarget({ PASEO_HOME: home({ listen: "tcp://[::]:7001" }) }), {
    url: "ws://[::1]:7001/ws",
  });
  assert.deepEqual(resolvePaseoWsTarget({ PASEO_HOME: home({ listen: "unix:///run/paseo.sock" }) }), {
    url: "ws://localhost/ws", socketPath: "/run/paseo.sock",
  });
});

test("without a published listener the default endpoint is used", () => {
  assert.deepEqual(resolvePaseoWsTarget({ PASEO_HOME: home() }), { url: "ws://127.0.0.1:6767/ws" });
});

test("relay and SSH targets are left to the CLI", () => {
  const dir = home({ listen: "127.0.0.1:6767", ownerEndpoint: owner.socketPath });
  for (const host of ["https://app.paseo.sh/#offer=x", "ssh://me@box"]) {
    assert.equal(resolvePaseoWsTarget({ PASEO_HOME: dir, PASEO_HOST: host }), undefined, host);
  }
});
