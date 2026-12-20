import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { on, once } from "node:events";
import { createServer } from "node:http";
import { json } from "node:stream/consumers";
import test from "node:test";

const host = "127.0.0.1";
const scopes = ["operator.read", "operator.write"];
const sessionKey = "agent:main:main";

async function listen(server) {
  server.listen(0, host);
  await once(server, "listening");
  return server.address().port;
}

async function startGateway(t, token, modelPort) {
  const reservation = createServer();
  const port = await listen(reservation);
  await reservation[Symbol.asyncDispose]();
  const args = [
    "run",
    "--net",
    "--env",
    `PORT=${port}`,
    "--env",
    `OPENCLAW_GATEWAY_TOKEN=${token}`,
    ...(modelPort ? ["--env", `OPENCLAW_LOCAL_MODEL_PORT=${modelPort}`] : []),
    process.env.WASM || "target/gateway.webc",
  ];
  const child = spawn("wasmer", args, { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => child.kill());
  const signal = AbortSignal.timeout(60_000);
  const [result] = await Promise.race([
    once(child.stdout, "data", { signal }),
    once(child, "exit"),
  ]);
  assert.ok(Buffer.isBuffer(result), `Wasmer exited during startup (${result})`);
  const address = `${host}:${port}`;
  const health = await fetch(`http://${address}/health`, { signal });
  assert.equal(await health.text(), "ok");
  return `ws://${address}/`;
}

async function connect(t, url, token, requested = scopes) {
  const ws = new WebSocket(url);
  t.after(() => ws.close());
  const frames = on(ws, "message", { signal: AbortSignal.timeout(15_000), close: ["close"] });
  async function receive() {
    for (;;) {
      const { value, done } = await frames.next();
      assert.ok(!done, "WebSocket closed before expected frame");
      const frame = JSON.parse(value[0].data);
      if (frame.event !== "tick") {
        return frame;
      }
    }
  }
  async function request(method, params) {
    const id = randomUUID();
    ws.send(JSON.stringify({ type: "req", id, method, params }));
    const result = await receive();
    assert.equal(result.type, "res");
    assert.equal(result.id, id);
    return result;
  }
  const challenge = await receive();
  assert.equal(challenge.event, "connect.challenge");
  assert.ok(challenge.payload.nonce);
  const hello = await request("connect", {
    minProtocol: 4,
    maxProtocol: 4,
    role: "operator",
    scopes: requested,
    client: { id: "gateway-client", mode: "backend", version: "1", platform: process.platform },
    auth: { token },
  });
  return { hello, request, receive };
}

test("Wasmer gateway authorizes a conversation and commits successful turns once", async (t) => {
  const calls = [];
  const fixture = createServer(async (req, res) => {
    const body = await json(req);
    calls.push({ path: req.url, messages: body.messages });
    if (calls.length === 2) {
      res.writeHead(503).end("temporary failure");
      return;
    }
    const content = calls.length === 1 ? "Saved." : "Mango";
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }));
  });
  t.after(() => fixture.close());
  const token = randomUUID();
  const url = await startGateway(t, token, await listen(fixture));
  assert.equal((await connect(t, url, randomUUID())).hello.ok, false);
  assert.equal((await connect(t, url, token, ["operator.read"])).hello.ok, false);
  const { hello, request, receive } = await connect(t, url, token);
  assert.equal(hello.ok, true);
  assert.equal(hello.payload.type, "hello-ok");
  assert.equal(hello.payload.protocol, 4);
  assert.deepEqual(hello.payload.auth.scopes, scopes);

  async function turn(params, status = "started") {
    const ack = await request("chat.send", params);
    const runId = params.idempotencyKey;
    assert.equal(ack.ok, true);
    assert.deepEqual(ack.payload, { runId, status });
    const { event, payload } = await receive();
    assert.equal(event, "chat");
    assert.equal(payload.sessionKey, sessionKey);
    assert.equal(payload.runId, runId);
    return payload;
  }

  const first = { sessionKey, idempotencyKey: randomUUID(), message: "Remember Mango." };
  const second = { sessionKey, idempotencyKey: randomUUID(), message: "Which fruit?" };
  const reply = await turn(first);
  assert.equal(reply.state, "final");
  assert.equal(reply.message.content[0].text, "Saved.");
  assert.deepEqual(await turn(first, "ok"), reply);
  assert.equal((await request("chat.send", { ...first, message: "Changed." })).ok, false);
  assert.equal(calls.length, 1);
  const secondSocket = await connect(t, url, token);
  assert.equal((await secondSocket.request("account.login.start", {})).ok, false);
  assert.equal((await turn(second)).state, "error");
  const recovered = await turn(second);
  assert.equal(recovered.state, "final");
  assert.equal(recovered.message.content[0].text, "Mango");
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[1], calls[2]);
  assert.equal(calls[2].path, "/v1/chat/completions");
  assert.deepEqual(calls[2].messages.slice(1), [
    { role: "user", content: first.message },
    { role: "assistant", content: "Saved." },
    { role: "user", content: second.message },
  ]);
});

test("ChatGPT mode protects model calls until sign-in", async (t) => {
  const token = randomUUID();
  const url = await startGateway(t, token);
  const page = await fetch(new URL("/chat", url.replace("ws:", "http:")));
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("cache-control"), "no-store");
  const html = await page.text();
  assert.match(html, /Sign in with ChatGPT/u);
  assert.equal(html.includes(token), false);
  const { hello, request } = await connect(t, url, token);
  assert.ok(hello.payload.features.methods.includes("account.login.start"));
  const reply = await request("chat.send", {
    sessionKey,
    idempotencyKey: randomUUID(),
    message: "Hello",
  });
  assert.equal(reply.ok, false);
  assert.match(reply.error.message, /Sign in with ChatGPT/u);
});
