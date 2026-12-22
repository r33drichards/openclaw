import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { unlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { constants, DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { isSqliteWalResetSafeVersion } from "../node-sqlite-capabilities.mjs";
import { detectCurrentSqliteCapabilities, nodeRuntimeFailure } from "../node-sqlite.mjs";
import { privateFs, stateDir } from "./state.mjs";

assert.equal(DatabaseSync, createRequire(import.meta.url)("node:sqlite").DatabaseSync);
assert.equal(DatabaseSync, process.getBuiltinModule("node:sqlite").DatabaseSync);
const sqlite = await detectCurrentSqliteCapabilities();
assert.equal(sqlite.error, undefined);
assert.ok(sqlite.available && sqlite.text && sqlite.blob && sqlite.json);
assert.ok(isSqliteWalResetSafeVersion(sqlite.version));

if (privateFs) {
  assert.equal(nodeRuntimeFailure(process.versions.node, sqlite), null);
  assert.equal(process.env.OPENCLAW_STATE_DIR, "/edge-private");
  const outside = fileURLToPath(new URL(`./state/${randomUUID()}.sqlite`, import.meta.url));
  assert.throws(() => new DatabaseSync(outside), { code: "ERR_SQLITE_ERROR", errcode: 14 });
}
const filename = join(stateDir, `${randomUUID()}.sqlite`);
const db = new DatabaseSync(filename);
let mode;
try {
  const flags = db
    .prepare(`SELECT sqlite_source_id() AS id,
    (SELECT group_concat(compile_options) FROM pragma_compile_options) AS options,
    sqlite_compileoption_used('OMIT_LOAD_EXTENSION') AS omitted`)
    .get();
  assert.ok(flags.id && flags.options && flags.omitted === 1);
  assert.equal(db.location(), filename);
  mode = db.prepare("PRAGMA journal_mode=WAL").get().journal_mode;
  assert.equal(mode, "delete");
  db.exec("CREATE TABLE test (id INTEGER PRIMARY KEY, text TEXT, bytes BLOB) STRICT");
  db.exec("CREATE VIRTUAL TABLE search USING fts5(message)");
  const insert = db.prepare("INSERT INTO test VALUES (?, ?, ?)");
  assert.equal(insert.run(1, "a\0☃\0", new Uint8Array([128, 0, 255])).changes, 1);
  db.setAuthorizer((action, table, column, database, source) =>
    action === constants.SQLITE_SELECT ||
    (action === constants.SQLITE_READ &&
      table === "test" &&
      column === "text" &&
      database === "main" &&
      source === null)
      ? constants.SQLITE_OK
      : constants.SQLITE_DENY,
  );
  assert.equal(db.prepare("SELECT text FROM test").get().text, "a\0☃\0");
  assert.throws(() => db.exec("DELETE FROM test"), { code: "ERR_SQLITE_ERROR", errcode: 23 });
  db.setAuthorizer(() => {
    throw new Error("Authorizer failed");
  });
  assert.throws(() => db.exec("DELETE FROM test"), /Authorizer failed/);
  db.setAuthorizer(() => undefined);
  assert.throws(() => db.exec("DELETE FROM test"), TypeError);
  db.setAuthorizer(null);
  db.function("project", { deterministic: true, directOnly: true }, (text, bytes, count, empty) => {
    assert.deepEqual(bytes, new Uint8Array([128, 0, 255]));
    assert.equal(count, 1);
    assert.equal(empty, null);
    return text;
  });
  assert.equal(db.prepare("SELECT project(text,bytes,id,NULL) AS x FROM test").get().x, "a\0☃\0");
  db.exec("CREATE VIEW indirect AS SELECT project(text,bytes,id,NULL) FROM test");
  assert.throws(() => db.prepare("SELECT * FROM indirect").get(), /unsafe use of project/);
  db.function("echo", (value) => value);
  assert.deepEqual(
    db.prepare("SELECT echo(bytes) AS x FROM test").get().x,
    new Uint8Array([128, 0, 255]),
  );
  db.function("echo", { useBigIntArguments: true }, (value) => value + 1n);
  const exact = db.prepare("SELECT echo(9007199254740992) AS x");
  exact.setReadBigInts(true);
  assert.equal(exact.get().x, 9007199254740993n);
  db.function("echo", () => {
    throw new Error("Projection failed");
  });
  assert.throws(() => db.prepare("SELECT echo()").get(), /Projection failed/);
  db.prepare("INSERT INTO search VALUES (?)").run("frozen lake");
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM search WHERE search MATCH ?").get("lake").n,
    1,
  );
  const second = new DatabaseSync(filename);
  try {
    db.exec("BEGIN IMMEDIATE");
    assert.ok(db.isTransaction);
    insert.run(2, "rolled back", null);
    assert.throws(() => second.exec("BEGIN IMMEDIATE"), { errcode: 5 });
    db.exec("ROLLBACK");
    second.exec("BEGIN IMMEDIATE; COMMIT");
  } finally {
    second.close();
  }
} finally {
  db.close();
}
const reader = new DatabaseSync(filename, { readOnly: true });
try {
  const stmt = reader.prepare("SELECT * FROM test");
  stmt.setReadBigInts(true);
  const rows = stmt.all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 1n);
  assert.equal(rows[0].text, "a\0☃\0");
  assert.deepEqual(rows[0].bytes, new Uint8Array([128, 0, 255]));
  assert.throws(() => reader.exec("DELETE FROM test"), { errcode: 8 });
} finally {
  reader.close();
  unlinkSync(filename);
}
console.log(
  JSON.stringify({
    sqlite,
    journalMode: mode,
    reopened: true,
    writeContention: true,
    launcherError: nodeRuntimeFailure(process.versions.node, sqlite),
  }),
);
