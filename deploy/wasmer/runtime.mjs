import "./install.mjs";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

// QuickJS lacks waitAsync. OpenClaw changes shared cancellation and lease
// cells before notifying another worker. In the same thread it also notifies
// without a store to stop observing a completed task. Handle both patterns.
if (process.platform === "wasi" && typeof Atomics.waitAsync !== "function") {
  const pending = new WeakMap();
  const notify = Atomics.notify;
  const address = (array, index) => array.byteOffset + array.BYTES_PER_ELEMENT * index;
  Atomics.notify = (array, index, count = Infinity) => {
    let woken = notify(array, index, count);
    const waiters = pending.get(array.buffer);
    if (waiters && woken < count) {
      for (const waiter of waiters) {
        if (waiter.address === address(array, index)) {
          waiter.finish("ok");
          if (++woken >= count) {
            break;
          }
        }
      }
    }
    return woken;
  };
  Object.defineProperty(Atomics, "waitAsync", {
    configurable: true,
    writable: true,
    value(array, index, expected, timeout = Infinity) {
      const current = Atomics.load(array, index);
      if (current !== expected) {
        return { async: false, value: "not-equal" };
      }
      if (timeout <= 0) {
        return { async: false, value: "timed-out" };
      }
      const deadline = Number.isFinite(timeout) ? performance.now() + timeout : Infinity;
      const value = new Promise((resolve) => {
        const waiters = pending.get(array.buffer) ?? new Set();
        pending.set(array.buffer, waiters);
        let timer;
        const waiter = {
          address: address(array, index),
          finish(result) {
            clearTimeout(timer);
            waiters.delete(waiter);
            resolve(result);
          },
        };
        waiters.add(waiter);
        const check = () => {
          if (Atomics.load(array, index) !== expected) {
            waiter.finish("ok");
          } else if (performance.now() >= deadline) {
            waiter.finish("timed-out");
          } else {
            schedule();
          }
        };
        function schedule() {
          timer = setTimeout(check, Math.min(25, Math.max(1, deadline - performance.now())));
          timer.unref();
        }
        schedule();
      });
      return { async: true, value };
    },
  });
}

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
