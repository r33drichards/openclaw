import { lstatSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isMainThread } from "node:worker_threads";

// OpenClaw starts some workers with a minimal environment. The private root
// belongs to the whole WASIX process and remains visible to those threads.
const privateRoot = "/edge-private";
export const privateFs =
  process.platform === "wasi" &&
  (process.env.EDGE_WASIX_PRIVATE_FS === "1" ||
    (!isMainThread && lstatSync(privateRoot, { throwIfNoEntry: false }) !== undefined));
export const stateDir = privateFs
  ? privateRoot
  : fileURLToPath(new URL("./state", import.meta.url));

if (privateFs) {
  const root = lstatSync(stateDir);
  if (!root.isDirectory() || (root.mode & 0o7777) !== 0o700) {
    throw new Error("Expected a private 0700 guest directory at /edge-private");
  }
  process.env.OPENCLAW_STATE_DIR = stateDir;
}
