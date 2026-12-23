# OpenClaw gateway on Wasmer Edge

The WebC runs the OpenClaw CLI, gateway and matching Control UI from this
checkout. A small HTTP listener starts first on `PORT`. It forwards HTTP and
WebSocket requests to the loopback gateway once OpenClaw reports ready and
the first PostgreSQL checkpoint completes. Cold starts can take several
minutes. The listener returns 503 with `Retry-After` while starting.
Browser navigations to the configured origin retry every five seconds.
After startup, `/ready` reports that the gateway passed its initial readiness
check and obtained storage. Use an authenticated WebSocket request to
check that the gateway is still responsive.

This target is experimental and designed for one trusted operator. It
runs QuickJS with the vendored Node 24.24.0 JS library and adapted Edge.js
bindings. The default agent uses the embedded OpenClaw runtime, minimal
tools and the OpenAI provider. Discovery, channel startup, cron and host
self-updates are disabled. Keep untrusted plugins out of this guest.

The Models panel uses configured and bundled models. On Edge.js under
WASIX, refreshing the panel skips native provider discovery because the
guest cannot supervise that worker. Add the account through the panel
and choose a model available to it. If the account list remains stale,
wait for a successful checkpoint before restarting the gateway.

## Local test results

On Linux with Wasmer 7.6, a fresh gateway took about five minutes to
start. A separate guest restoring a PostgreSQL checkpoint took about seven
minutes. The host Wasmer process peaked near 2.7 GiB of resident memory
during a two-turn chat with a separate local model server. Host resident
memory includes the mounted package and runtime. Verify the Edge memory
limit and cold start behavior on a staged version before activation.
Some optional requests, including GitHub publication options, timed out
under load. The browser automation and canvas skills require symlinks
that this guest cannot create.

## Build and inspect

Follow the [Linux build instructions](README.md) through
`./deploy/wasmer/run-edgejs.sh check`. Run the following from the checkout
root. Use a fresh staging directory for each release.

```sh
node --test deploy/wasmer/edge.test.mjs deploy/wasmer/edge-release.test.mjs
node deploy/wasmer/package-edge.mjs
wasmer package build deploy/wasmer/dist-edge --out openclaw-edge.webc
node deploy/wasmer/check-http2.mjs openclaw-edge.webc
checks="$(mktemp -d)"
cp deploy/wasmer/package-edge-check.mjs "$checks/"
wasmer run --entrypoint edge --volume "$checks:/checks" \
  --env EDGE_WASIX_PRIVATE_FS=1 --env OPENCLAW_WASMER_EDGE=1 \
  --env NODE_OPTIONS=--import=/app/wasmer/gateway.mjs \
  openclaw-edge.webc -- /checks/package-edge-check.mjs
```

For the PostgreSQL test, set `EDGE_TEST_PG` to the connection URI of an
empty disposable database. Do not point the test at an application database.
The WebC includes the CLI, UI, runtime, SQLite adapter, provider and
production dependencies. Only `dist-edge` is suitable for deployment.
The local development tree in `dist` includes a test token.

## Stage and activate

1. Check `deploy/wasmer/app.yaml`. It targets the existing
   `r33drichards/openclaw-ws-42c1683215` app with HTTPS, the Roubaix
   region, a 2 GiB memory limit and managed PostgreSQL. Confirm package size,
   memory and database allowances on your plan. The initial deployment
   can provision a billable database. Use one region and one active gateway.
2. Use the Wasmer CLI with a signed-in account that can manage this app.
   Keep credentials outside the checkout. The following command checks
   the app and origin, creates missing secrets and stages a non-default
   version. Save the version IDs it reports.

   ```sh
   wasmer whoami
   umask 077
   keys="$HOME/.openclaw-wasmer"
   node deploy/wasmer/edge-release.mjs --privateDir "$keys"
   ```

   Back up the resulting keys securely. Existing Wasmer secrets are reused
   and are never exported by this script. Use independent random 32-byte
   hex values for `OPENCLAW_GATEWAY_TOKEN`, `OPENCLAW_EDGE_PAIRING_KEY`
   and `OPENCLAW_EDGE_STATE_KEY`. Never replace a state key on an existing
   database without migrating the data.

3. Open the staged version's HTTPS URL in the Wasmer dashboard and check
   `/ready` until HTTP 200 with `{"ready":true}`. Only readiness is served
   on a version alias. Check the startup logs. If another full gateway
   owns the database, the new version will refuse to start. Schedule a
   controlled shutdown of that instance before changing versions.
4. Activate with `wasmer app version activate <staged-version-id>`.
   Check `/ready` and the Control UI on the configured origin. If necessary
   reactivate the recorded previous version using the same command.
   Reactivation changes routing only. It does not reverse database changes.

## Pair the first browser

The public gateway requires OpenClaw device authentication. On the trusted
host, request a short-lived owner handoff using the separate pairing key.

```sh
OPENCLAW_EDGE_PAIRING_KEY="$(cat "$keys/OPENCLAW_EDGE_PAIRING_KEY")" \
  node deploy/wasmer/edge-owner.mjs \
  --origin https://openclaw-ws-42c1683215.wasmer.app \
  --out "$keys/owner.json"
```

Open the private file's `browserUrl` in the browser you intend to use within
ten minutes. Treat this URL as an administrator credential. Never publish
it or send it in chat. Remove the file after pairing. The gateway records
the spent pairing key's fingerprint. To recover after an expired or lost
handoff, replace _only_ the pairing secret with fresh random hex, restart
and use a new output filename. The existing owner remains paired.

Follow [ChatGPT sign-in](chatgpt.md) for model access. Verify an actual
reply from the selected account, allow a checkpoint to complete, restart,
reconnect with the same browser and verify chat history and a second reply.

## Recovery and limits

- Wasmer supplies `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USERNAME` and
  `DB_PASSWORD`. TLS is mandatory. Set `DB_CA` to the PEM issuer certificate
  for verified server identity. Without it, only the configured
  `psql.fr-roub1.` managed alias follows
  [Wasmer's private CA example](https://docs.wasmer.io/edge/learn/databases)
  with certificate verification disabled. Other hosts use normal CA verification.
- A PostgreSQL advisory lock allows one writer. Loss of the connection stops
  the process. Scaling out does not provide extra writers. A new guest starts
  with a fresh private root and boot ID. After the new guest obtains the
  lock, it removes the previous gateway lease and private agent database
  handle records from the restored copy. Pairings and other leases survive.
  Never mount a volume over
  `/edge-private`. The gateway binds to loopback and trusts only its local
  forwarding listener. If Edge hides the peer behind loopback, requests
  share one external rate-limit identity.
- SQLite uses rollback journals inside the guest. Every five seconds the
  launcher checks the selected private files, including agent databases,
  configuration, device credentials and workspace. The shared database
  `state/openclaw.sqlite` and `client/credentials.sqlite` must be restored
  together from the same checkpoint. The launcher rejects active
  journals, symlinks and unstable reads. Changed snapshots are compressed
  and encrypted using AES-256-GCM before replacing the single row in
  `openclaw_edge_state`. Temporary files, process locks, boot identity
  and logs are excluded. The limit is 32 MiB of input and 4,096 files.
- This is periodic recovery. An abrupt shutdown may lose recent changes,
  including a token refresh. Busy files can delay a checkpoint. Check
  `saved_at` after an important change. The gateway stops after twelve
  consecutive busy checkpoint attempts or three other checkpoint failures.
  Keep independent database backups
  and the matching state key. Test recovery before relying on the service.
