import fs from "node:fs";
import { WASI } from "@tybys/wasm-util";
import { privateFs, stateDir } from "./state.mjs";

// Action and result codes from sqlite3.h, matching node:sqlite.
export const constants = Object.freeze({
  SQLITE_CHANGESET_OMIT: 0,
  SQLITE_CHANGESET_REPLACE: 1,
  SQLITE_CHANGESET_ABORT: 2,
  SQLITE_CHANGESET_DATA: 1,
  SQLITE_CHANGESET_NOTFOUND: 2,
  SQLITE_CHANGESET_CONFLICT: 3,
  SQLITE_CHANGESET_CONSTRAINT: 4,
  SQLITE_CHANGESET_FOREIGN_KEY: 5,
  SQLITE_OK: 0,
  SQLITE_DENY: 1,
  SQLITE_IGNORE: 2,
  SQLITE_CREATE_INDEX: 1,
  SQLITE_CREATE_TABLE: 2,
  SQLITE_CREATE_TEMP_INDEX: 3,
  SQLITE_CREATE_TEMP_TABLE: 4,
  SQLITE_CREATE_TEMP_TRIGGER: 5,
  SQLITE_CREATE_TEMP_VIEW: 6,
  SQLITE_CREATE_TRIGGER: 7,
  SQLITE_CREATE_VIEW: 8,
  SQLITE_DELETE: 9,
  SQLITE_DROP_INDEX: 10,
  SQLITE_DROP_TABLE: 11,
  SQLITE_DROP_TEMP_INDEX: 12,
  SQLITE_DROP_TEMP_TABLE: 13,
  SQLITE_DROP_TEMP_TRIGGER: 14,
  SQLITE_DROP_TEMP_VIEW: 15,
  SQLITE_DROP_TRIGGER: 16,
  SQLITE_DROP_VIEW: 17,
  SQLITE_INSERT: 18,
  SQLITE_PRAGMA: 19,
  SQLITE_READ: 20,
  SQLITE_SELECT: 21,
  SQLITE_TRANSACTION: 22,
  SQLITE_UPDATE: 23,
  SQLITE_ATTACH: 24,
  SQLITE_DETACH: 25,
  SQLITE_ALTER_TABLE: 26,
  SQLITE_REINDEX: 27,
  SQLITE_ANALYZE: 28,
  SQLITE_CREATE_VTABLE: 29,
  SQLITE_DROP_VTABLE: 30,
  SQLITE_FUNCTION: 31,
  SQLITE_SAVEPOINT: 32,
  SQLITE_COPY: 0,
  SQLITE_RECURSIVE: 33,
});

const wasi = new WASI({ version: "preview1", fs: { ...fs }, preopens: { [stateDir]: stateDir } });
if (privateFs) {
  // wasm-util 0.11.2 throws for ENOTSUP instead of returning a WASI errno.
  // SQLite can handle an unsupported directory sync if it reaches the VFS.
  const sync = wasi.wasiImport.fd_sync;
  wasi.wasiImport.fd_sync = (fd) => {
    try {
      return sync(fd);
    } catch (error) {
      if (error?.code === "ENOTSUP") {
        return 58; // __WASI_ERRNO_NOTSUP in preview1
      }
      throw error;
    }
  };
}
const authorizers = new Map();
function authorize(db, action, first, second, database, source) {
  const policy = authorizers.get(db);
  if (!policy || Object.hasOwn(policy, "error")) {
    return constants.SQLITE_DENY;
  }
  try {
    const { callback } = policy;
    const result = callback(
      action,
      string(first),
      string(second),
      string(database),
      string(source),
    );
    if (!Number.isInteger(result)) {
      throw new TypeError("Authorizer callback must return an integer authorization code");
    }
    if (
      result !== constants.SQLITE_OK &&
      result !== constants.SQLITE_DENY &&
      result !== constants.SQLITE_IGNORE
    ) {
      throw new RangeError("Invalid SQLite authorization code");
    }
    return result;
  } catch (error) {
    policy.error = error;
    return constants.SQLITE_DENY;
  }
}

