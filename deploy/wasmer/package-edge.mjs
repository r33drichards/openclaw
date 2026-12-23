import {
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { dirname, join, relative, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const buildRoot = join(here, "../..", "dist");
const source = join(here, "dist");
const target = join(here, "dist-edge");
const app = join(target, "app");
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const bytes = { files: 0, size: 0 };
function within(parent, child) {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== ".." && !path.startsWith("../");
}

function copy(from, to) {
  const stat = lstatSync(from);
  if (!stat.isFile() || !within(target, to)) {
    throw new Error(`Invalid package file: ${from}`);
  }
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to, constants.COPYFILE_EXCL);
  bytes.files++;
  bytes.size += stat.size;
}

const excluded =
  /^(?:node_modules|\.git|\.bin|\.cache|\.source-module-urls|\.npmrc|\.env(?:\..*)?|private-test-token|__tests__|__fixtures__|tests?|examples?|benchmarks?)$|\.(?:[cm]?ts|tsx|map|tsbuildinfo|node|exe|dylib|so|dll|pfx|key|pem|crt|sqlite(?:3)?|db|log|br|gz)$/iu;
function copyTree(from, to, filter = (name) => !excluded.test(name)) {
  if (!lstatSync(from).isDirectory()) {
    throw new Error(`Expected directory: ${from}`);
  }
  for (const item of readdirSync(from, { withFileTypes: true })) {
    if (!filter(item.name)) {
      continue;
    }
    const input = join(from, item.name);
    const output = join(to, item.name);
    if (item.isDirectory()) {
      copyTree(input, output, filter);
    } else {
      copy(input, output);
    }
  }
}

function findPackage(from, name) {
  for (let dir = from; within(source, dir); dir = dirname(dir)) {
    const dirName = join(dir, "node_modules", name);
    if (existsSync(join(dirName, "package.json"))) {
      const found = realpathSync(dirName);
      if (!within(source, found)) {
        throw new Error(`Dependency outside stage: ${name}`);
      }
      return found;
    }
  }
  return undefined;
}

function stageDependencies() {
  const pending = [{ from: source, to: app }];
  const installed = new Map();
  // The Models panel imports Codex setup metadata even when the agent
  // runs in OpenClaw. It needs the config parser, not a native CLI binary.
  for (const name of ["openai", "memory-core", "deep-research", "codex"]) {
    pending.push({
      from: join(source, "extensions", name),
      to: join(app, "dist/extensions", name),
    });
  }

  for (const { from, to } of pending) {
    const pkg = readJson(join(from, "package.json"));
    const names = new Set([
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.peerDependencies ?? {}),
    ]);
    for (const name of names) {
      if (name.startsWith("@types/") || name === "openclaw" || name === "@openclaw/plugin-sdk") {
        continue;
      }
      if (!/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/u.test(name)) {
        throw new Error(`Invalid dependency name: ${name}`);
      }
      const dep = findPackage(from, name);
      if (!dep) {
        if (pkg.peerDependenciesMeta?.[name]?.optional || pkg.optionalDependencies?.[name]) {
          continue;
        }
        throw new Error(`Missing ${name} for ${from}`);
      }
      const root = join(app, "node_modules", name);
      let dest = root;
      if (installed.has(root)) {
        let parent = to;
        while (!installed.has(join(parent, "node_modules", name))) {
          parent = dirname(parent);
        }
        if (installed.get(join(parent, "node_modules", name)) === dep) {
          continue;
        }
        dest = join(to, "node_modules", name);
        if (installed.has(dest)) {
          throw new Error(`Conflicting runtime dependency: ${name}`);
        }
      }
      installed.set(dest, dep);
      if (within(join(source, "packages"), dep)) {
        copy(join(dep, "package.json"), join(dest, "package.json"));
        copyTree(join(dep, "dist"), join(dest, "dist"));
        if (existsSync(join(dep, "LICENSE"))) {
          copy(join(dep, "LICENSE"), join(dest, "LICENSE"));
        }
      } else {
        copyTree(
          dep,
          dest,
          (entry) => !excluded.test(entry) && !(name === "esbuild" && entry === "esbuild"),
        );
      }
      pending.push({ from: dep, to: dest });
    }
  }
  console.log(`Staged ${installed.size} production dependencies`);
}

