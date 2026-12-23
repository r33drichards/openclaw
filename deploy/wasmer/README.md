# OpenClaw on Wasmer

The [Edge deployment guide](EDGE.md) covers the full gateway, Control UI,
PostgreSQL checkpoints and [ChatGPT sign-in](chatgpt.md). The instructions
below build the same guest runtime and run a local model test. Use only test
credentials with that target. The [Rust demo](../../crates/openclaw-gateway-wasix)
is a separate program.

## Build and run on Linux

This branch includes [the Edge.js runtime source](vendor/edgejs/README.md).
The startup command uses the original OpenClaw launcher, gateway and built
Control UI. The runtime remains experimental. The guest is for one trusted app per fresh
instance. Its private files disappear when the process exits.

Tested tool versions include Wasmer 7.6.0, WASI SDK 35, wasixcc 0.4.7,
Wasmer LLVM 21.1.206, the v2026-10-02.1 WASIX sysroot, Binaryen 123,
CMake 3.31.6, Node 26.15.1 and the repository's pinned pnpm. Install Git,
Python 3, Perl, Make, curl, unzip, tar and sha256sum. Install
[wasixccenv](https://github.com/wasix-org/wasixcc/releases/tag/v0.4.7)
and put the WASIX compiler and wasm-opt on PATH.

From the repository root, run the following commands in a clean checkout.

```sh
pnpm install --frozen-lockfile
pnpm build:runtime
export WASI_SDK_PATH=/absolute/path/to/wasi-sdk
./deploy/wasmer/build-edgejs.sh
./deploy/wasmer/build.sh
./deploy/wasmer/run-edgejs.sh stage
./deploy/wasmer/run-edgejs.sh check
./deploy/wasmer/run-edgejs.sh gateway
```

The Edge.js build fetches the pinned native dependencies into
`deploy/wasmer/dist-edgejs` and links the vendored sources into that tree.
Its output includes the guest module, JS library and ICU data. Staging copies
OpenClaw's dependencies into a single volume to keep pnpm symlinks inside the
guest. Allow several GB for this copy. Stage once per fresh build directory.
Keep the generated test token in `deploy/wasmer/dist/wasmer/state/private-test-token`
private. Do not commit or publish the staging directory.

Both `check` and `gateway` launch the packaged runtime. The script builds
that package when missing or older than the runtime. The raw Wasm binary
alone lacks the executable at `/bin/edge` that the gateway needs to start
children. The package check starts a second Edge.js process and checks
that it cannot open the gateway configuration. It also verifies the bundled
SQLite reader can read a synthetic database, complete a framed transfer
and shut down.

The test gateway binds to IPv4 loopback on port 18789 and uses a local
OpenAI-compatible Chat Completions endpoint at
`http://127.0.0.1:19191/v1` with model ID `local`. It does not configure
ChatGPT login or a remote model service. Gateway and model authentication
are separate.

For the local chat check, start a compatible model on the host before
running the verifier. The following example uses llama.cpp and a local
Qwen instruct model in GGUF format.

```sh
llama-server --model /path/to/qwen.gguf --alias local --host 127.0.0.1 \
  --port 19191 --ctx-size 32768 --parallel 1 --threads 3 --temp 0
```

To build only the runtime package after `build-edgejs.sh`, run
`./deploy/wasmer/run-edgejs.sh package`. The resulting
`deploy/wasmer/dist-edgejs/openclaw-edgejs.webc` includes Edge.js, the
Node JS libraries, certificates and ICU data. It omits OpenClaw and all
gateway state. Test it from the repo root with the following command.

```sh
wasmer run --stack-size 8388608 --env EDGE_WASIX_PRIVATE_FS=1 \
  --volume "$PWD/deploy/wasmer/vendor/edgejs/quickjs-wasm:/tests" \
  deploy/wasmer/dist-edgejs/openclaw-edgejs.webc -- /tests/test-private-fs.mjs
wasmer run --stack-size 8388608 \
  --volume "$PWD/deploy/wasmer/vendor/edgejs/quickjs-wasm:/tests" \
  deploy/wasmer/dist-edgejs/openclaw-edgejs.webc -- /tests/test-worker-cpu.mjs
```

Wait for `http://127.0.0.1:18789/ready` to return HTTP 200. Cold startup took
about three minutes in the local test. Open `http://127.0.0.1:18789/` on
the same host and enter the private test token in the Control UI.

Run the verifier from another host terminal. The first command compares
the served UI module with the staged build, authenticates a temporary
device and lists agents. The second uses the Control UI origin, client
mode and build ID, reads chat history and sends a real model request. Omit
`--chat` to test the WebSocket connection without a model. These protocol
checks do not exercise browser rendering.

```sh
node deploy/wasmer/verify-gateway.mjs
node deploy/wasmer/verify-gateway.mjs --webchat --chat
```

The gateway preload keeps newly created or dereferenced WeakRef targets
alive through the current job on affected QuickJS builds. Without this
workaround Undici can lose the response before resolving its fetch promise.

On QuickJS builds without `Atomics.waitAsync`, the preload watches the
shared cancellation and lease cells used by restored agent databases.
It checks for a change every 25 ms or sooner at a timeout. It also handles
same-thread notifications without a value change when a worker finishes
observing a task. Notifications between threads require a persistent change
to the cell. This fallback is specific to OpenClaw's worker protocols.

## Stock runtime comparison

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

## Private filesystem experiment

The vendored runtime creates a fresh `/edge-private` directory with mode
`0700` when `EDGE_WASIX_PRIVATE_FS=1` is enabled. Never mount a host
volume at that path or the guest root. This directory is the only SQLite
preopen. It holds OpenClaw state and worker temporary files. Thread-shared
guest permissions apply to ordinary filesystem operations. They cannot
establish host file permissions or isolate untrusted code in the same guest.

The gateway sets `EDGE_WASIX_PRIVATE_FS=child` for subprocesses. Unlike
worker threads, those processes have separate handle tables. They start with
empty permission records and cannot use the parent's private files through
the wrapped filesystem calls. The gateway preload launches the bundled
read-only SQLite session and schema inspector as worker threads. It only
intercepts the specific reader entry points and IPC arguments. The original
readers check file identity, validate schemas and handle read requests. Other subprocesses still have
separate permission records. The packaged gateway leaves host updates to the
deployment and skips recovery of abandoned temporary SQLite snapshots
because each guest starts with an empty temporary directory.

This fork includes the Node 24.24.0 JS library, QuickJS and adapted Edge.js
bindings. Native APIs, dependencies and security updates differ from Node.
Keep the local test target on loopback.

The WASI SQLite VFS lacks shared memory for the WAL index. The private tree
uses OpenClaw's existing rollback-journal policy, which requires SQLite to
confirm DELETE mode. The adapter supports SQLite scalar callbacks used to
read transcript fields and observe writes. Tests cover direct-only access,
blobs, embedded NULs, 64-bit integers, callback errors and an authorization
policy that permits a read and rejects writes.

## Stock Edge.js 0.2.5 limitations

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
statements. It lacks WAL, aggregate callbacks, online backup,
and extension loading. On stock Edge.js 0.2.5 the preload
reports hard links as unsupported because the runtime returns conflicting link
counts for a descriptor and its paths. This lets fs-safe use its exclusive-create
path. Only a directory fsync error confirmed by fstat is translated to ENOTSUP.

## PostgreSQL

The Edge launcher stores an encrypted checkpoint of the SQLite files and
related private state in [Wasmer managed PostgreSQL](https://docs.wasmer.io/edge/learn/databases).
This preserves the local SQLite anchors, journal policy and owner identity
together. The [five configurable PostgreSQL stores](../../docs/gateway/postgresql.md)
remain a separate option. Switching only those stores would leave local
SQLite and owner files behind. See [recovery and limits](EDGE.md#recovery-and-limits).
