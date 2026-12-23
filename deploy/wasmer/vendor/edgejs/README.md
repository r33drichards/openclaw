# Edge.js for OpenClaw on WASIX

This directory contains the runtime sources for the experimental Wasmer
gateway. See [the build and test instructions](../../README.md).

- Edge.js is based on [wasmerio/edgejs at 5957e7b3](https://github.com/wasmerio/edgejs/tree/5957e7b37fc8a84e3df4eca8d7f6f91a0c53fe5d).
  See [LICENSE](LICENSE). The build script checks out the upstream dependency
  tree and its selected pinned submodules into an ignored build directory.
- The JS library and version header are based on [Node v24.24.0](https://github.com/nodejs/node/tree/5ce7963b998f5e944b6f18def1dbe23e7e2e164d).
  See [LICENSE.node](LICENSE.node). The Node version describes the JS
  library. The engine and native dependencies still come from Edge.js,
  with their own supported APIs and security updates. Edge-specific
  adaptations include Blob, REPL, buffer detachment, diagnostics, and the
  CommonJS lexer. Process spawning passes a validated options object
  to Edge's process wrapper. Child processes retain the [24.16 IPC serializer](https://github.com/nodejs/node/blob/c7d10158bc31036de6783d66beaaaf551e3167aa/lib/internal/child_process/serialization.js)
  because the native ipc_serdes binding is absent.
- The crypto adapter uses Edge's OpenSSL bindings, numeric key generation
  jobs, callback-based async jobs and certificate handles. Key and
  certificate state stays in private fields. The
  [compatibility test](quickjs-wasm/test-node-compat.mjs) covers Ed25519
  signing, verification, digest operations, X.509 certificate loading and
  a compressed 4 MiB checkpoint round trip. The zlib adapter uses the
  seven-argument Edge.js initializer and enforces output limits in JS.
  Use `node:crypto` for Ed25519 key generation and AES-GCM on this build.
  Web Crypto Ed25519 key generation and AES-GCM decryption are unsupported.
  The build makes no guarantee of FIPS compliance.
- The CLI recognizes both spellings of the require-module flag.
  The WASIX build rejects per-thread
  CPU queries locally because its libuv lacks per-thread resource usage.
  Worker interrupts run on the target loop through libuv. The embedded
  QuickJS interrupt API would otherwise enter the worker on the requesting
  thread. A busy worker must yield to process the request.
  [The worker test](quickjs-wasm/test-worker-cpu.mjs) exercises repeated
  CPU and heap samples during message delivery and checks behavior after
  termination.
- [Private guest permissions](quickjs-wasm/README.md#ephemeral-guest-permissions)
  are opt-in. The WASIX build wraps libc calls in
  [edge_wasix_private_fs.cc](src/edge_wasix_private_fs.cc). The test
  [test-private-fs.mjs](quickjs-wasm/test-private-fs.mjs) covers the main
  thread and workers.
- The guest manifest includes the runtime only. It omits upstream npm,
  pnpm and shell commands. Keep OpenClaw's application, SQLite adapter,
  and test credentials outside this source tree.