function stageApp() {
  if (existsSync(app)) {
    throw new Error("Move dist-edge/app aside before staging a fresh production build");
  }
  const { buildId } = readJson(join(buildRoot, "build-info.json"));
  const index = readFileSync(join(buildRoot, "control-ui/index.html"), "utf8");
  if (!buildId || !index.includes(`data-openclaw-control-ui-build-id="${buildId}-`)) {
    throw new Error("Build the gateway and Control UI together before staging");
  }
  const pkg = readJson(join(source, "package.json"));
  for (const name of [
    "package.json",
    ...pkg.files.filter((entry) => /^[\w.-]+\.mjs$/u.test(entry)),
  ]) {
    copy(join(source, name), join(app, name));
  }
  for (const name of ["LICENSE", "THIRD_PARTY_NOTICES.md"]) {
    copy(join(here, "../..", name), join(app, name));
  }
  stageDependencies();
  copyTree(buildRoot, join(app, "dist"));
  for (const name of [
    "gateway",
    "gateway-state",
    "install",
    "runtime",
    "state",
    "sqlite",
    "sqlite-reader",
    "chatgpt",
    "edge",
    "edge-store",
    "edge-front",
  ]) {
    const file = `${name}.mjs`;
    copy(join(here, file), join(app, "wasmer", file));
  }
  for (const name of ["sqlite.wasm", "worker-native-port.mjs", "worker-task-native-sections.mjs"]) {
    copy(join(source, "wasmer", name), join(app, "wasmer", name));
  }
  const wasmUtil = "wasmer/node_modules/@tybys/wasm-util";
  copyTree(join(source, wasmUtil), join(app, wasmUtil));
}

function stageRuntime() {
  for (const name of [
    "edgejs.wasm",
    "node-lib",
    "icu",
    "ssl-certs",
    "etc",
    "licenses",
    "wasmer.toml",
  ]) {
    if (lstatSync(join(target, name), { throwIfNoEntry: false })) {
      throw new Error(`Move dist-edge/${name} aside before staging a fresh runtime`);
    }
  }
  const runtime = join(here, "dist-edgejs");
  const vendor = join(here, "vendor/edgejs");
  const build = join(runtime, "build-quickjs-wasix");
  copy(join(build, "edgejs.wasm"), join(target, "edgejs.wasm"));
  const all = (name) => name !== ".git";
  for (const name of ["node-lib", "icu"]) {
    copyTree(join(build, name), join(target, name), all);
  }
  copyTree(join(runtime, "ssl-certs"), join(target, "ssl-certs"), all);
  copyTree(join(vendor, "quickjs-wasm/etc"), join(target, "etc"), all);
  for (const name of ["LICENSE", "LICENSE.node"]) {
    copy(join(vendor, name), join(target, "licenses", name));
  }
  copy(
    join(runtime, "napi/quickjs/deps/quickjs/LICENSE"),
    join(target, "licenses/LICENSE.quickjs"),
  );
  copy(join(here, "package-edge.toml"), join(target, "wasmer.toml"));
}

const mode = process.argv[2] ?? "all";
if (!["all", "app", "runtime"].includes(mode)) {
  throw new Error("Usage: node package-edge.mjs [all|app|runtime]");
}
if (existsSync(target) && !lstatSync(target).isDirectory()) {
  throw new Error("dist-edge must be a real directory");
}
if (mode !== "runtime") {
  stageApp();
}
if (mode !== "app") {
  stageRuntime();
}
console.log(`Staged ${bytes.files} files (${(bytes.size / 1e6).toFixed(1)} MB) in ${target}`);
