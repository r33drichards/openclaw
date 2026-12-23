import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const digest = (value) => createHash("sha256").update(value).digest();
// A meta refresh can turn into a same-page navigation when the URL has a fragment.
const retry = "setTimeout(() => location.reload(), 5000)";
const retryHash = digest(retry).toString("base64");

// The listener and gateway share a process. Wait for the loopback gateway
// once on startup. Later event loop stalls must not disable UI assets or
// suspend persistence while the browser has an active WebSocket.
export function createCheckpointPoll({ gatewayReady, checkpoint, setReady, lost }) {
  let checking = false;
  let serving = false;
  let failures = 0;
  return async function poll() {
    if (checking) {
      return;
    }
    checking = true;
    try {
      if (!serving && !(await gatewayReady())) {
        return;
      }
      await checkpoint();
      failures = 0;
      if (!serving) {
        setReady(true);
        serving = true;
      }
    } catch (error) {
      // The writer can create or unlink a rollback journal during the scan.
      // Allow up to twelve polls for a busy writer. Actual connection loss
      // is handled immediately by the PostgreSQL client's onLost callback.
      const busy = error?.code === "EBUSY" || error?.code === "ENOENT";
      if (++failures >= (busy ? 12 : 3)) {
        lost();
      }
      console.warn(busy ? "Checkpoint deferred during write" : "Checkpoint failed");
    } finally {
      checking = false;
    }
  };
}

export async function issueOwnerLink(origin) {
  const dir = new URL("../dist/", import.meta.url);
  const files = readdirSync(dir).filter((file) => /^control-ui-handoff-[\w-]+\.mjs$/.test(file));
  if (files.length !== 1) {
    throw new Error("Missing unique Control UI handoff module");
  }
  const mod = await import(new URL(files[0], dir).href);
  const issue = Object.values(mod).find((fn) => fn?.name === "issueControlUiBrowserHandoff");
  if (!issue) {
    throw new Error("Missing OpenClaw owner handoff function");
  }
  return await issue({ httpUrl: origin + "/", wsUrl: origin.replace(/^http/, "ws") });
}

