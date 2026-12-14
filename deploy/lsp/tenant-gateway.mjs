import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import { join } from "node:path";
import { checkProvider, Denied, enroll, registry, setSuspended } from "./tenant-registry.mjs";

// Only the private provider can attach the operator's registration credential.
export async function fiberRpc(method, params, token, operator) {
  const registration = method === "lsp_register_tenant";
  if (registration !== (token === null)) throw new Denied(403);
  const credential = registration ? operator : token;
  if (typeof credential !== "string" || !/^[A-Za-z0-9_-]+={0,2}$/.test(credential)) {
    throw new Denied(registration ? 503 : 401);
  }
  const response = await fetch("http://127.0.0.1:8227", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(6000),
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + credential },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [params] }),
  });
  if (response.status === 401 || response.status === 403) throw new Denied(registration ? 503 : 401);
  if (!response.ok) throw new Denied(503);
  const raw = await response.text();
  // Never forward the registration credential, including its unpadded Biscuit encoding.
  if (registration && raw.includes(credential.replace(/=+$/, ""))) throw new Denied(502);
  const data = JSON.parse(raw);
  if (JSON.stringify(data) !== raw || data.id !== 1 || data.jsonrpc !== "2.0") throw new Denied(502);
  if (data.error?.code === -32999) throw new Denied(registration ? 503 : 401);
  if (data.error || !data.result) throw new Denied(403);
  return data.result;
}

export function gateway({ tls, wallet, ledger, approval, rpc }) {
  const url = new URL(wallet);
  if (url.origin !== wallet || (url.protocol !== "https:" && !/^http:\/\/127\.0\.0\.1:\d+$/.test(wallet))) {
    throw new Error("Invalid wallet origin");
  }
  const device = registry(ledger, approval, rpc);
  let active = false;
  const server = createServer({
    ...tls, maxHeaderSize: 24_576, requestTimeout: 10_000, headersTimeout: 5000, keepAliveTimeout: 2000,
  }, async (req, res) => {
    const reply = (status, data) => {
      res.writeHead(status, {
        "Cache-Control": "no-store", "Content-Type": "application/json",
        "Access-Control-Allow-Origin": wallet, "Access-Control-Allow-Headers": "Authorization, Content-Type",
        "Access-Control-Allow-Methods": "POST", "X-Content-Type-Options": "nosniff",
      });
      res.end(JSON.stringify(data));
    };
    if (req.url !== "/v1/tenant" || req.headers.origin !== wallet ||
        req.headers.host !== new URL(approval.origin).host) return reply(404, {});
    if (req.method === "OPTIONS") return reply(204);
    if (req.method !== "POST" || req.headers["content-type"] !== "application/jose" || req.headers.cookie ||
        req.headersDistinct.authorization?.length > 1) return reply(403, {});
    if (active) return reply(429, {});
    active = true;
    try {
      const auth = req.headers.authorization;
      if (auth !== undefined && !/^Bearer [A-Za-z0-9_-]+={0,2}$/.test(auth)) throw new Denied(401);
      let body = "";
      for await (const chunk of req) {
        if (body.length + chunk.length > 16384) throw new Denied(413);
        body += chunk.toString("utf8");
      }
      const result = await device.handle(body, auth?.slice(7) ?? null);
      reply(200, result);
    } catch (error) {
      reply(error instanceof Denied ? error.status : 503, {});
    } finally {
      active = false;
    }
  });
  server.maxConnections = 16;
  server.on("close", () => device.close());
  return server;
}

if (import.meta.main) {
  process.umask(0o077);
  const dir = process.env.PROVIDER_DIR;
  if (!dir) throw new Error("Missing private provider directory");
  const file = name => readFileSync(join(dir, name), "utf8").trim();
  const ledger = join(dir, "device.sqlite");
  const approval = JSON.parse(file("approval.json"));
  const action = process.argv[2];
  if (action === "enroll") {
    enroll(ledger, approval);
  } else if (action === "suspend" || action === "reapprove") {
    setSuspended(ledger, approval, action === "suspend");
  } else if (action === "serve") {
    const port = Number(new URL(approval.origin).port || 443);
    const server = gateway({
      ledger, approval, wallet: file("wallet-origin"), tls: { key: file("tls.key"), cert: file("tls.crt") },
      rpc: async (method, params, token) => {
        const status = await fetch("http://127.0.0.1:8093/v1/info", {
          redirect: "error", signal: AbortSignal.timeout(3000),
        });
        if (!status.ok) throw new Denied(503);
        checkProvider(await status.json(), approval.node);
        return fiberRpc(method, params, token, token ? null : file("registration.token"));
      },
    });
    server.listen(port, "127.0.0.1");
  } else {
    throw new Error("Expected enroll, serve, suspend or reapprove");
  }
}
