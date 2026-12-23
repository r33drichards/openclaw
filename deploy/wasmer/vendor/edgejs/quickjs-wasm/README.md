# Edge.js QuickJS WASIX

This package builds Edge.js as a WASIX WebAssembly binary with QuickJS compiled
into the guest module as the N-API provider.

## Build

```sh
# From the OpenClaw checkout, with the tools in deploy/wasmer/README.md
./deploy/wasmer/build-edgejs.sh
./deploy/wasmer/run-edgejs.sh package
cd deploy/wasmer/dist-edgejs
```

The following paths are relative to `deploy/wasmer/dist-edgejs`. The
default build produces these files.

```text
build-quickjs-wasix/edge.wasm
build-quickjs-wasix/edgejs.wasm
```

It also stages the static data that the wasm reads at runtime instead of
embedding it:

```text
build-quickjs-wasix/node-lib/   builtin JS, mounted at /node-lib
build-quickjs-wasix/icu/        ICU 78 item files (icudt78l/), mounted at /usr/share/edge-icu
```

This keeps about 45 MB of data out of each instance's linear memory
(wasmer-sdk#547). The package maps both directories. Use the following
mounts to run the raw module.

```sh
wasmer run --stack-size 4194304 \
  --volume build-quickjs-wasix/node-lib:/node-lib \
  --volume build-quickjs-wasix/icu:/usr/share/edge-icu \
  build-quickjs-wasix/edgejs.wasm -- -e "console.log('hello')"
```

`EDGEJS_LIB_DIR` overrides the guest lib root. `--icu-data-dir`,
`EDGE_ICU_DATA`, `NODE_ICU_DATA` or `ICU_DATA` (checked in that order)
override the guest ICU directory, which must hold `icudt78l/` or
`icudt78l.dat`; an unusable setting falls back to `/usr/share/edge-icu`
with a warning. Build with `EDGE_WASIX_EMBED_STATIC_DATA=1` to embed both
again and get a standalone wasm in `build-quickjs-wasix-embedded/`.

A package `[fs]` entry wins over a `wasmer run --volume` at the same guest
path, so to point `wasmer run openclaw-edgejs.webc` at a different tree, mount it
elsewhere and set `EDGEJS_LIB_DIR` / `EDGE_ICU_DATA` to that guest path.

The build script verifies that the final wasm module does not import N-API
symbols such as `napi_*`, `node_api_*`, or `unofficial_napi_*`.

## Run

The gateway was tested with Wasmer 7.6.0 and an 8 MiB host stack. With LLVM on AMD64, Wasmer's default
1 MiB stack can run out before QuickJS can raise a catchable JavaScript stack
overflow. QuickJS's own linear-memory stack guard remains enabled.
Package annotations cannot set this host limit, so direct Wasmer
invocations need the option shown below.

```sh
wasmer run --stack-size 8388608 openclaw-edgejs.webc -- --version
wasmer run --stack-size 8388608 --volume "$PWD/../vendor/edgejs/quickjs-wasm:/tests" \
  openclaw-edgejs.webc -- /tests/test-node-compat.mjs
wasmer run --stack-size 8388608 openclaw-edgejs.webc -- -e "console.log('hello from quickjs')"
```

The `edge` command remains the default entrypoint. The package also exposes
`node` as an alias for it.

## Ephemeral guest permissions

This fork vendors the Node 24.24.0 JS library. Edge.js still uses QuickJS
and its own native bindings. The compatibility version does not guarantee
that every Node API is available. In particular, OpenClaw needs a separate
SQLite adapter.

For one trusted application per fresh Wasmer instance, enable the
experimental guest filesystem with `EDGE_WASIX_PRIVATE_FS=1`.

```sh
wasmer run --stack-size 8388608 --env EDGE_WASIX_PRIVATE_FS=1 \
  --volume "$PWD/../vendor/edgejs/quickjs-wasm:/tests" openclaw-edgejs.webc -- /tests/test-private-fs.mjs
```

Keep the guest root ephemeral. Do not mount a host volume at `/` or
`/edge-private`, or expose symlinks into this tree. Startup refuses an
existing `/edge-private`. The process creates this directory with mode
`0700` and maintains owner permissions in memory for new files and directories
inside it. Creation masks off group and other access. Explicit chmod preserves
all nine permission bits, and the guest always uses the owner class. Threads
share changes. The filesystem denies unauthorized opens, directory enumeration,
search and parent modifications. Use canonical paths without `..`.

In this mode, ordinary mounts retain their WASIX metadata. Changing modes
on them, creating links, and setting special bits return
`ENOTSUP`. Renames across the boundary return `EXDEV`. The guest's data
and permission records disappear on exit. This feature does not protect
against raw WASIX imports, untrusted plugins, other processes, or the host.
Use it for isolated tests only. Keep durable state and live credentials out
of this experiment.

