#!/usr/bin/env bash
# Isolated Linux development run. Never mount the project root or a user's home.
set -euo pipefail
umask 077
cd "$(dirname "${BASH_SOURCE[0]}")"
build=$PWD/dist-edgejs/build-quickjs-wasix
app=$PWD/dist

case "${1:-check}" in
  package)
    # Wasmer resolves manifest symlinks before walking the mounted paths.
    # Copy only the runtime manifest and its data, never the staged app.
    test -f "$build/edgejs.wasm" || { echo "Run build-edgejs.sh first." >&2; exit 1; }
    package=$(mktemp -d "$PWD/dist-edgejs/package.XXXXXXXX")
    trap 'rm -rf "$package"' EXIT
    cp -R vendor/edgejs/quickjs-wasm/{wasmer.toml,etc} "$package/"
    mkdir "$package/licenses"
    cp vendor/edgejs/{LICENSE,LICENSE.node} "$package/licenses/"
    cp dist-edgejs/napi/quickjs/deps/quickjs/LICENSE "$package/licenses/LICENSE.quickjs"
    echo '"/usr/share/licenses/openclaw-edgejs" = "./licenses"' >> "$package/wasmer.toml"
    wasmer package build "$package" --out "$package/openclaw-edgejs.webc"
    mv "$package/openclaw-edgejs.webc" dist-edgejs/
    exit 0
    ;;
  stage)
    # Keep workspace symlinks within one WASIX volume. Refuse stale copies.
    test -f "$app/wasmer/sqlite.wasm" && test -f ../../dist/control-ui/index.html || {
      echo "Build OpenClaw, its UI, and the SQLite adapter first." >&2
      exit 1
    }
    for tree in dist node_modules packages extensions; do
      if [[ -e "$app/$tree" || -L "$app/$tree" ]]; then
        echo "Move deploy/wasmer/dist aside and rebuild the adapter before restaging." >&2
        exit 1
      fi
    done
    cp -a --reflink=auto ../../{dist,node_modules,packages,extensions} "$app/"
    node -e 'require("node:fs").writeFileSync("dist/wasmer/state/private-test-token",
      require("node:crypto").randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" })'
    exit 0
    ;;
  check|gateway) ;;
  *) echo "Usage: $0 package|stage|check|gateway" >&2; exit 64 ;;
esac

test -f "$build/edgejs.wasm" && test -f "$app/dist/control-ui/index.html" || {
  echo "Run build-edgejs.sh and run-edgejs.sh stage first." >&2
  exit 1
}

# The package installs /bin/edge. A raw .wasm launch can serve HTTP but
# cannot run OpenClaw's child-runtime probe or launch a child process.
runtime=$PWD/dist-edgejs/openclaw-edgejs.webc
if [[ ! -f "$runtime" || "$build/edgejs.wasm" -nt "$runtime" || "$build/node-lib/.edge-builtin-catalog" -nt "$runtime" ]]; then
  ./run-edgejs.sh package
fi
guest=(wasmer run --stack-size 8388608 --volume "$app:/app" --env EDGE_WASIX_PRIVATE_FS=1)
if [[ ${1:-check} == check ]]; then
  for test in test-private-fs test-worker-cpu test-node-compat; do
    "${guest[@]}" --volume "$PWD/vendor/edgejs/quickjs-wasm:/tests" \
      "$runtime" -- "/tests/$test.mjs"
  done
  for test in check-directory check check-workers check-runtime; do
    "${guest[@]}" --env NODE_OPTIONS=--import=/app/wasmer/runtime.mjs \
      "$runtime" -- "/app/wasmer/$test.mjs"
  done
  for test in check-child check-reader; do
    "${guest[@]}" --env NODE_OPTIONS=--import=/app/wasmer/gateway.mjs \
      "$runtime" -- "/app/wasmer/$test.mjs"
  done
  exit 0
fi

exec "${guest[@]}" '--net=ipv4:allow=127.0.0.1:*' \
  --env HOME=/edge-private --env OPENCLAW_HOME=/edge-private \
  --env OPENCLAW_STATE_DIR=/edge-private --env OPENCLAW_NO_RESPAWN=1 \
  --env NODE_DISABLE_COMPILE_CACHE=1 --env NODE_OPTIONS=--import=/app/wasmer/gateway.mjs \
  "$runtime" -- /app/openclaw.mjs gateway run --bind loopback --port 18789