// Keep callbacks alive until SQLite drops them, including delayed close_v2.
const scalars = new Map();
const scalarErrors = new Map();
let nextScalarId = 1;
function scalar(id, context, argc, argv) {
  const registration = scalars.get(id);
  if (!registration) {
    return 1;
  }
  const { db, callback, big } = registration;
  try {
    // sqlite3_value ** is an array of wasm32 pointers. Copy arguments out
    // before calling user code, which can cause the Wasm memory to grow.
    const args = Array.from({ length: argc }, (_, i) =>
      scalarArgument(memory().readUInt32LE(argv + i * 4), big),
    );
    scalarResult(context, callback(...args));
    return 0;
  } catch (error) {
    scalarErrors.set(db, error);
    return 1;
  }
}

function scalarArgument(value, big) {
  switch (api.sqlite3_value_type(value)) {
    case 1:
      return integer(api.sqlite3_value_int64(value), big);
    case 2:
      return api.sqlite3_value_double(value);
    case 3: {
      const ptr = api.sqlite3_value_text(value);
      const len = api.sqlite3_value_bytes(value);
      return memory().toString("utf8", ptr, ptr + len);
    }
    case 4: {
      const ptr = api.sqlite3_value_blob(value);
      const len = api.sqlite3_value_bytes(value);
      return new Uint8Array(memory().subarray(ptr, ptr + len));
    }
    case 5:
      return null;
    default:
      throw new TypeError("Unsupported SQLite scalar argument");
  }
}

function scalarResult(context, result) {
  if (result === null || result === undefined) {
    return api.sqlite3_result_null(context);
  }
  if (typeof result === "number") {
    return api.sqlite3_result_double(context, result);
  }
  if (typeof result === "bigint") {
    if (BigInt.asIntN(64, result) !== result) {
      throw new RangeError("SQLite integer out of range");
    }
    return api.sqlite3_result_int64(context, result);
  }
  if (typeof result === "string" || result instanceof Uint8Array) {
    const fn = typeof result === "string" ? api.sqlite3_result_text : api.sqlite3_result_blob;
    return withBytes(result, (ptr, length) => fn(context, ptr, length, TRANSIENT));
  }
  throw new TypeError("Unsupported SQLite scalar result");
}

const module = new WebAssembly.Module(fs.readFileSync(new URL("./sqlite.wasm", import.meta.url)));
const instance = new WebAssembly.Instance(module, {
  wasi_snapshot_preview1: wasi.wasiImport,
  openclaw: { authorize, scalar, releaseScalar: (id) => scalars.delete(id) },
});
wasi.initialize(instance);
const api = instance.exports;
const memory = () => Buffer.from(api.memory.buffer);
const ROW = 100;
const DONE = 101;
const TRANSIENT = -1;

function allocate(size) {
  const ptr = api.malloc(size);
  if (!ptr) {
    throw new Error("SQLite allocation failed");
  }
  return ptr;
}

function withBytes(value, use) {
  const buf = typeof value === "string" ? Buffer.from(value) : value;
  const ptr = allocate(buf.byteLength + 1);
  try {
    const heap = memory();
    heap.set(buf, ptr);
    heap[ptr + buf.byteLength] = 0;
    return use(ptr, buf.byteLength);
  } finally {
    api.free(ptr);
  }
}

function withOutput(call) {
  const ptr = allocate(4);
  try {
    memory().writeUInt32LE(0, ptr);
    const code = call(ptr);
    return { code, handle: memory().readUInt32LE(ptr) };
  } finally {
    api.free(ptr);
  }
}

function string(ptr) {
  if (!ptr) {
    return null;
  }
  const heap = memory();
  return heap.toString("utf8", ptr, heap.indexOf(0, ptr));
}

function check(db, code) {
  if (!code) {
    return;
  }
  if (scalarErrors.has(db)) {
    const error = scalarErrors.get(db);
    scalarErrors.delete(db);
    throw error;
  }
  const policy = authorizers.get(db);
  if (policy && Object.hasOwn(policy, "error")) {
    const { error } = policy;
    delete policy.error;
    throw error;
  }
  const errstr = string(api.sqlite3_errstr(code));
  const error = new Error(db ? string(api.sqlite3_errmsg(db)) : errstr);
  error.code = "ERR_SQLITE_ERROR";
  error.errcode = db ? api.sqlite3_extended_errcode(db) || code : code;
  error.errstr = errstr;
  throw error;
}

