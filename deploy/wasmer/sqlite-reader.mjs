// Transport only. The built OpenClaw worker still implements requests,
// read-only policy, result framing, cleanup and error handling.
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { Worker, parentPort, workerData } from "node:worker_threads";

const entry = "/app/dist/infra/sqlite-readonly-location.worker.js";
const childArg = "--openclaw-sqlite-readonly-child";
const readyArg = "--openclaw-sqlite-readonly-ready";

function send(port, value, callback) {
  try {
    port.postMessage(value);
  } catch (error) {
    if (!callback) {
      throw error;
    }
    process.nextTick(callback, error);
    return false;
  }
  if (callback) {
    process.nextTick(callback, null);
  }
  return true;
}

function startReader(env) {
  const child = new EventEmitter();
  const worker = new Worker(new URL(import.meta.url), {
    execArgv: [],
    env,
    stdout: true,
    stderr: true,
    workerData: { openclawWasixReader: true },
  });
  child.stdout = worker.stdout;
  child.stderr = worker.stderr;
  child.connected = true;
  child.exitCode = null;
  child.signalCode = null;
  child.send = (value, callback) => send(worker, value, callback);
  child.kill = (signal) => {
    if (!child.connected) {
      return false;
    }
    child.signalCode = signal;
    child.connected = false;
    void worker.terminate().catch((error) => child.emit("error", error));
    return true;
  };
  child.ref = () => worker.ref();
  child.unref = () => worker.unref();
  worker.once("online", () => child.emit("spawn"));
  worker.on("message", (value) => child.emit("message", value));
  worker.on("error", (error) => child.emit("error", error));
  worker.once("exit", (code) => {
    child.connected = false;
    child.exitCode = child.signalCode ? null : code;
    child.emit("exit", child.exitCode, child.signalCode);
    child.emit("close", child.exitCode, child.signalCode);
  });
  return child;
}

export function installReaderTransport() {
  const spawn = childProcess.spawn;
  childProcess.spawn = function (...params) {
    const [executable, args, options] = params;
    // Restrict this to the exact bundled reader's IPC session. The thread
    // shares the gateway's private filesystem and may only load this entry.
    if (
      executable === process.execPath &&
      Array.isArray(args) &&
      args.length === 4 &&
      args[0] === entry &&
      args[1] === childArg &&
      args[2] === "session" &&
      args[3] === readyArg &&
      options?.stdio?.[3] === "ipc" &&
      !options.shell
    ) {
      return startReader(options.env);
    }
    return Reflect.apply(spawn, this, params);
  };
}

if (parentPort && workerData?.openclawWasixReader === true) {
  await import("./runtime.mjs");
  process.argv = [process.execPath, entry, childArg, "session", readyArg];
  process.connected = true;
  process.send = (value, callback) => send(parentPort, value, callback);
  process.disconnect = () => {
    process.connected = false;
    parentPort.close();
  };
  await import(entry);
  parentPort.on("message", (value) => process.emit("message", value));
}
