import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { promisify } from "node:util";

const run = promisify(execFile);
accessSync(process.execPath, constants.X_OK);
assert.ok(existsSync("/edge-private/openclaw.json"));

// Match the gateway's viability probe, which clears NODE_OPTIONS.
const version = await run(process.execPath, ["--version"], {
  env: { ...process.env, NODE_OPTIONS: undefined },
  timeout: 15000,
});
assert.equal(version.stdout.trim(), process.version);

// The guest filesystem is shared between WASIX processes. Child processes
// must start without adopting or replacing their parent's private files.
const child = await run(
  process.execPath,
  [
    "-e",
    `
  const assert = require("node:assert/strict");
  const fs = require("node:fs");
  assert.throws(() => fs.readFileSync("/edge-private/openclaw.json"), { code: "ENOENT" });
  assert.throws(() => fs.writeFileSync("/edge-private/child-file", "child"));
  process.stdout.write("done");
`,
  ],
  { timeout: 15000 },
);
assert.equal(child.stdout, "done");
assert.ok(existsSync("/edge-private/openclaw.json"));
assert.equal(existsSync("/edge-private/child-file"), false);
console.log("PASS packaged child process, version and private file checks");
