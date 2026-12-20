import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { WASI } from "@tybys/wasm-util";

const root = fileURLToPath(new URL("./state", import.meta.url));
const wasi = new WASI({ version: "preview1", fs: { ...fs }, preopens: { [root]: root } });
const module = new WebAssembly.Module(fs.readFileSync(new URL("./sqlite.wasm", import.meta.url)));
const instance = new WebAssembly.Instance(module, { wasi_snapshot_preview1: wasi.wasiImport });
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
    handles.delete(this);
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
