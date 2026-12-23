import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parse } from "yaml";

const here = fileURLToPath(new URL("./", import.meta.url));
const project = join(here, "dist-edge");
const config = parse(readFileSync(join(here, "app.yaml"), "utf8"));
const app = config.owner + "/" + config.name;
const {
  values: { privateDir },
} = parseArgs({ options: { privateDir: { type: "string" } } });
const checkout = realpathSync(resolve(here, "../.."));
function inCheckout(path) {
  return path === checkout || path.startsWith(checkout + sep);
}
if (!privateDir || inCheckout(resolve(privateDir))) {
  throw new Error("Provide --privateDir outside the checkout for local recovery keys");
}
const directory = resolve(privateDir);
mkdirSync(directory, { mode: 0o700, recursive: true });
const info = lstatSync(directory);
if (
  !info.isDirectory() ||
  inCheckout(realpathSync(directory)) ||
  (info.mode & 0o077) !== 0 ||
  info.uid !== process.getuid()
) {
  throw new Error("Expected an owner-only directory");
}
for (const name of ["wasmer.toml", "app/wasmer/edge.mjs", "app/dist/control-ui/index.html"]) {
  if (!lstatSync(join(project, name)).isFile()) {
    throw new Error("Missing " + name);
  }
}
function wasmer(args) {
  const result = spawnSync("wasmer", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 1200000,
  });
  if (result.error || result.status !== 0) {
    // Wasmer diagnostics may contain auth headers, signed URLs or secret values.
    throw new Error(
      "Wasmer " +
        args.slice(0, 2).join(" ") +
        " failed. Verify access to " +
        app +
        " and reconcile remote state before retrying. Exit " +
        result.status,
    );
  }
  return result.stdout;
}
const current = JSON.parse(wasmer(["app", "get", app, "--format", "json"]));
if (current.name !== config.name || current.url !== config.env.OPENCLAW_EDGE_ORIGIN) {
  throw new Error("Unexpected Wasmer application or origin");
}
const list = JSON.parse(
  wasmer(["app", "secret", "list", "--non-interactive", "--app", app, "--format", "json"]),
);
if (!Array.isArray(list) || !list.every((item) => typeof item.name === "string")) {
  throw new Error("Unexpected Wasmer secret metadata");
}
const keys = ["OPENCLAW_EDGE_STATE_KEY", "OPENCLAW_EDGE_PAIRING_KEY", "OPENCLAW_GATEWAY_TOKEN"];
const existing = new Set(list.map((item) => item.name));
const missing = keys.filter((name) => !existing.has(name));
if (missing.length) {
  const secrets = {};
  for (const name of missing) {
    const path = join(directory, name);
    if (!existsSync(path)) {
      writeFileSync(path, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
    }
    const st = lstatSync(path);
    if (!st.isFile() || (st.mode & 0o077) !== 0 || st.uid !== process.getuid()) {
      throw new Error("Unexpected key file");
    }
    const value = readFileSync(path, "utf8").trim();
    if (!/^[a-f0-9]{64}$/u.test(value)) {
      throw new Error("Invalid local key");
    }
    secrets[name] = value;
  }
  const path = join(directory, "create-" + randomBytes(8).toString("hex") + ".json");
  writeFileSync(path, JSON.stringify(secrets), { flag: "wx", mode: 0o600 });
  try {
    wasmer(["app", "secret", "create", "--non-interactive", "--app", app, "--from-file", path]);
  } finally {
    unlinkSync(path);
  }
  console.log(
    "Stored new Wasmer secrets. Preserve the private directory and back up its state key.",
  );
}
copyFileSync(join(here, "app.yaml"), join(project, "app.yaml"));
const version = JSON.parse(
  wasmer([
    "app",
    "deploy",
    "--dir",
    project,
    "--non-interactive",
    "--no-default",
    "--no-wait",
    "--no-persist-id",
    "--format",
    "json",
  ]),
);
if (!/^dav_[a-zA-Z0-9]+$/u.test(version.id)) {
  throw new Error("Verify the new app version in Wasmer");
}
console.log(
  JSON.stringify({
    app,
    previous: current.active_version?.id,
    staged: version.id,
    origin: current.url,
  }),
);
