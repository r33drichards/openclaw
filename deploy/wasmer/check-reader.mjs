// Exercise the built reader's IPC protocol with a private, synthetic database.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { once } from "node:events";
import { statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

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
