import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isMainThread, Worker } from "node:worker_threads";
import { acquireFileLockSync } from "@openclaw/fs-safe/file-lock";
import { fetch as undiciFetch } from "undici";
import { stateDir } from "./state.mjs";

const ref = new WeakRef({ value: 42 });
assert.equal(ref.deref()?.value, 42);
const response = await undiciFetch("data:text/plain,openclaw");
assert.equal(response.status, 200);
assert.equal(await response.text(), "openclaw");

const dist = new URL("../dist/", import.meta.url);
const chunks = readdirSync(dist).filter((name) =>
  /^sqlite-runtime-initialize-[\w-]+\.mjs$/.test(name),
);
assert.equal(chunks.length, 1, "Run pnpm build:runtime in a clean checkout first");
const { initializeSqliteRuntime } = await import(new URL(chunks[0], dist).href);
await initializeSqliteRuntime();

if (isMainThread) {
  const target = join(stateDir, randomUUID());
  const lock = acquireFileLockSync(target, {
    timeoutMs: 500,
    payload: () => ({ pid: process.pid }),
  });
  try {
    assert.ok(existsSync(lock.lockPath));
    lock.verifyStillHeld();
  } finally {
    lock.release();
  }
  assert.equal(existsSync(lock.lockPath), false);
  await new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { execArgv: [] });
    worker.on("error", reject);
    worker.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`Worker exited ${code}`)),
    );
  });
  console.log(
    "OpenClaw SQLite initialized on the main thread and worker. File lock verified and released.",
  );
}
