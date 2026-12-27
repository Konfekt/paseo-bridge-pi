import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { resolvePaseoHome } from "../scripts/config.js";
import { resolvePaseoWsTarget } from "../extension/paseo-endpoint.ts";

const credential = "A".repeat(43);

function home(listen?: string, token: string | null = credential): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-endpoint-"));
  if (listen !== undefined) fs.writeFileSync(path.join(dir, "paseo.pid"), JSON.stringify({ pid: 1, listen }));
  if (token !== null) fs.writeFileSync(path.join(dir, "local-credential"), `${token}\n`);
  return dir;
}

test("PASEO_HOME expands ~ like Paseo", () => {
  assert.equal(resolvePaseoHome({}), path.join(os.homedir(), ".paseo"));
  assert.equal(resolvePaseoHome({ PASEO_HOME: "~/alt" }), path.join(os.homedir(), "alt"));
  assert.equal(resolvePaseoHome({ PASEO_HOME: "/srv/paseo" }), "/srv/paseo");
});

test("without PASEO_HOST the bridge dials the local daemon's published listener", () => {
  assert.deepEqual(resolvePaseoWsTarget({ PASEO_HOME: home("127.0.0.1:7788") }), {
    url: "ws://127.0.0.1:7788/ws",
    localCredential: credential,
  });
  assert.deepEqual(resolvePaseoWsTarget({ PASEO_HOME: home("0.0.0.0:7000") }), {
    url: "ws://127.0.0.1:7000/ws",
    localCredential: credential,
  });
  assert.deepEqual(resolvePaseoWsTarget({ PASEO_HOME: home("tcp://[::]:7001") }), {
    url: "ws://[::1]:7001/ws",
    localCredential: credential,
  });
});

test("Paseo 0.22 owner endpoints replace the local listener, also when PASEO_HOST names it", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-endpoint-"));
  fs.writeFileSync(
    path.join(dir, "paseo.pid"),
    JSON.stringify({ pid: 1, listen: "127.0.0.1:7788", ownerEndpoint: "/run/user/1/paseo/owner.sock" }),
  );
  assert.deepEqual(resolvePaseoWsTarget({ PASEO_HOME: dir }), {
    url: "ws://localhost/ws",
    socketPath: "/run/user/1/paseo/owner.sock",
  });
  assert.deepEqual(resolvePaseoWsTarget({ PASEO_HOME: dir, PASEO_HOST: "localhost:7788" }), {
    url: "ws://localhost/ws",
    socketPath: "/run/user/1/paseo/owner.sock",
  });
  assert.deepEqual(resolvePaseoWsTarget({ PASEO_HOME: dir, PASEO_HOST: "127.0.0.1:9000" }), {
    url: "ws://127.0.0.1:9000/ws",
  });
});

test("without a published listener the default endpoint is used", () => {
  assert.deepEqual(resolvePaseoWsTarget({ PASEO_HOME: home(undefined) }), { url: "ws://127.0.0.1:6767/ws" });
});

test("socket-only daemons keep direct state sync and the local credential", () => {
  for (const listen of ["/run/paseo.sock", "unix:///run/paseo.sock"]) {
    const local = home(listen);
    const target = { url: "ws://localhost/ws", socketPath: "/run/paseo.sock", localCredential: credential };
    assert.deepEqual(resolvePaseoWsTarget({ PASEO_HOME: local }), target);
    assert.deepEqual(resolvePaseoWsTarget({ PASEO_HOME: local, PASEO_HOST: "unix:///run/paseo.sock" }), target);
    assert.deepEqual(resolvePaseoWsTarget({ PASEO_HOME: local, PASEO_HOST: "/run/other.sock" }), {
      url: "ws://localhost/ws", socketPath: "/run/other.sock",
    });
  }
});

test("relay and SSH targets are left to the CLI", () => {
  const local = home("127.0.0.1:6767");
  for (const host of ["https://app.paseo.sh/#offer=x", "ssh://me@box"]) {
    assert.equal(resolvePaseoWsTarget({ PASEO_HOME: local, PASEO_HOST: host }), undefined, host);
  }
});

test("the local credential goes only to the endpoint the lock names", () => {
  const local = home("127.0.0.1:6767");
  assert.deepEqual(resolvePaseoWsTarget({ PASEO_HOME: local, PASEO_HOST: "localhost:6767" }), {
    url: "ws://localhost:6767/ws",
    localCredential: credential,
  });
  assert.deepEqual(resolvePaseoWsTarget({ PASEO_HOME: local, PASEO_HOST: "tcp://127.0.0.1:6767" }), {
    url: "ws://127.0.0.1:6767/ws",
    localCredential: credential,
  });
  assert.deepEqual(resolvePaseoWsTarget({ PASEO_HOME: local, PASEO_HOST: "6767" }), {
    url: "ws://127.0.0.1:6767/ws",
    localCredential: credential,
  });
  assert.deepEqual(resolvePaseoWsTarget({ PASEO_HOME: local, PASEO_HOST: "other-box:6767" }), {
    url: "ws://other-box:6767/ws",
  });
  assert.deepEqual(resolvePaseoWsTarget({ PASEO_HOME: local, PASEO_HOST: "127.0.0.1:7000" }), {
    url: "ws://127.0.0.1:7000/ws",
  });
});

test("malformed credentials are ignored", () => {
  assert.deepEqual(resolvePaseoWsTarget({ PASEO_HOME: home("127.0.0.1:6767", "short") }), {
    url: "ws://127.0.0.1:6767/ws",
  });
});
