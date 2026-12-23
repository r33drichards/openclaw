export function isPackagedWasixGateway() {
  return Boolean(
    process.versions.edge &&
    String(process.platform) === "wasi" &&
    process.env.OPENCLAW_WASMER_EDGE === "1" &&
    process.env.OPENCLAW_STATE_DIR === "/edge-private",
  );
}
