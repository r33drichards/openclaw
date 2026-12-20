import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isMainThread, Worker } from "node:worker_threads";
import { acquireFileLockSync } from "@openclaw/fs-safe/file-lock";

const dist = new URL("../dist/", import.meta.url);
const chunks = readdirSync(dist).filter((name) =>
  /^sqlite-runtime-initialize-[\w-]+\.mjs$/.test(name),
);
assert.equal(chunks.length, 1, "Run pnpm build:runtime in a clean checkout first");
const { initializeSqliteRuntime } = await import(new URL(chunks[0], dist).href);
await initializeSqliteRuntime();

if (isMainThread) {
  const target = fileURLToPath(new URL(`./state/${randomUUID()}`, import.meta.url));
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
