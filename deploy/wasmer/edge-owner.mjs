// Run from the host, outside the Wasmer package. Never log the launch URL.
import { closeSync, openSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const {
  values: { origin, out },
} = parseArgs({ options: { origin: { type: "string" }, out: { type: "string" } } });
if (!origin || !out || new URL(origin).origin !== origin || !origin.startsWith("https://")) {
  throw new Error(
    "Usage: node edge-owner.mjs --origin https://YOUR-APP.wasmer.app --out /private/path/owner.json",
  );
}
const directory = realpathSync(dirname(resolve(out)));
const info = statSync(directory);
if ((info.mode & 0o077) !== 0 || info.uid !== process.getuid()) {
  throw new Error("Use an owner-only handoff directory");
}
const output = join(directory, basename(out));
if (
  output.startsWith(fileURLToPath(new URL("../../", import.meta.url)).replace(/\/$/u, "") + sep)
) {
  throw new Error("Save the pairing handoff outside the repository");
}
const secret = process.env.OPENCLAW_EDGE_PAIRING_KEY;
if (!secret || !/^[0-9a-f]{64}$/u.test(secret)) {
  throw new Error("Set OPENCLAW_EDGE_PAIRING_KEY");
}
// Reserve the output before spending a one-time key. A failed attempt
// leaves an empty file so retrying always requires a fresh destination.
const file = openSync(output, "wx", 0o600);
try {
  const res = await fetch(origin + "/_edge/owner", {
    method: "POST",
    redirect: "error",
    headers: { authorization: "Bearer " + secret },
    signal: AbortSignal.timeout(90000),
  });
  if (!res.ok) {
    throw new Error("Owner handoff returned HTTP " + res.status);
  }
  const { browserUrl, expiresAtMs } = await res.json();
  const url = new URL(browserUrl);
  const params = new URLSearchParams(url.hash.slice(1));
  if (
    url.origin !== origin ||
    url.username ||
    url.password ||
    !params.get("bootstrapToken") ||
    params.get("bootstrapProfile") !== "owner" ||
    params.get("gatewayUrl") !== origin.replace(/^https:/u, "wss:") ||
    !Number.isSafeInteger(expiresAtMs) ||
    expiresAtMs <= Date.now()
  ) {
    throw new Error("Unexpected owner handoff target");
  }
  writeFileSync(file, JSON.stringify({ browserUrl, expiresAtMs }) + "\n");
  console.log(
    "Private pairing file written. Open its browserUrl before " +
      new Date(expiresAtMs).toISOString(),
  );
} finally {
  closeSync(file);
}
