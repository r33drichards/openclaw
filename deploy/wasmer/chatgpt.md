# Connect a ChatGPT account in the OpenClaw Control UI

The gateway needs a paired administrator to set up model access. Keep
gateway authentication enabled. A ChatGPT login authorizes model requests
for the selected agent. It does not authenticate visitors to the gateway.

## Device code

1. Open the deployed Control UI over HTTPS and connect as the gateway owner.
2. In **Settings → Models** (`/settings/model-providers`), find OpenAI under
   **Connect a provider** or **Add a provider**. Click **Connect**, or
   **Add account** for an existing provider.
3. Choose **Codex login** for the same ChatGPT device flow as the
   [Codex WASIX server](https://github.com/r33drichards/codex/tree/main/codex-rs/app-server/wasix).
   Open the verification link shown in the wizard. Confirm the host is
   `auth.openai.com` and enter the one-time code there. Approve access with
   the ChatGPT account you want to use. If necessary, enable device-code
   authorization in your ChatGPT security settings.
4. Return to **Models** and choose a model available to that account under
   **Defaults for all agents → Model** if necessary. Open a new chat as
   **main**, check the selected account with `/status` and send a message.

For app-specific access the provider also offers **Sign in with ChatGPT**.
This separate OAuth flow requires token-sharing consent for model access.
If a remote browser cannot reach its localhost callback, follow the
Control UI's instructions for completing the redirect. Never share a
redirect URL, device code or credential in chat or put one in a manifest.
See [OpenAI authentication](../../docs/providers/openai/authentication.md).

## Deployment requirements

Use `chatgptConfig()` when creating a fresh gateway configuration. Preserve
the user's selection and saved profiles on subsequent starts. The OpenAI
provider controls the endpoint and credential refresh. The configuration
selects the embedded OpenClaw agent runtime so a native Codex executable
is unnecessary. It uses SSE to the model provider and keeps the browser's
WebSocket connection to the gateway.

Include the built OpenAI extension, its manifest, its runtime dependencies
and the OpenClaw runtime chunks. Allow HTTPS and DNS for `auth.openai.com`,
`chatgpt.com` and `api.openai.com`. Keep the entire private OpenClaw state
directory, including the agent database and security material, in durable
storage with a single gateway owner. Verify persistence by restarting the
instance, reconnecting as the same owner and checking both chat history
and a second model reply. Keep backups private.

## Offline regression check

After building the runtime and staging the app as described in the
[build instructions](README.md), run this from the repository root.
The test uses the packaged provider with synthetic HTTP responses. It
checks device prompting, a pending authorization, exchange and refresh
without a live account. The optional `--store` check writes and reloads
the simulated profile through OpenClaw's storage API in an empty guest.
It cannot establish network access, live consent or persistence across
restarts. Keep `/edge-private` unmounted.

```sh
cd deploy/wasmer
wasmer run --stack-size 8388608 --volume "$PWD/dist:/app" \
  --env EDGE_WASIX_PRIVATE_FS=1 --env HOME=/edge-private \
  --env OPENCLAW_HOME=/edge-private --env OPENCLAW_WASMER_EDGE=1 \
  --env NODE_OPTIONS=--import=/app/wasmer/gateway.mjs \
  dist-edgejs/openclaw-edgejs.webc -- /app/wasmer/chatgpt-check.mjs --store
```
