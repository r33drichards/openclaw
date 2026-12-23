import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync, gunzipSync } from "node:zlib";
import pg from "pg";

const roots = new Set([
  "state",
  "client",
  "edge-bootstrap-used",
  "agents",
  "control",
  "workspace",
  "credentials",
  "identity",
  "devices",
  "openclaw.json",
  "openclaw.json.last-good",
  "config-journal-fingerprint.key",
]);
const version = Buffer.from("openclaw-edge-v1");
const maxBytes = 32 * 1024 * 1024;
const maxFiles = 4096;

function valid(path) {
  const parts = path.split("/");
  return (
    roots.has(parts[0]) &&
    parts.every((part) => part && part !== "." && part !== ".." && !/[\\\0]/u.test(part))
  );
}

function collect(root) {
  const files = [];
  let bytes = 0;
  function visit(path) {
    if (!valid(path)) {
      throw new Error("Invalid private state path");
    }
    const full = join(root, path);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) {
      throw new Error("Symlinks are not supported in persistent state");
    }
    if (st.isDirectory()) {
      for (const name of readdirSync(full).toSorted()) {
        visit(path + "/" + name);
      }
      return;
    }
    if (!st.isFile()) {
      throw new Error("Unsupported private state file");
    }
    if (/\.(?:sqlite|db)-(?:wal|shm|journal)$/u.test(path)) {
      throw Object.assign(new Error("Active SQLite transaction"), { code: "EBUSY" });
    }
    if (/\.lock(?:\.json)?$|\.tmp$/u.test(path)) {
      return;
    }
    if ((bytes += st.size) > maxBytes || files.length >= maxFiles) {
      throw new Error("Private state exceeds checkpoint capacity");
    }
    files.push([path, st.mode & 0o700, readFileSync(full).toString("base64")]);
  }
  for (const path of readdirSync(root)
    .filter((name) => roots.has(name))
    .toSorted()) {
    visit(path);
  }
  return Buffer.from(JSON.stringify(files));
}

export function encodeCheckpoint(root, key, previous) {
  const bytes = collect(root);
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest === previous) {
    return;
  }
  // Reader and writer threads share this guest. Reject a torn traversal
  // instead of publishing a mixture of before/after database pages.
  if (!collect(root).equals(bytes)) {
    throw Object.assign(new Error("Private state changed while checkpointing"), { code: "EBUSY" });
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(version);
  const ciphertext = Buffer.concat([cipher.update(gzipSync(bytes, { level: 1 })), cipher.final()]);
  return { digest, data: Buffer.concat([iv, cipher.getAuthTag(), ciphertext]) };
}

export function restoreCheckpoint(root, key, data) {
  if (!Buffer.isBuffer(data) || data.length < 29 || data.length > maxBytes * 2) {
    throw new Error("Invalid checkpoint");
  }
  const cipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
  cipher.setAAD(version);
  cipher.setAuthTag(data.subarray(12, 28));
  const bytes = gunzipSync(Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]), {
    maxOutputLength: maxBytes * 2,
  });
  const files = JSON.parse(bytes.toString());
  if (!Array.isArray(files) || files.length > maxFiles) {
    throw new Error("Invalid checkpoint manifest");
  }
  for (const [path, mode, content] of files) {
    if (
      !valid(path) ||
      !Number.isInteger(mode) ||
      mode !== (mode & 0o700) ||
      typeof content !== "string"
    ) {
      throw new Error("Invalid checkpoint file");
    }
    const parts = path.split("/");
    let parent = root;
    for (const part of parts.slice(0, -1)) {
      parent = join(parent, part);
      if (!lstatSync(parent, { throwIfNoEntry: false })) {
        mkdirSync(parent, { mode: 0o700 });
      }
      if (!lstatSync(parent).isDirectory()) {
        throw new Error("Invalid checkpoint directory");
      }
    }
    writeFileSync(join(root, path), Buffer.from(content, "base64"), { mode, flag: "wx" });
  }
  return createHash("sha256").update(bytes).digest("hex");
}

// This is called only on the newly restored private copy, before starting
// OpenClaw and while holding the PostgreSQL writer lock. The previous
// instance's PID and open SQLite handles cannot exist in this guest.
function retireGuestHandles(root) {
  const path = join(root, "state", "openclaw.sqlite");
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    return;
  }
  const db = new DatabaseSync(path);
  try {
    const has = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
    db.exec("BEGIN IMMEDIATE");
    if (has.get("state_leases")) {
      db.exec("DELETE FROM state_leases WHERE scope='gateway-owner' AND lease_key='global'");
    }
    if (has.get("agent_database_leases")) {
      db.prepare("DELETE FROM agent_database_leases WHERE substr(path,1,length(?))=?").run(
        join(root, "agents") + "/",
        join(root, "agents") + "/",
      );
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

export async function openStore({ root, key, connection, onLost }) {
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new Error("Expected a 32-byte state key");
  }
  const client = new pg.Client({
    ...connection,
    connectionTimeoutMillis: 15000,
    query_timeout: 20000,
    keepAlive: true,
  });
  let closed = false;
  const lost = () => {
    if (!closed) {
      closed = true;
      onLost();
    }
  };
  client.on("error", lost);
  client.on("end", lost);
  let digest;
  async function close() {
    closed = true;
    await client.end();
  }
  try {
    await client.connect();
    const lock = await client.query("SELECT pg_try_advisory_lock(1786640491, 1) AS held");
    if (!lock.rows[0]?.held) {
      throw new Error("This database already has a gateway owner");
    }
    await client.query(
      "CREATE TABLE IF NOT EXISTS openclaw_edge_state (id integer PRIMARY KEY CHECK (id = 1), payload bytea NOT NULL, saved_at timestamptz NOT NULL DEFAULT now())",
    );
    const result = await client.query("SELECT payload FROM openclaw_edge_state WHERE id=1");
    if (result.rowCount) {
      digest = restoreCheckpoint(root, key, result.rows[0].payload);
      retireGuestHandles(root);
    }
  } catch (error) {
    await close();
    throw error;
  }
  let pending;
  async function save() {
    if (closed) {
      throw new Error("Gateway storage closed");
    }
    const snapshot = encodeCheckpoint(root, key, digest);
    try {
      if (!snapshot) {
        await client.query("SELECT 1");
        return false;
      }
      await client.query(
        "INSERT INTO openclaw_edge_state (id,payload) VALUES (1,$1) ON CONFLICT (id) DO UPDATE SET payload=excluded.payload, saved_at=now()",
        [snapshot.data],
      );
      digest = snapshot.digest;
      return true;
    } catch (error) {
      lost();
      throw error;
    }
  }
  return {
    close,
    async checkpoint() {
      if (pending) {
        await pending;
      }
      if (!pending) {
        pending = save().finally(() => {
          pending = undefined;
        });
      }
      return await pending;
    },
  };
}
