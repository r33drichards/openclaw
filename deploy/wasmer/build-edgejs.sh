#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"
vendor="$PWD/vendor/edgejs"
upstream=https://github.com/wasmerio/edgejs.git
revision=5957e7b37fc8a84e3df4eca8d7f6f91a0c53fe5d

stale_cache() {
  echo "Incompatible or modified Edge.js cache. Move dist-edgejs aside and retry." >&2
  exit 1
}

if [[ ! -e dist-edgejs ]]; then
  git init --quiet dist-edgejs
  git -C dist-edgejs remote add origin "$upstream"
fi
[[ -d dist-edgejs/.git && ! -L dist-edgejs ]] || stale_cache
cd dist-edgejs
[[ $(git config --local --get remote.origin.url) == "$upstream" ]] || stale_cache
if ! git rev-parse --verify --quiet HEAD >/dev/null; then
  git sparse-checkout set --no-cone '/.gitmodules' '/deps/' '/napi' '/ssl-certs'
  git config remote.origin.promisor true
  git fetch --no-tags --depth=1 --filter=blob:none origin "$revision"
  git checkout --detach "$revision"
fi
[[ $(git rev-parse HEAD) == "$revision" ]] || stale_cache
git diff --quiet HEAD -- .gitmodules deps napi ssl-certs || stale_cache
git submodule update --init --depth 1 --jobs 3 napi ssl-certs deps/openssl-wasix deps/libuv-wasix
git -C napi submodule update --init --depth 1 quickjs/deps/quickjs

# Link the actual runtime trees so edits and deletions are visible on every build.
[[ ! -L quickjs-wasm ]] || stale_cache
mkdir -p quickjs-wasm
for source in "$vendor"/* "$vendor"/quickjs-wasm/*; do
  path=${source#"$vendor"/}
  [[ "$path" != quickjs-wasm ]] || continue
  if [[ -L "$path" && "$path" -ef "$source" ]]; then
    continue
  fi
  [[ ! -e "$path" && ! -L "$path" ]] || stale_cache
  ln -s "$source" "$path"
done

exec ./quickjs-wasm/build.sh
