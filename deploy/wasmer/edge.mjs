import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import JSON5 from "json5";
import { chatgptConfig } from "./chatgpt.mjs";
import { createFront } from "./edge-front.mjs";
import { openStore } from "./edge-store.mjs";
import { stateDir, privateFs } from "./state.mjs";

function required(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error("Missing " + name);
  }
  return value;
}
function secret(name) {
  const value = required(name);
  if (!/^[a-f0-9]{64}$/.test(value)) {
    throw new Error("Expected random 32-byte hex for " + name);
  }
  delete process.env[name];
  return value;
}

async function launch() {
  if (!privateFs || required("OPENCLAW_WASMER_EDGE") !== "1") {
    throw new Error("Missing WASIX private runtime");
  }
  const origin = required("OPENCLAW_EDGE_ORIGIN");
  const url = new URL(origin);
  if (url.protocol !== "https:" || origin !== url.origin) {
    throw new Error("Set the exact HTTPS origin");
  }
  const ownerKey = secret("OPENCLAW_EDGE_PAIRING_KEY");
  const key = secret("OPENCLAW_EDGE_STATE_KEY");
  const token = required("OPENCLAW_GATEWAY_TOKEN");
  if (token.length < 40 || /\s/.test(token) || new Set([key, ownerKey, token]).size !== 3) {
    throw new Error("Expected three independent secrets");
  }
  const port = 18789;
  const { server, setReady } = createFront({
    origin,
    root: stateDir,
    port,
    ownerKey,
    checkpoint: () => store.checkpoint(),
  });
  server.listen(Number(required("PORT")), "0.0.0.0");
  await once(server, "listening");
  console.log("Edge listener started");
  function lost() {
    setReady(false);
    console.error("Gateway storage disconnected, stopping");
    process.exit(1);
  }
  const host = required("DB_HOST");
  const connection = {
    host,
    port: Number(required("DB_PORT")),
    database: required("DB_NAME"),
    user: required("DB_USERNAME"),
    password: required("DB_PASSWORD"),
    ssl: process.env.DB_CA
      ? { ca: process.env.DB_CA, rejectUnauthorized: true }
      : { rejectUnauthorized: !host.startsWith("psql.fr-roub1.") },
    enableChannelBinding: true,
  };
  delete process.env.DB_PASSWORD;
  const store = await openStore({
    root: stateDir,
    key: Buffer.from(key, "hex"),
    connection,
    onLost: lost,
  });
  console.log("Gateway obtained exclusive storage");
  const configPath = stateDir + "/openclaw.json";
  if (!existsSync(configPath)) {
    const { models, agents } = chatgptConfig();
    const config = {
      gateway: {
        mode: "local",
        bind: "loopback",
        port,
        auth: { mode: "token" },
        trustedProxies: ["127.0.0.1"],
        controlUi: { allowedOrigins: [origin] },
      },
      discovery: { mdns: { mode: "off" } },
      update: { checkOnStart: false },
      tools: { profile: "minimal" },
      plugins: { entries: { acpx: { enabled: false } } },
      agents: {
        entries: { main: {} },
        defaults: { workspace: stateDir + "/workspace", skipBootstrap: true, ...agents.defaults },
      },
      models,
    };
    writeFileSync(configPath, JSON.stringify(config), { mode: 0o600, flag: "wx" });
  } else {
    const config = JSON5.parse(readFileSync(configPath, "utf8"));
    if (!config.gateway?.trustedProxies) {
      config.gateway ??= {};
      config.gateway.trustedProxies = ["127.0.0.1"];
      writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
    }
  }
  let checking = false;
  let failures = 0;
  let serving = false;
  async function poll() {
    if (checking) {
      return;
    }
    checking = true;
    try {
      const res = await fetch("http://127.0.0.1:" + port + "/ready", {
        signal: AbortSignal.timeout(5000),
      }).catch(() => null);
      await res?.arrayBuffer();
      if (!res?.ok) {
        setReady(false);
        return;
      }
      await store.checkpoint();
      if (!serving) {
        console.log("Edge gateway ready with storage");
      }
      setReady(true);
      serving = true;
      failures = 0;
    } catch {
      if (++failures >= 3) {
        lost();
      }
      console.warn("Checkpoint deferred");
    } finally {
      checking = false;
    }
  }
  setInterval(() => void poll(), 5000).unref();
  process.argv = [
    process.execPath,
    "/app/openclaw.mjs",
    "gateway",
    "run",
    "--bind",
    "loopback",
    "--port",
    String(port),
  ];
  await import("../openclaw.mjs");
}
try {
  await launch();
} catch (error) {
  console.error("Edge gateway startup failed", error.name, error.code ?? "");
  process.exit(1);
}