export function createFront({ origin, root, port, ownerKey, checkpoint, issue = issueOwnerLink }) {
  const host = new URL(origin).host;
  const used = join(root, "edge-bootstrap-used");
  let pairing = false;
  let ready = false;
  const refuse = (res, code = 503) => {
    res.writeHead(code, {
      "Cache-Control": "no-store",
      ...(code === 503 ? { "Retry-After": "5" } : {}),
    });
    res.end();
  };
  async function pair(req, res) {
    const supplied = digest(req.headers.authorization ?? "");
    const authorized = timingSafeEqual(supplied, digest("Bearer " + ownerKey));
    if (req.method !== "POST" || !authorized || req.headers.origin || pairing) {
      return refuse(res, 403);
    }
    pairing = true;
    try {
      const fingerprint = digest(ownerKey).toString("hex");
      if (existsSync(used) && readFileSync(used, "utf8") === fingerprint) {
        return refuse(res, 409);
      }
      const result = await issue(origin);
      writeFileSync(used, fingerprint, { mode: 0o600 });
      // A SQLite writer may be in the middle of a transaction. Keep
      // the handoff private until the same token has been saved.
      for (let attempt = 0; ; attempt++) {
        try {
          await checkpoint();
          break;
        } catch (error) {
          if (attempt >= 3) {
            throw error;
          }
          await delay(250 * (attempt + 1));
        }
      }
      res.writeHead(200, {
        "Cache-Control": "no-store",
        "Content-Type": "application/json",
        "Referrer-Policy": "no-referrer",
      });
      res.end(JSON.stringify(result));
    } catch {
      refuse(res);
    } finally {
      pairing = false;
    }
  }
  function upstream(req, upgrade = false) {
    const headers = { ...req.headers };
    for (const name of Object.keys(headers)) {
      if (
        /^(?:forwarded$|tailscale-|cf-access-|remote-user$|x-remote-user$|x-forwarded-|x-real-ip$|proxy-|connection$|upgrade$|keep-alive$|te$|trailer$)/iu.test(
          name,
        )
      ) {
        delete headers[name];
      }
    }
    headers.host = host;
    headers["x-forwarded-host"] = host;
    headers["x-forwarded-proto"] = "https";
    // A loopback Edge ingress hides the client address. Use a single shared
    // TEST-NET rate-limit subject so it never inherits direct-local privileges.
    const peer = req.socket.remoteAddress;
    headers["x-forwarded-for"] =
      !peer || /^(?:(?:::ffff:)?127\.|::1$)/iu.test(peer) ? "192.0.2.1" : peer;
    if (upgrade) {
      headers.connection = "Upgrade";
      headers.upgrade = "websocket";
    }
    return http.request({
      hostname: "127.0.0.1",
      port,
      path: req.url,
      method: req.method,
      headers,
      agent: false,
    });
  }
  const server = http.createServer((req, res) => {
    // Wasmer gives non-default versions a separate hostname. Only expose
    // readiness there, without forwarding the request to the operator UI.
    if (req.method === "GET" && req.url === "/ready") {
      res.writeHead(ready ? 200 : 503, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        ...(!ready ? { "Retry-After": "5" } : {}),
      });
      res.end(JSON.stringify({ ready }));
      return;
    }
    if (req.headers.host !== host) {
      return refuse(res, 421);
    }
    if (!ready) {
      // A cold guest can spend several minutes starting. Reload the same
      // document so the browser retains the owner handoff in its fragment.
      if (req.method === "GET" && req.headers["sec-fetch-dest"] === "document") {
        res.writeHead(503, {
          "Cache-Control": "no-store",
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": `default-src 'none'; script-src 'sha256-${retryHash}'; frame-ancestors 'none'; base-uri 'none'`,
          "Referrer-Policy": "no-referrer",
          "Retry-After": "5",
        });
        res.end(
          `<!doctype html><meta charset="utf-8"><script>${retry}</script>` +
            '<meta name="viewport" content="width=device-width,initial-scale=1">' +
            '<meta name="color-scheme" content="light dark"><title>Starting OpenClaw</title>' +
            "<h1>Starting OpenClaw</h1><p>The gateway can take a few minutes to start. " +
            "This page will retry automatically.</p>",
        );
        return;
      }
      return refuse(res);
    }
    if (req.url === "/_edge/owner") {
      return void pair(req, res);
    }
    const proxy = upstream(req);
    proxy.on("response", (incoming) => {
      res.writeHead(incoming.statusCode, {
        ...incoming.headers,
        "cache-control": "private, no-store",
      });
      incoming.on("error", () => res.destroy());
      incoming.pipe(res);
    });
    proxy.on("error", () => (res.headersSent ? res.destroy() : refuse(res)));
    res.on("close", () => proxy.destroy());
    req.pipe(proxy);
  });
  server.on("upgrade", (req, socket, head) => {
    if (
      !ready ||
      req.headers.host !== host ||
      req.headers.upgrade?.toLowerCase() !== "websocket" ||
      (req.headers.origin && req.headers.origin !== origin)
    ) {
      return socket.destroy();
    }
    const proxy = upstream(req, true);
    socket.on("error", () => proxy.destroy());
    proxy.on("error", () => socket.destroy());
    proxy.on("response", (resp) => {
      resp.resume();
      socket.destroy();
    });
    proxy.on("upgrade", (response, remote, rest) => {
      const headers = ["HTTP/1.1 101 Switching Protocols"];
      for (const [name, value] of Object.entries(response.headers)) {
        headers.push(name + ": " + value);
      }
      socket.write(headers.join("\r\n") + "\r\n\r\n");
      if (rest.length) {
        socket.write(rest);
      }
      if (head.length) {
        remote.write(head);
      }
      socket.on("close", () => remote.destroy());
      remote.on("error", () => socket.destroy());
      remote.on("close", () => socket.destroy());
      remote.pipe(socket).pipe(remote);
    });
    proxy.end();
  });
  return {
    server,
    setReady(value) {
      ready = value;
    },
  };
}
