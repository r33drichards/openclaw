// Run on the host after the isolated Wasmer gateway finishes starting.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { GatewayClient } from "../../packages/gateway-client/dist/index.mjs";

const origin = "http://127.0.0.1:18789";
const staged = new URL("./dist/", import.meta.url);
const get = async (url) => {
  const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(60000) });
  assert.equal(res.status, 200, `Unexpected response from ${url}`);
  return res;
};
const html = await (await get(origin + "/")).text();
assert.match(html, /data-openclaw-control-ui-build-id/);
assert.match(html, /<openclaw-app\b/);
const asset = /src="(?:\.\/|\/)(assets\/[\w.-]+\.js)"/.exec(html)?.[1];
assert.ok(asset, "Control UI entry point missing");
const source = await get(new URL(asset, origin));
const bytes = Buffer.from(await source.arrayBuffer());
assert.ok(
  bytes.equals(readFileSync(new URL("dist/control-ui/" + asset, staged))),
  "UI bundle mismatch",
);
console.log("Gateway served the staged Control UI bundle");

// Use a fresh identity for the test. Do not read or persist any host device tokens.
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const raw = publicKey.export({ format: "jwk" }).x;
const ready = Promise.withResolvers();
const end = Promise.withResolvers();
const runId = randomUUID();
const client = new GatewayClient({
  url: "ws://127.0.0.1:18789",
  token: readFileSync(new URL("wasmer/state/private-test-token", staged), "utf8").trim(),
  clientName: "cli",
  mode: "cli",
  role: "operator",
  scopes: ["operator.read", "operator.write"],
  deviceIdentity: {
    deviceId: createHash("sha256").update(Buffer.from(raw, "base64url")).digest("hex"),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }),
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }),
  },
  hostDeps: {
    publicKeyRawBase64UrlFromPem: () => raw,
    signDevicePayload: (pem, payload) =>
      sign(null, Buffer.from(payload), pem).toString("base64url"),
  },
  requestTimeoutMs: 90000,
  preauthHandshakeTimeoutMs: 45000,
  connectChallengeTimeoutMs: 25000,
  onHelloOk: ready.resolve,
  onConnectError: ready.reject,
  onEvent: ({ event, payload }) => {
    if (
      event === "chat" &&
      payload.runId === runId &&
      ["final", "error", "aborted"].includes(payload.state)
    ) {
      end.resolve(payload);
    }
  },
});
const timeout = AbortSignal.timeout(240000);
timeout.addEventListener("abort", () => end.resolve({ state: "timeout" }), { once: true });
try {
  client.start();
  const hello = await ready.promise;
  const list = await client.request("agents.list", {});
  assert.ok(
    list.agents.some(({ id }) => id === "main"),
    "Missing main agent",
  );
  console.log(`WebSocket protocol ${hello.protocol} authenticated and listed main`);
  if (process.argv.includes("--chat")) {
    const turn = await client.request("chat.send", {
      sessionKey: "agent:main:main",
      message: "Reply with just the word apricot.",
      idempotencyKey: runId,
    });
    assert.equal(turn.runId, runId);
    const reply = await end.promise;
    assert.equal(reply.state, "final", "No final chat event. Check the gateway log.");
    assert.equal(reply.message?.role, "assistant");
    const content = reply.message.content;
    const text =
      typeof content === "string"
        ? content
        : content
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join("");
    assert.match(text, /\bapricot\b/i);
    console.log("Received the requested assistant reply");
  }
} finally {
  client.stop();
}