function integer(value, big) {
  if (big) {
    return value;
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number)) {
    throw new RangeError("Unsafe SQLite integer");
  }
  return number;
}

function bind(stmt, index, value) {
  if (value === null) {
    return api.sqlite3_bind_null(stmt, index);
  }
  if (typeof value === "number") {
    return api.sqlite3_bind_double(stmt, index, value);
  }
  if (typeof value === "bigint") {
    if (BigInt.asIntN(64, value) !== value) {
      throw new RangeError("SQLite integer out of range");
    }
    return api.sqlite3_bind_int64(stmt, index, value);
  }
  if (typeof value === "string" || value instanceof Uint8Array) {
    const fn = typeof value === "string" ? api.sqlite3_bind_text : api.sqlite3_bind_blob;
    return withBytes(value, (ptr, size) => fn(stmt, index, ptr, size, TRANSIENT));
  }
  throw new TypeError("Unsupported SQLite parameter");
}

function column(stmt, index, big) {
  switch (api.sqlite3_column_type(stmt, index)) {
    case 1:
      return integer(api.sqlite3_column_int64(stmt, index), big);
    case 2:
      return api.sqlite3_column_double(stmt, index);
    case 3: {
      const ptr = api.sqlite3_column_text(stmt, index);
      const len = api.sqlite3_column_bytes(stmt, index);
      return memory().toString("utf8", ptr, ptr + len);
    }
    case 4: {
      const ptr = api.sqlite3_column_blob(stmt, index);
      const len = api.sqlite3_column_bytes(stmt, index);
      return new Uint8Array(memory().subarray(ptr, ptr + len));
    }
    case 5:
      return null;
    default:
      throw new TypeError("Unsupported SQLite column");
  }
}

const handles = new WeakMap();
function handleOf(db) {
  const handle = handles.get(db);
  if (!handle) {
    throw new Error("Database is closed");
  }
  return handle;
}

