import "./install.mjs";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

// QuickJS can release a temporary before the very next statement. Undici
// wraps its Response in a WeakRef before resolving fetch with ref.deref().
// Keep targets through the current job, as required by AddToKeptObjects.
if (process.platform === "wasi" && new WeakRef({}).deref() === undefined) {
  const kept = new Set();
  const keep = (target) => {
    if (target !== undefined) {
      if (kept.size === 0) {
        queueMicrotask(() => kept.clear());
      }
      kept.add(target);
    }
    return target;
  };
  globalThis.WeakRef = class WeakRef extends globalThis.WeakRef {
    constructor(target) {
      super(target);
      keep(target);
    }
    deref() {
      return keep(super.deref());
    }
  };
}

function unsupported(operation, cause) {
  return Object.assign(new Error(`${operation} unsupported by Wasmer Edge.js`, { cause }), {
    code: "ENOTSUP",
  });
}

if (process.platform === "wasi" && process.versions.node === "24.13.2") {
  const sync = fs.fsyncSync;
  fs.fsyncSync = (fd) => {
    try {
      return sync(fd);
    } catch (error) {
      if (error.code === "EISDIR" && fs.fstatSync(fd).isDirectory()) {
        throw unsupported("Directory fsync", error);
      }
      throw error;
    }
  };
  fs.linkSync = () => {
    throw unsupported("Hard links");
  };
  fs.promises.link = async () => {
    throw unsupported("Hard links");
  };
  fs.link = (source, target, callback) => {
    process.nextTick(callback, unsupported("Hard links"));
  };
  syncBuiltinESMExports();
}
