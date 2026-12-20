import { registerHooks } from "node:module";
import * as sqlite from "./sqlite.mjs";

if (process.platform !== "wasi") {
  throw new Error("The Wasmer SQLite preload is only for WASI guests.");
}

const original = process.getBuiltinModule;
if (original("node:sqlite")?.DatabaseSync) {
  throw new Error("This runtime already provides node:sqlite. Use the native module.");
}
const url = new URL("./sqlite.mjs", import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    return specifier === "node:sqlite" ? { url, shortCircuit: true } : next(specifier, context);
  },
});
process.getBuiltinModule = (id) => (id === "node:sqlite" ? sqlite : original(id));
