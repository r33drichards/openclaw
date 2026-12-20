import "./install.mjs";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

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
