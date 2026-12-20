# OpenClaw text gateway on Wasmer

This experimental Rust gateway runs inside one WASIX module. Open the built-in chat page, sign in with ChatGPT, and send follow-up messages on the same WebSocket. Inference runs at the provider.

The gateway implements a small subset of [OpenClaw's protocol](../../docs/gateway/protocol.md). It uses the [Rust client's version generator](../openclaw-gateway-client/build.rs) and a separate Cargo workspace, following the [Codex WASIX server](https://github.com/r33drichards/codex/tree/eb62eceef844a793a63196e016f7a8cc434d9829/codex-rs/app-server/wasix). It runs independently of the Node gateway. There is no SQLite, tool execution, device pairing, channel adapter, background job or persistent history.

## Build and test

Run from this directory in the checkout. Use Rust stable with the WASIX Rust 1.97 toolchain linked as `wasix`, cargo-wasix 0.1.28, WASI SDK 35, Binaryen 123, Wasmer 7.6.0 and Node 24. The [Codex toolchain installer](https://github.com/r33drichards/codex/blob/eb62eceef844a793a63196e016f7a8cc434d9829/.github/scripts/install-wasix.sh) lists the Linux archives and checksums. This crate uses the WASIX registry overlay in `.cargo/config.toml`.

```bash
export WASI_SDK=/absolute/path/to/wasi-sdk
export PATH="$WASI_SDK/bin:$PATH"
export CFLAGS_wasm32_wasmer_wasi="--target=wasm32-wasip1-threads -matomics -mbulk-memory"
export WASM_OPT="$(command -v wasm-opt)"
cargo wasix test --release --locked
cargo wasix build --release --locked
wasmer validate target/wasm32-wasmer-wasi/release/openclaw-gateway-wasix.wasm
wasmer package build -o target/gateway.webc
node --test gateway.test.mjs
```

Use a fresh output filename for a subsequent package build. Set `WASM` to that filename when running the Node test. The test starts Wasmer and a loopback model fixture. It needs no accounts or API keys.

## Run a conversation

Generate a dedicated gateway token in a private terminal. Keep the token separate from your Wasmer deployment credentials.

```bash
umask 077
printf 'OPENCLAW_GATEWAY_TOKEN=%s\n' "$(openssl rand -hex 32)" > .env
wasmer run --net --env-file .env target/gateway.webc
```

1. Open <http://127.0.0.1:18789/chat> and enter the token value from `.env`.
2. Select **Get a device code**. Keep this tab open. Open the sign-in link and enter the displayed code only at <https://auth.openai.com/codex/device>. Approve only your own request. See [Codex authentication](https://developers.openai.com/codex/auth/) for device-code availability.
3. Send “Remember that my parrot is called Mango.” Then ask “What is my parrot called?”.
4. Disconnect to discard this socket's conversation and login. Reconnect and sign in again if the session expires or Edge restarts.

ChatGPT uses the [OpenClaw Codex device flow](../../extensions/openai/openai-chatgpt-device-code.ts). The WebSocket carries the short-lived verification code to the browser. The gateway keeps the OAuth access token in memory only for that connection. It discards the refresh token and never returns either token to the client. Use only a deployment you control. Account and workspace eligibility apply. The default `OPENAI_MODEL` is `gpt-5.5`. Choose an available standard Codex Responses model. Responses Lite models and alternate workspace backends are outside this prototype.

For local inference, run an OpenAI-compatible server on loopback, then add `--env OPENCLAW_LOCAL_MODEL_PORT=19191 --env OPENAI_MODEL=local` before the WebC path. Adjust the port and model for your server. This selects `http://127.0.0.1:19191/v1/chat/completions` and disables ChatGPT login. No credentials go to the local model.

On managed networks that require a trusted HTTPS proxy, pass `OPENCLAW_HTTPS_PROXY` explicitly and, if needed, its public root certificate as `OPENCLAW_PROXY_CA_PEM`. A TLS-inspecting proxy can read authorization traffic and messages. Leave both unset on Edge.

## Deploy a new Wasmer Edge app

Choose a unique app name in `app.yaml`. Run `wasmer deploy --no-wait` after building the module and signing in to Wasmer. The first deploy reserves the app. The gateway refuses to start without its token.

In the Wasmer dashboard, open the new app's **Environment Variables** tab. Add `OPENCLAW_GATEWAY_TOKEN` as a **sensitive** value using a fresh token from a password manager. Save a private copy for the chat page, then select **Save and redeploy**. See [Wasmer app secrets](https://docs.wasmer.io/edge/learn/secrets). Avoid passing this token through `wasmer deploy --env-file`, which copies values into the deployment configuration.

Check `https://YOUR-APP.wasmer.app/health` for `ok`, then open `https://YOUR-APP.wasmer.app/chat`. Keep all credentials out of the manifest and deployment URL. The public health endpoint does not test model access.

## WebSocket contract

- Connect at `/` using WSS outside loopback. Wait for `connect.challenge`, then send a protocol v4 `connect` with `auth.token`, role `operator`, and both `operator.read` and `operator.write` scopes.
- If advertised in `hello-ok`, call the gateway extension `account.login.start` with empty parameters. Wait for `account.login.completed` with the same `loginId` and `success: true`. Closing the socket cancels a pending login.
- Send one text turn at a time. Match the acknowledgement and terminal `chat` event by run ID. The server sends `tick` events every 15 seconds.

```json
{
  "type": "req",
  "id": "1",
  "method": "chat.send",
  "params": { "sessionKey": "agent:main:main", "message": "Hello", "idempotencyKey": "turn-1" }
}
```

Each connection allows 16 successful turns, 8 KiB per input, and 16 KiB per answer. Reusing a successful key with the same text replays that answer. A failed turn leaves history unchanged. A new socket starts empty even with the same session key.
