#!/bin/sh
set -eu
: "${WASI_SDK_PATH:?Set WASI_SDK_PATH to the WASI SDK root}"
cd "$(dirname "$0")"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fetch() {
  curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' "$1" -o "$tmp/$2"
  (cd "$tmp" && echo "$3  $2" | sha256sum --check -)
}

fetch https://www.sqlite.org/2026/sqlite-amalgamation-3550000.zip sqlite.zip \
  c3408626159420e3096ff78825648787eb92e3e1250ecbae1ea096cfeb1fd782
fetch https://registry.npmjs.org/@tybys/wasm-util/-/wasm-util-0.11.2.tgz wasi.tgz \
  a04bcb5cf1d53effbf907a303012222be8f00b8595123251ec9396f0f156b3da
unzip -q "$tmp/sqlite.zip" -d "$tmp"
mkdir -p dist/wasmer/state dist/wasmer/node_modules/@tybys/wasm-util
tar -xzf "$tmp/wasi.tgz" --strip-components=1 -C dist/wasmer/node_modules/@tybys/wasm-util
cp ../../*.mjs ../../package.json dist/
cp ./*.mjs dist/wasmer/

set --
for name in open_v2 close_v2 exec errmsg errstr extended_errcode busy_timeout db_filename \
  get_autocommit changes64 last_insert_rowid prepare_v2 finalize step \
  bind_null bind_int64 bind_double bind_text bind_blob \
  value_type value_int64 value_double value_text value_bytes value_blob \
  result_null result_double result_int64 result_text result_blob \
  column_count column_type column_name column_bytes column_int64 column_double column_text \
  column_blob column_table_name column_origin_name column_database_name column_decltype; do
  set -- "$@" "-Wl,--export=sqlite3_$name"
done
"$WASI_SDK_PATH/bin/clang" -O2 -mexec-model=reactor \
  -DSQLITE_THREADSAFE=0 -DSQLITE_OMIT_LOAD_EXTENSION -DSQLITE_ENABLE_FTS5 \
  -DSQLITE_ENABLE_COLUMN_METADATA -DSQLITE_TEMP_STORE=3 -DSQLITE_MAX_MMAP_SIZE=0 \
  -DSQLITE_DEFAULT_FOREIGN_KEYS=1 -DSQLITE_DQS=0 -DSQLITE_ENABLE_MATH_FUNCTIONS \
  -Wl,-z,stack-size=1048576 -Wl,--export=malloc -Wl,--export=free "$@" \
  -I"$tmp/sqlite-amalgamation-3550000" -Wl,--export=set_authorizer sqlite-authorizer.c \
  -Wl,--export=register_scalar sqlite-scalar.c \
  "$tmp/sqlite-amalgamation-3550000/sqlite3.c" -o dist/wasmer/sqlite.wasm -lm

node --input-type=module - <<'JS'
import { readFileSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { basename } from "node:path";
for (const input of [
  "../../src/infra/worker-native-port.ts",
  "../../packages/worker-runtime/src/worker-task-native-sections.ts",
]) {
  writeFileSync(`dist/wasmer/${basename(input, ".ts")}.mjs`, stripTypeScriptTypes(readFileSync(input, "utf8")));
}
JS
