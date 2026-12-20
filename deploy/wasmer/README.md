# OpenClaw runtime experiments on Wasmer

This builds a synchronous SQLite adapter for the Node gateway in this checkout.
The [Rust chat demo](../../crates/openclaw-gateway-wasix) runs separately.
Treat this directory as a local compatibility test. Keep live credentials and
existing OpenClaw state out of the guest.

## Reproduce on Linux

Use Wasmer CLI 7.6.0, WASI SDK 35, curl, unzip, tar, sha256sum, Node 26.15.1
and the pnpm version pinned by the root package. From the repository root run

```sh
pnpm install --frozen-lockfile
pnpm build:runtime
export WASI_SDK_PATH=/absolute/path/to/wasi-sdk
./deploy/wasmer/build.sh
```

The build verifies the downloaded SQLite 3.55.0 amalgamation and WASI host
library before unpacking them. It stages the fork's original launcher and
erases types from two worker helpers for direct cross-runtime tests. To run the
checks, keep the guest mounts together and preload the adapter through
`NODE_OPTIONS` so workers with an empty `execArgv` also see it.

```sh
check_openclaw_wasmer() {
  wasmer run --stack-size 8388608 \
    --volume "$PWD/deploy/wasmer/dist:/app" \
    --volume "$PWD/dist:/app/dist" \
    --volume "$PWD/node_modules:/app/node_modules" \
    --env NODE_OPTIONS=--import=/app/wasmer/runtime.mjs \
    wasmer/edgejs-quickjs@0.2.5 -- "$@"
}

node deploy/wasmer/dist/wasmer/check-workers.mjs
check_openclaw_wasmer /app/wasmer/check-workers.mjs
check_openclaw_wasmer /app/wasmer/check.mjs
check_openclaw_wasmer /app/wasmer/check-runtime.mjs
```

The first two runs check that inspecting a message port preserves communication,
that closing the port is detected, and that cancellation waits for native work
to drain. The SQLite check calls the fork's own capability probe. It also
checks FTS5, two competing writers, rollback, read-only reopen and exact byte
round trips. The last run loads the built gateway's SQLite initializer in two
threads and exercises OpenClaw's file lock.

## Startup boundary

The following command still exits with a Node version error on Edge.js 0.2.5.
It reports Node 24.13.2. The fork requires 24.16.0 through 24.x or 26.1.0
and later. The adapter leaves this check intact.

```sh
check_openclaw_wasmer /app/openclaw.mjs gateway run --allow-unconfigured
```

In a separate local experiment, invoking the compiled gateway's
`startGatewayServer` with the workspace dependencies present reached
`state.schema-preflight`. It wrote schema version 42 and then stopped with
`FsSafeError: directory final mode could not be verified`. Both Edge.js
packages reported mode `000` after a request for `0700`. The host reported
`0700`. OpenClaw needs trustworthy permission metadata to protect its state.
Run the following check on native Node and in the guest. A mode mismatch
sets the exit status to 1.

```sh
node deploy/wasmer/dist/wasmer/check-directory.mjs
check_openclaw_wasmer /app/wasmer/check-directory.mjs
```

SQLite uses the WASI dotfile VFS with rollback journals. Test results on a
local mounted directory do not establish crash recovery or locking guarantees
on Edge volumes. This subset supports positional parameters and synchronous
statements. It lacks WAL, application-defined functions, online backup,
authorizers and extension loading. In the experimental guest, the preload
reports hard links as unsupported because the runtime returns conflicting link
counts for a descriptor and its paths. This lets fs-safe use its exclusive-create
path. Only a directory fsync error confirmed by fstat is translated to ENOTSUP.

## PostgreSQL

[Wasmer managed PostgreSQL](https://docs.wasmer.io/edge/learn/databases) is
a possible backend for the five [configurable store families](../../docs/gateway/postgresql.md).
The fork has no MySQL engine. Each PostgreSQL store still has a local SQLite
anchor identifying its server schema. Local SQLite safety journals and a
single gateway owner are also required. Keep those files with their database
when restoring or migrating an installation.

The native gateway passed a local PostgreSQL 17 startup test and the repository's
WebSocket session usage test. Before provisioning on Edge, verify PostgreSQL
version, permissions, extensions, connection budget, TLS trust and persistent
storage for that gateway. The Wasmer database environment variables would need
to be mapped to a connection string through the gateway's secret configuration.