export class DatabaseSync {
  #path;
  #options;
  constructor(path, options = {}) {
    if (typeof path !== "string" || path.includes("\0")) {
      throw new TypeError("Invalid SQLite path");
    }
    if (options.allowExtension) {
      throw new Error("SQLite extensions are unavailable on WASI");
    }
    this.#path = path;
    this.#options = options;
    if (options.open !== false) {
      this.open();
    }
  }
  get isOpen() {
    return handles.has(this);
  }
  get isTransaction() {
    return !api.sqlite3_get_autocommit(handleOf(this));
  }
  open() {
    if (this.isOpen) {
      throw new Error("Database is already open");
    }
    const flags = (this.#options.readOnly ? 1 : 6) | 0x40;
    const { code, handle } = withBytes(this.#path, (ptr) =>
      withOutput((out) => api.sqlite3_open_v2(ptr, out, flags, 0)),
    );
    try {
      check(handle, code);
      check(handle, api.sqlite3_busy_timeout(handle, this.#options.timeout ?? 0));
      handles.set(this, handle);
      if (this.#options.enableForeignKeyConstraints === false) {
        this.exec("PRAGMA foreign_keys=OFF");
      }
    } catch (error) {
      handles.delete(this);
      if (handle) {
        api.sqlite3_close_v2(handle);
      }
      throw error;
    }
  }
  close() {
    const db = handleOf(this);
    check(db, api.sqlite3_close_v2(db));
    authorizers.delete(db);
    scalarErrors.delete(db);
    handles.delete(this);
  }
  function(name, optionsOrCallback, fn) {
    const db = handleOf(this);
    const callback = typeof optionsOrCallback === "function" ? optionsOrCallback : fn;
    const options = typeof optionsOrCallback === "function" ? {} : optionsOrCallback;
    if (
      typeof name !== "string" ||
      name.includes("\0") ||
      typeof callback !== "function" ||
      !options ||
      typeof options !== "object"
    ) {
      throw new TypeError("Invalid SQLite scalar function");
    }
    for (const flag of ["deterministic", "directOnly", "varargs", "useBigIntArguments"]) {
      if (options[flag] !== undefined && typeof options[flag] !== "boolean") {
        throw new TypeError(`Invalid SQLite scalar option ${flag}`);
      }
    }
    const arity = options.varargs ? -1 : callback.length;
    const deterministic = Number(options.deterministic === true);
    const directOnly = Number(options.directOnly === true);
    const big = options.useBigIntArguments === true;
    if (nextScalarId > 0x7fffffff) {
      throw new RangeError("SQLite scalar function limit reached");
    }
    withBytes(name, (ptr) => {
      const id = nextScalarId++;
      scalars.set(id, { db, callback, big });
      check(db, api.register_scalar(db, ptr, arity, deterministic, directOnly, id));
    });
  }
  setAuthorizer(callback) {
    const db = handleOf(this);
    if (callback !== null && typeof callback !== "function") {
      throw Object.assign(new TypeError("Expected a function or null"), {
        code: "ERR_INVALID_ARG_TYPE",
      });
    }
    check(db, api.set_authorizer(db, callback === null ? 0 : 1));
    if (callback === null) {
      authorizers.delete(db);
    } else {
      authorizers.set(db, { callback });
    }
  }
  [Symbol.dispose]() {
    if (this.isOpen) {
      this.close();
    }
  }
  location(name = "main") {
    return withBytes(name, (ptr) => string(api.sqlite3_db_filename(handleOf(this), ptr))) || null;
  }
  enableLoadExtension(enabled) {
    if (enabled) {
      throw new Error("SQLite extensions are unavailable on WASI");
    }
  }
  exec(sql) {
    const db = handleOf(this);
    check(
      db,
      withBytes(sql, (ptr) => api.sqlite3_exec(db, ptr, 0, 0, 0)),
    );
  }
  prepare(sql) {
    return new StatementSync(this, sql);
  }
}

export class StatementSync {
  #db;
  #big = false;
  #source;
  constructor(db, sql) {
    this.#db = db;
    this.#source = sql;
    api.sqlite3_finalize(this.#compile());
  }
  #compile() {
    const db = handleOf(this.#db);
    const { code, handle } = withBytes(this.#source, (ptr, length) =>
      withOutput((out) => api.sqlite3_prepare_v2(db, ptr, length, out, 0)),
    );
    check(db, code);
    if (!handle) {
      throw new Error("Empty SQL statement");
    }
    return handle;
  }
  get sourceSQL() {
    return this.#source;
  }
  setReadBigInts(enabled) {
    this.#big = enabled;
  }
  columns() {
    const stmt = this.#compile();
    try {
      return Array.from({ length: api.sqlite3_column_count(stmt) }, (_, i) => ({
        name: string(api.sqlite3_column_name(stmt, i)),
        column: string(api.sqlite3_column_origin_name(stmt, i)),
        table: string(api.sqlite3_column_table_name(stmt, i)),
        database: string(api.sqlite3_column_database_name(stmt, i)),
        type: string(api.sqlite3_column_decltype(stmt, i)),
      }));
    } finally {
      api.sqlite3_finalize(stmt);
    }
  }
  *#execute(params, rows) {
    const db = handleOf(this.#db);
    const stmt = this.#compile();
    try {
      for (const [i, param] of params.entries()) {
        check(db, bind(stmt, i + 1, param));
      }
      const count = api.sqlite3_column_count(stmt);
      for (;;) {
        const code = api.sqlite3_step(stmt);
        if (code === DONE) {
          return;
        }
        if (code !== ROW) {
          check(db, code);
        }
        if (!rows) {
          continue;
        }
        const row = Object.create(null);
        for (let i = 0; i < count; ++i) {
          row[string(api.sqlite3_column_name(stmt, i))] = column(stmt, i, this.#big);
        }
        yield row;
      }
    } finally {
      api.sqlite3_finalize(stmt);
    }
  }
  iterate(...params) {
    return this.#execute(params, true);
  }
  get(...params) {
    for (const row of this.iterate(...params)) {
      return row;
    }
    return undefined;
  }
  all(...params) {
    return Array.from(this.iterate(...params));
  }
  run(...params) {
    this.#execute(params, false).next();
    const db = handleOf(this.#db);
    return {
      changes: integer(api.sqlite3_changes64(db), this.#big),
      lastInsertRowid: integer(api.sqlite3_last_insert_rowid(db), this.#big),
    };
  }
}
