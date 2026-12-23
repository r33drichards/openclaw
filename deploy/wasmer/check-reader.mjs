// Exercise the built reader's IPC protocol with a private, synthetic database.
import assert from "node:assert/strict";
import childProcess, { fork } from "node:child_process";
import { once } from "node:events";
import { statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";

// On a restored agent, the execution worker waits for the gateway's
// cancellation cell. A completed task can also notify without a store.
const cancellation = new Int32Array(new SharedArrayBuffer(4));
const lease = new BigInt64Array(new SharedArrayBuffer(8));
const keepAlive = setTimeout(() => assert.fail("Async shared cell wait timed out"), 30000);
try {
  assert.equal(Atomics.waitAsync(cancellation, 0, 1).value, "not-equal");
  assert.equal(Atomics.waitAsync(lease, 0, 0n, 0).value, "timed-out");
  assert.equal(await Atomics.waitAsync(lease, 0, 0n, 10).value, "timed-out");
  const local = Atomics.waitAsync(cancellation, 0, 0);
  assert.ok(local.async);
  Atomics.notify(cancellation, 0);
  assert.equal(await local.value, "ok");
  const remote = Atomics.waitAsync(cancellation, 0, 0);
  const owner = Atomics.waitAsync(lease, 0, 0n);
  const worker = new Worker(
    `const { cancellation, lease } = require("node:worker_threads").workerData;
     Atomics.store(cancellation, 0, 1);
     Atomics.notify(cancellation, 0);
     Atomics.store(lease, 0, 1n);
     Atomics.notify(lease, 0);`,
    { eval: true, workerData: { cancellation, lease } },
  );
  assert.equal((await once(worker, "exit"))[0], 0);
  assert.equal(await remote.value, "ok");
  assert.equal(await owner.value, "ok");
  console.log("Agent startup cancellation, lease and local notification passed");
} finally {
  clearTimeout(keepAlive);
}

const path = "/edge-private/test-reader.sqlite";
const db = new DatabaseSync(path);
db.exec("CREATE TABLE sample (id INTEGER PRIMARY KEY)");
db.close();
const { dev, ino } = statSync(path, { bigint: true });
const reader = childProcess.spawn(
  process.execPath,
  [
    "/app/dist/infra/sqlite-readonly-location.worker.js",
    "--openclaw-sqlite-readonly-child",
    "session",
    "--openclaw-sqlite-readonly-ready",
  ],
  { env: process.env, stdio: ["ignore", "pipe", "pipe", "ipc"] },
);
const signal = AbortSignal.timeout(60000);
async function receive(request) {
  const pending = once(reader, "message", { signal });
  if (request) {
    reader.send(request);
  }
  const [message] = await pending;
  if (!request) {
    return message;
  }
  assert.equal(message.id, request.id);
  assert.notEqual(message.result.ok, false, message.result.message);
  return message.result;
}

try {
  assert.equal(await receive(), "ready");
  const start = await receive({
    id: 1,
    args: ["auth-profile-rows", path],
    auth: { expectedIdentity: `file:${dev}:${ino}` },
  });
  assert.equal(start.type, "start");
  const transfer = (type) => receive({ id: 1, transfer: { type, transferId: start.handle.id } });
  for (;;) {
    const reply = await transfer("next");
    assert.equal(reply.type, "frame");
    if (reply.frame.done) {
      break;
    }
  }
  assert.equal((await transfer("end")).type, "complete");
  const closed = once(reader, "close", { signal });
  reader.send("close");
  assert.equal((await closed)[0], 0);
  console.log("Private SQLite reader transfer and shutdown passed");
} finally {
  if (reader.connected) {
    reader.kill();
  }
}

// Startup preloads a separate schema-inspection child. A future schema
// must still be rejected after crossing the WASIX worker IPC boundary.
const future = new DatabaseSync(path);
future.exec("PRAGMA user_version = 999999");
future.close();
const inspector = fork(
  new URL("file:///app/dist/state/openclaw-agent-schema-inspection.worker.js"),
  ["--preload-state-schema"],
  { env: {}, execArgv: [], serialization: "advanced", stdio: ["ignore", "ignore", "pipe", "ipc"] },
);
try {
  const inspectionSignal = AbortSignal.timeout(60000);
  const pending = once(inspector, "message", { signal: inspectionSignal });
  inspector.send({
    type: "inspect-state",
    requestId: 1,
    input: {
      pathname: path,
      supportedVersion: 1,
      purpose: "runtime",
      scope: "state",
      requireStartupMigrationReadiness: true,
    },
  });
  const [reply] = await pending;
  assert.equal(reply.requestId, 1);
  assert.equal(reply.ok, true, reply.error?.message);
  assert.deepEqual(reply.stateInspection.inspectionErrors, []);
  assert.deepEqual(reply.stateInspection.schemas.incompatible, [
    { kind: "state", path, foundVersion: 999999, supportedVersion: 1 },
  ]);
  const closed = once(inspector, "close", { signal: inspectionSignal });
  inspector.send({ type: "close" });
  assert.equal((await closed)[0], 0);
  console.log("Private SQLite startup schema inspection and shutdown passed");
} finally {
  if (inspector.connected) {
    inspector.kill("SIGKILL");
  }
}
