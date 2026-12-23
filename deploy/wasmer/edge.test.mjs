import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createCheckpointPoll, createFront } from "./edge-front.mjs";
import { encodeCheckpoint, restoreCheckpoint, openStore } from "./edge-store.mjs";

function directory(t) {
  const root = mkdtempSync(join(tmpdir(), "edge-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("encrypted state restores real SQLite and excludes runtime logs", (t) => {
  const root = directory(t);
  const key = randomBytes(32);
  mkdirSync(join(root, "state"));
  const db = new DatabaseSync(join(root, "state", "example.sqlite"));
  db.exec("CREATE TABLE example(s);INSERT INTO example VALUES('persistent')");
  db.close();
  // Startup requires the client DB that was migrated alongside the shared DB.
  mkdirSync(join(root, "client"));
  const credentials = new DatabaseSync(join(root, "client", "credentials.sqlite"));
  credentials.exec("CREATE TABLE receipt(id);INSERT INTO receipt VALUES('local identity')");
  credentials.close();
  writeFileSync(join(root, "logs"), "transient");
  writeFileSync(join(root, "openclaw.json"), "private configuration", { mode: 0o600 });
  const { data, digest } = encodeCheckpoint(root, key);
  assert.ok(!data.includes("private configuration"));
  assert.equal(encodeCheckpoint(root, key, digest), undefined);
  const destination = directory(t);
  assert.throws(() => restoreCheckpoint(destination, randomBytes(32), data));
  const changed = Buffer.from(data);
  changed[changed.length - 1] ^= 1;
  assert.throws(() => restoreCheckpoint(destination, key, changed));
  assert.equal(restoreCheckpoint(destination, key, data), digest);
  assert.throws(() => readFileSync(join(destination, "logs")), { code: "ENOENT" });
  assert.equal(readFileSync(join(destination, "openclaw.json"), "utf8"), "private configuration");
  const reader = new DatabaseSync(join(destination, "state", "example.sqlite"), { readOnly: true });
  assert.equal(reader.prepare("select s from example").get().s, "persistent");
  reader.close();
  const client = new DatabaseSync(join(destination, "client", "credentials.sqlite"), {
    readOnly: true,
  });
  assert.equal(client.prepare("select id from receipt").get().id, "local identity");
  client.close();
  assert.throws(() => restoreCheckpoint(destination, key, data), { code: "EEXIST" });
});

test("reject a journal in flight or a symlink", (t) => {
  const root = directory(t);
  const key = randomBytes(32);
  mkdirSync(join(root, "state"));
  writeFileSync(join(root, "state", "example.sqlite-journal"), "busy");
  assert.throws(() => encodeCheckpoint(root, key), { code: "EBUSY" });
  symlinkSync("state", join(root, "agents"));
  assert.throws(() => encodeCheckpoint(root, key), /Symlink/);
});

test("slow gateway probes cannot interrupt checkpoints or UI access after startup", async () => {
  const events = [];
  let ready = false;
  const poll = createCheckpointPoll({
    gatewayReady: async () => {
      events.push("probe");
      return ready;
    },
    checkpoint: async () => events.push("save"),
    setReady: (value) => events.push(value),
    lost: () => events.push("lost"),
  });
  await poll();
  ready = true;
  await Promise.all([poll(), poll()]);
  ready = false;
  await poll();
  assert.deepEqual(events, ["probe", "probe", "save", true, "save"]);
});

test("a busy rollback journal pauses saves without immediately shutting down the gateway", async (t) => {
  t.mock.method(console, "warn", () => {});
  let busy = true;
  let ready = false;
  let stops = 0;
  const poll = createCheckpointPoll({
    gatewayReady: async () => true,
    checkpoint: async () => {
      if (busy) {
        throw Object.assign(new Error("Active SQLite transaction"), { code: "EBUSY" });
      }
    },
    setReady: (value) => {
      ready = value;
    },
    lost: () => stops++,
  });
  for (let i = 0; i < 4; i++) {
    await poll();
  }
  assert.equal(ready, false);
  assert.equal(stops, 0);
  busy = false;
  await poll();
  assert.equal(ready, true);
  busy = true;
  for (let i = 0; i < 11; i++) {
    await poll();
  }
  assert.equal(stops, 0);
  await poll();
  assert.equal(stops, 1);
});

test("owner pairing requires a separate one-time key and a saved checkpoint", async (t) => {
  const root = directory(t);
  const ownerKey = randomBytes(32).toString("hex");
  const events = [];
  const { server, setReady } = createFront({
    origin: "https://127.0.0.1",
    root,
    port: 1,
    ownerKey,
    issue: async () => {
      events.push("issue");
      return { expiresAtMs: 1 };
    },
    checkpoint: async () => {
      if (events.length === 1) {
        events.push("busy");
        throw new Error("Active SQLite transaction");
      }
      events.push("checkpoint");
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const call = async (key, extra = {}) => {
    const { request } = await import("node:http");
    const req = request({
      hostname: "127.0.0.1",
      port: server.address().port,
      method: "POST",
      path: "/_edge/owner",
      headers: { Host: "127.0.0.1", Authorization: "Bearer " + key, ...extra },
    });
    req.end();
    const [res] = await once(req, "response");
    res.resume();
    return res.statusCode;
  };
  assert.equal(await call(ownerKey), 503);
  setReady(true);
  assert.equal(await call(ownerKey, { Host: "elsewhere.invalid" }), 421);
  assert.equal(await call(ownerKey, { Origin: "https://elsewhere.invalid" }), 403);
  assert.equal(await call("wrong"), 403);
  assert.equal(await call(ownerKey), 200);
  assert.equal(await call(ownerKey), 409);
  assert.deepEqual(events, ["issue", "busy", "checkpoint"]);
});

test(
  "Postgres permits one writer and restores after disconnect",
  { skip: !process.env.EDGE_TEST_PG },
  async (t) => {
    const key = randomBytes(32);
    const connection = { connectionString: process.env.EDGE_TEST_PG };
    const onLost = () => assert.fail("connection lost");
    const firstRoot = directory(t);
    const nextRoot = directory(t);
    const first = await openStore({ root: firstRoot, key, connection, onLost });
    try {
      await assert.rejects(
        () => openStore({ root: directory(t), key, connection, onLost }),
        /already has/,
      );
      writeFileSync(join(firstRoot, "openclaw.json"), "example");
      writeFileSync(join(firstRoot, "wasix-boot-id"), "previous boot");
      mkdirSync(join(firstRoot, "state"));
      const state = new DatabaseSync(join(firstRoot, "state", "openclaw.sqlite"));
      state.exec(`
        CREATE TABLE state_leases(scope, lease_key);
        INSERT INTO state_leases VALUES ('gateway-owner','global'), ('other','global');
        CREATE TABLE agent_database_leases(path);
        INSERT INTO agent_database_leases VALUES ('/unrelated/agent.sqlite');
        CREATE TABLE device_pairing_paired(id);
        INSERT INTO device_pairing_paired VALUES ('paired');
      `);
      state
        .prepare("INSERT INTO agent_database_leases VALUES (?)")
        .run(join(nextRoot, "agents/main/agent/openclaw-agent.sqlite"));
      state.close();
      assert.equal(await first.checkpoint(), true);
      assert.equal(await first.checkpoint(), false);
    } finally {
      await first.close();
    }
    const next = await openStore({ root: nextRoot, key, connection, onLost });
    try {
      assert.equal(readFileSync(join(nextRoot, "openclaw.json"), "utf8"), "example");
      assert.throws(() => readFileSync(join(nextRoot, "wasix-boot-id")), { code: "ENOENT" });
      const state = new DatabaseSync(join(nextRoot, "state", "openclaw.sqlite"), {
        readOnly: true,
      });
      try {
        assert.deepEqual(
          state
            .prepare("SELECT scope FROM state_leases")
            .all()
            .map((row) => row.scope),
          ["other"],
        );
        assert.deepEqual(
          state
            .prepare("SELECT path FROM agent_database_leases")
            .all()
            .map((row) => row.path),
          ["/unrelated/agent.sqlite"],
        );
        assert.equal(state.prepare("SELECT id FROM device_pairing_paired").get().id, "paired");
      } finally {
        state.close();
      }
    } finally {
      await next.close();
    }
  },
);

test("the Edge listener removes client attribution and checks readiness on version URLs", async (t) => {
  const { createServer, request } = await import("node:http");
  const incoming = [];
  const app = createServer((req, res) => {
    incoming.push(req.headers);
    res.end("ok");
  });
  app.listen(0, "127.0.0.1");
  await once(app, "listening");
  t.after(() => app.close());
  const { server, setReady } = createFront({
    origin: "https://example.org",
    root: directory(t),
    port: app.address().port,
    ownerKey: randomBytes(32).toString("hex"),
    checkpoint: () => assert.fail("unexpected checkpoint"),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const call = async (host, path, navigation = false) => {
    const req = request({
      hostname: "127.0.0.1",
      port: server.address().port,
      path,
      headers: {
        host,
        ...(navigation ? { "Sec-Fetch-Dest": "document" } : {}),
        "X-Forwarded-For": "127.0.0.1",
        "X-Forwarded-Host": "other.invalid",
        "X-Forwarded-Proto": "http",
        "X-Real-IP": "127.0.0.1",
        "Tailscale-User-Login": "other",
        "X-Remote-User": "other",
        "CF-Access-Authenticated-User-Email": "other",
      },
    });
    req.end();
    const [res] = await once(req, "response");
    if (navigation) {
      assert.equal(res.headers["retry-after"], "5");
      assert.equal(res.headers["cache-control"], "no-store");
      let html = "";
      for await (const chunk of res) {
        html += chunk;
      }
      assert.match(html, /location\.reload\(\), 5000/u);
      assert.doesNotMatch(html, /private-query/u);
    } else {
      res.resume();
    }
    return res.statusCode;
  };
  assert.equal(await call("example.org", "/?private-query", true), 503);
  assert.equal(await call("stage.invalid", "/ready"), 503);
  setReady(true);
  assert.equal(await call("stage.invalid", "/ready"), 200);
  assert.equal(await call("stage.invalid", "/"), 421);
  assert.equal(await call("example.org", "/"), 200);
  assert.equal(incoming.length, 1);
  assert.equal(incoming[0]["x-forwarded-for"], "192.0.2.1");
  assert.equal(incoming[0]["x-forwarded-proto"], "https");
  assert.equal(incoming[0]["x-forwarded-host"], "example.org");
  for (const name of [
    "x-real-ip",
    "tailscale-user-login",
    "x-remote-user",
    "cf-access-authenticated-user-email",
  ]) {
    assert.equal(incoming[0][name], undefined);
  }
});
