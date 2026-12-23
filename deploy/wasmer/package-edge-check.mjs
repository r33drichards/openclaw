import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { gzipSync, gunzipSync } from "node:zlib";

const require = createRequire("/app/package.json");
assert.equal(process.platform, "wasi");
assert.equal(process.execPath, "/bin/edge");
const version = execFileSync(process.execPath, ["--version"], {
  encoding: "utf8",
  env: { EDGE_WASIX_PRIVATE_FS: "child" },
  timeout: 30000,
});
assert.equal(version.trim(), process.version);
const payload = Buffer.from("snapshot".repeat(32768));
assert.deepEqual(gunzipSync(gzipSync(payload)), payload);
console.log("Packaged Edge.js", process.version, "child process and compression passed");
for (const path of ["/app/wasmer/state", "/app/.env", "/app/node_modules/.pnpm"]) {
  assert.equal(existsSync(path), false, `Unexpected development files in ${path}`);
}
for (const path of [
  "/app/openclaw.mjs",
  "/app/wasmer/edge.mjs",
  "/app/wasmer/edge-store.mjs",
  "/app/wasmer/edge-front.mjs",
  "/app/wasmer/chatgpt.mjs",
]) {
  assert.ok(existsSync(path), `Missing entrypoint file ${path}`);
}
assert.match(readFileSync("/app/dist/control-ui/index.html", "utf8"), /<openclaw-app\b/);
const db = new DatabaseSync("/edge-private/probe.sqlite");
assert.equal(db.prepare("SELECT 42 AS x").get().x, 42);
db.close();
for (const specifier of [
  "pg",
  "openai",
  "@openclaw/ai",
  "undici",
  "ws",
  "/app/dist/extensions/openai/openai-chatgpt-device-code.js",
  "/app/dist/extensions/openai/index.js",
]) {
  const path = require.resolve(specifier);
  assert.ok(path.startsWith("/app/"));
  console.log("loading", specifier);
  const module = await import(path);
  assert.ok(Object.keys(module).length > 0);
}
console.log("Control UI, SQLite and runtime imports passed");
