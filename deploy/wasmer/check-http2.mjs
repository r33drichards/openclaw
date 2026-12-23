// Run with host Node. Only the response reader runs under WASIX.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { connect, createServer } from "node:http2";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Cross the initial stream flow control window multiple times.
const payload = Buffer.from("openclaw".repeat(32768));
if (process.platform === "wasi") {
  const client = connect("http://127.0.0.1:" + process.argv[2]);
  try {
    const req = client.request({ ":path": "/" });
    req.end();
    let offset = 0;
    for await (const chunk of req) {
      assert.ok(chunk.equals(payload.subarray(offset, offset + chunk.length)));
      offset += chunk.length;
    }
    assert.equal(offset, payload.length);
    console.log("HTTP/2 stream passed", offset);
  } finally {
    client.destroy();
  }
} else {
  assert.ok(process.argv[2], "Usage: node check-http2.mjs openclaw-edge.webc");
  const dir = mkdtempSync(join(tmpdir(), "openclaw-http2-"));
  const server = createServer();
  try {
    copyFileSync(new URL(import.meta.url), join(dir, "client.mjs"));
    server.on("stream", (stream) => {
      stream.respond({ ":status": 200 });
      stream.end(payload);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = String(server.address().port);
    const child = spawn(
      "wasmer",
      [
        "run",
        "--entrypoint",
        "edge",
        "--volume",
        dir + ":/checks",
        "--net=ipv4:allow=127.0.0.1:" + port + "/out",
        resolve(process.argv[2]),
        "--",
        "/checks/client.mjs",
        port,
      ],
      { stdio: "inherit", timeout: 90000 },
    );
    const [code] = await once(child, "exit");
    assert.equal(code, 0);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
