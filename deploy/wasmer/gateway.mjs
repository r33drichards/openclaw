import { isMainThread, workerData } from "node:worker_threads";

// WASIX subprocesses can run the packaged executable, but do not share
// the gateway's in-memory file metadata. Worker threads do share it.
if (!isMainThread || process.env.EDGE_WASIX_PRIVATE_FS !== "child") {
  await import("./gateway-state.mjs");
  if (!workerData?.openclawWasixReader) {
    const { installReaderTransport } = await import("./sqlite-reader.mjs");
    installReaderTransport();
  }
  if (isMainThread) {
    process.env.EDGE_WASIX_PRIVATE_FS = "child";
  }
}
