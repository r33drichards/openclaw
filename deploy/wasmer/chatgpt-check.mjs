import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { chatgptConfig } from "./chatgpt.mjs";

const extension =
  process.platform === "wasi"
    ? new URL("file:///app/dist/extensions/openai/")
    : new URL("../../dist/extensions/openai/", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("openclaw.plugin.json", extension), "utf8"));
const config = chatgptConfig();
const [providerId, modelId] = config.agents.defaults.model.primary.split("/");
const overlay = config.models.providers[providerId];
assert.equal(overlay.agentRuntime.id, "openclaw");
assert.equal(overlay.params.transport, "sse");
assert.equal(overlay.apiKey, undefined);
assert.equal(overlay.baseUrl, undefined);
assert.ok(manifest.modelCatalog.providers[providerId].models.some(({ id }) => id === modelId));

const { buildOpenAIProvider } = await import(new URL("openai-provider.js", extension));
const provider = buildOpenAIProvider();
const method = provider.auth.find(({ id }) => id === "oauth");
assert.ok(
  manifest.providerAuthChoices.some(
    (choice) =>
      choice.method === method.id &&
      choice.appGuidedAuth === "device-code" &&
      choice.choiceId === "openai",
  ),
);
assert.ok(provider.auth.some(({ id }) => id === "siwc"));

const events = [];
const issuer = "https://auth.openai.com";
const responses = [
  [
    "/api/accounts/deviceauth/usercode",
    { device_auth_id: "test-device", user_code: "TEST-ONLY", interval: 1 },
  ],
  ["/api/accounts/deviceauth/token", {}, 403],
  [
    "/api/accounts/deviceauth/token",
    { authorization_code: "test-exchange", code_verifier: "test-verifier" },
  ],
  ["/oauth/token", { refresh_token: "test-refresh" }],
  ["/oauth/token", { refresh_token: "test-renewed" }],
];
const realFetch = globalThis.fetch;
let profile;
globalThis.fetch = Object.assign(
  async (input, init) => {
    const [path, body, status = 200] = responses.shift();
    assert.equal(input, issuer + path);
    assert.equal(init.method, "POST");
    if (path === "/api/accounts/deviceauth/token") {
      assert.deepEqual(JSON.parse(init.body), {
        device_auth_id: "test-device",
        user_code: "TEST-ONLY",
      });
    }
    if (path === "/oauth/token") {
      const form = new URLSearchParams(init.body);
      if (responses.length) {
        assert.equal(form.get("grant_type"), "authorization_code");
        assert.equal(form.get("code"), "test-exchange");
        assert.equal(form.get("code_verifier"), "test-verifier");
        assert.equal(form.get("redirect_uri"), issuer + "/deviceauth/callback");
      } else {
        assert.equal(form.get("grant_type"), "refresh_token");
        assert.equal(form.get("refresh_token"), "test-refresh");
      }
      const payload = Buffer.from(
        JSON.stringify({
          "https://api.openai.com/auth": { chatgpt_account_id: "test-account" },
          exp: Math.floor(Date.now() / 1000) + 600,
        }),
      ).toString("base64url");
      body.access_token = `test.${payload}.test`;
      body.expires_in = 600;
    }
    return Response.json(body, { status });
  },
  { mock: {} },
);
try {
  const result = await method.run({
    isRemote: true,
    runtime: { log() {} },
    openUrl: async (url) => events.push(url),
    prompter: {
      progress: () => ({ update() {}, stop() {} }),
      deviceCode: async ({ code }) => events.push(code),
    },
  });
  assert.deepEqual(events, [issuer + "/codex/device", "TEST-ONLY"]);
  const { credential } = result.profiles[0];
  assert.equal(credential.provider, providerId);
  assert.equal(credential.type, "oauth");
  assert.equal(credential.refresh, "test-refresh");
  const renewed = await provider.refreshOAuth(credential);
  assert.equal(renewed.refresh, "test-renewed");
  profile = { profileId: result.profiles[0].profileId, credential: renewed };
  assert.equal(responses.length, 0);
  console.log("PASS bundled OpenAI provider with simulated device approval and token renewal");
} finally {
  globalThis.fetch = realFetch;
}

if (process.argv.includes("--store")) {
  assert.equal(process.platform, "wasi");
  const stateDir = "/edge-private";
  assert.equal(process.env.OPENCLAW_STATE_DIR, stateDir);
  for (const path of ["agents", "state", "openclaw.json"]) {
    assert.equal(existsSync(`${stateDir}/${path}`), false, "Start the test in an empty guest");
  }
  const agentDir = `${stateDir}/agents/main/agent`;
  mkdirSync(agentDir, { mode: 0o700, recursive: true });
  const { upsertAuthProfileWithLockOrThrow } =
    await import("/app/dist/plugin-sdk/provider-auth-api-key.js");
  const { ensureAuthProfileStoreAsync } = await import("/app/dist/plugin-sdk/provider-auth.js");
  await upsertAuthProfileWithLockOrThrow({ stateDir, agentDir, ...profile });
  const store = await ensureAuthProfileStoreAsync(agentDir);
  assert.equal(store.profiles[profile.profileId]?.refresh, "test-renewed");
  console.log("PASS saved and reloaded the synthetic profile in the isolated guest");
}
