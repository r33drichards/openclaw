import "./runtime.mjs";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isMainThread } from "node:worker_threads";
import { privateFs, stateDir } from "./state.mjs";

if (!privateFs) {
  throw new Error("The gateway experiment requires EDGE_WASIX_PRIVATE_FS=1");
}

const configPath = `${stateDir}/openclaw.json`;
if (isMainThread) {
  writeFileSync(`${stateDir}/wasix-boot-id`, randomUUID(), { mode: 0o600, flag: "wx" });
}
const tmpDir = `${stateDir}/tmp`;
mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
mkdirSync(`${tmpDir}/openclaw-${process.getuid()}`, { recursive: true, mode: 0o700 });
Object.assign(process.env, {
  HOME: stateDir,
  TMPDIR: tmpDir,
  OPENCLAW_INTERNAL_WORKER_TMPDIR: tmpDir,
  OPENCLAW_HOME: stateDir,
  OPENCLAW_CONFIG_PATH: configPath,
  OPENCLAW_NO_RESPAWN: "1",
  NODE_DISABLE_COMPILE_CACHE: "1",
  OPENCLAW_SKIP_CHANNELS: "1",
  OPENCLAW_SKIP_CRON: "1",
  OPENCLAW_DISABLE_BONJOUR: "1",
  CHOKIDAR_USEPOLLING: "1",
  CHOKIDAR_INTERVAL: "2000",
});

if (isMainThread && process.env.OPENCLAW_WASMER_EDGE !== "1" && !existsSync(configPath)) {
  const token = readFileSync(new URL("./state/private-test-token", import.meta.url), "utf8").trim();
  if (token.length < 32 || /\s/u.test(token)) {
    throw new Error("Provide a random private test token of at least 32 characters");
  }
  const config = {
    gateway: { mode: "local", bind: "loopback", port: 18789, auth: { mode: "token", token } },
    discovery: { mdns: { mode: "off" } },
    update: { checkOnStart: false },
    tools: { profile: "minimal" },
    agents: {
      entries: { main: {} },
      defaults: {
        workspace: `${stateDir}/workspace`,
        skipBootstrap: true,
        thinkingDefault: "off",
        model: { primary: "local/local", fallbacks: [] },
      },
    },
    models: {
      mode: "replace",
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:19191/v1",
          api: "openai-completions",
          apiKey: "local",
          models: [
            { id: "local", name: "Local", input: ["text"], contextWindow: 32768, maxTokens: 512 },
          ],
        },
      },
    },
  };
  writeFileSync(configPath, JSON.stringify(config), { flag: "wx", mode: 0o600 });
}
