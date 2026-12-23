import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const keys = ["OPENCLAW_EDGE_STATE_KEY", "OPENCLAW_EDGE_PAIRING_KEY", "OPENCLAW_GATEWAY_TOKEN"];

function release(t, list, failCreate = false) {
  const root = mkdtempSync(join(tmpdir(), "edge-release-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const here = join(root, "repo/deploy/wasmer");
  const project = join(here, "dist-edge");
  const privateDir = join(root, "keys");
  for (const file of ["wasmer.toml", "app/wasmer/edge.mjs", "app/dist/control-ui/index.html"]) {
    const path = join(project, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "");
  }
  mkdirSync(join(here, "node_modules"));
  symlinkSync(
    dirname(fileURLToPath(import.meta.resolve("yaml/package.json"))),
    join(here, "node_modules/yaml"),
  );
  copyFileSync(new URL("./edge-release.mjs", import.meta.url), join(here, "edge-release.mjs"));
  writeFileSync(
    join(here, "app.yaml"),
    "owner: owner\nname: demo\nenv:\n  OPENCLAW_EDGE_ORIGIN: https://demo.invalid\n",
  );
  // Restrict PATH to this fixture so even a missing fake cannot reach a real account.
  writeFileSync(
    join(root, "wasmer"),
    `#!/bin/sh
set -eu
case "$*" in
  "app get owner/demo --format json")
    echo '{"name":"demo","url":"https://demo.invalid","active_version":{"id":"dav_old"}}' ;;
  "app secret list --non-interactive --app owner/demo --format json")
    printf '%s\\n' "$LIST" ;;
  "app secret create --non-interactive --app owner/demo --from-file $HOME/keys/create-"*.env)
    while IFS= read -r line; do printf '%s\\n' "$line"; done < "$8" > "$HOME/upload"
    if [ "$FAIL" = yes ]; then echo "private diagnostic" >&2; exit 1; fi ;;
  "app deploy --dir $HOME/repo/deploy/wasmer/dist-edge --non-interactive --no-default --no-wait --no-persist-id --format json")
    echo '{"id":"dav_new"}' ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o700 },
  );
  const result = spawnSync(process.execPath, ["edge-release.mjs", "--privateDir", privateDir], {
    cwd: here,
    env: { PATH: root, HOME: root, LIST: list, FAIL: failCreate ? "yes" : "no" },
    encoding: "utf8",
  });
  return { root, privateDir, result };
}

test("stages a version with dotenv secrets when Wasmer lists no keys", (t) => {
  const { root, privateDir, result } = release(t, "[]");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readdirSync(privateDir).toSorted(), keys.toSorted());
  const upload = readFileSync(join(root, "upload"), "utf8");
  for (const key of keys) {
    const path = join(privateDir, key);
    const value = readFileSync(path, "utf8");
    assert.match(value, /^[a-f0-9]{64}$/u);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.ok(upload.split("\n").includes(key + "=" + value));
    assert.ok(!result.stdout.includes(value));
  }
  assert.deepEqual(JSON.parse(result.stdout.trim().split("\n").at(-1)), {
    app: "owner/demo",
    previous: "dav_old",
    staged: "dav_new",
    origin: "https://demo.invalid",
  });
});

test("a failed create preserves only missing recovery keys and suppresses CLI diagnostics", (t) => {
  const { root, privateDir, result } = release(t, JSON.stringify([{ name: keys[0] }]), true);
  assert.equal(result.status, 1);
  assert.ok(!readFileSync(join(root, "upload"), "utf8").includes(keys[0]));
  assert.match(result.stderr, /Wasmer app secret failed/);
  assert.doesNotMatch(result.stderr, /private diagnostic/);
  assert.deepEqual(readdirSync(privateDir).toSorted(), keys.slice(1).toSorted());
});

test("invalid secret metadata cannot trigger key creation or leak CLI output", (t) => {
  const { privateDir, result } = release(t, "private diagnostic");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unexpected Wasmer JSON response/);
  assert.doesNotMatch(result.stderr, /private diagnostic/);
  assert.deepEqual(readdirSync(privateDir), []);
});
