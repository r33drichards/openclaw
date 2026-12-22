# Edge.js for OpenClaw on WASIX

This directory contains the runtime sources for the experimental Wasmer
gateway. See [the build and test instructions](../../README.md).

- Edge.js is based on [wasmerio/edgejs at 5957e7b3](https://github.com/wasmerio/edgejs/tree/5957e7b37fc8a84e3df4eca8d7f6f91a0c53fe5d).
  See [LICENSE](LICENSE). The build script checks out the upstream dependency
  tree and its selected pinned submodules into an ignored build directory.
- The JS library and version header are based on [Node v24.16.0](https://github.com/nodejs/node/tree/c7d10158bc31036de6783d66beaaaf551e3167aa).
  See [LICENSE.node](LICENSE.node). Edge-specific code remains in Blob,
  REPL and UTF-8 streaming. Buffer detachment, diagnostics and the CommonJS
  lexer use the bindings available in Edge.js. The CLI recognizes both
  spellings of the require-module flag. The WASIX build rejects per-thread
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
