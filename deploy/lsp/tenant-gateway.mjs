import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import { join } from "node:path";
import { channel, MissingPayment } from "./tenant-scope.mjs";
import { checkProvider, Denied, enroll, registry, setSuspended } from "./tenant-registry.mjs";

export const paymentHeaders = {
  "Access-Control-Expose-Headers": "FiberNuts-Payment-Status, FiberNuts-Payment-Receipt",
  "FiberNuts-Payment-Status": "1",
  "FiberNuts-Payment-Receipt": "1",
};

// Only an exact hash-scoped answer can be treated as an absent payment.
export function absentSession(params, error) {
  return error?.code === -32000 && channel(params?.payment_hash) &&
    error.message === `InvalidParameter: Payment session not found: PaymentSessionKey { payment_hash: Hash256(${params.payment_hash}), upstream_tlc_key: None }`;
}

// The operator's registration and liveness credentials never cross the private provider.
export async function fiberRpc(method, params, token, operator) {
  const status = method === "lsp_list_tenants";
  const privileged = method === "lsp_register_tenant" || method === "lsp_evict_tenant" || status;
  if (privileged !== (token === null) || (status && params !== null)) throw new Denied(403);
  const credential = privileged ? operator : token;
  if (typeof credential !== "string" || !/^[A-Za-z0-9_-]+={0,2}$/.test(credential)) {
    throw new Denied(privileged ? 503 : 401);
  }
  const response = await fetch("http://127.0.0.1:8227", {
    method: "POST", redirect: "error",
    signal: AbortSignal.timeout(method === "open_channel_with_external_funding" ? 24_000 : 6000),
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + credential },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: status ? [] : [params] }),
  });
  if (response.status === 401 || response.status === 403) throw new Denied(privileged ? 503 : 401);
  if (!response.ok) throw new Denied(503);
  const raw = await response.text();
  if (privileged && raw.includes(credential.replace(/=+$/, ""))) throw new Denied(502);
  const data = JSON.parse(raw);
  if (JSON.stringify(data) !== raw || data.id !== 1 || data.jsonrpc !== "2.0") throw new Denied(502);
  if (data.error?.code === -32999) throw new Denied(privileged ? 503 : 401);
  if (method === "open_channel_with_external_funding" && data.error?.code === -32000 &&
      typeof data.error.message === "string") {
    const message = data.error.message;
    if (message.startsWith("Failed to build unsigned funding tx: ") ||
        message === "Timeout waiting for unsigned funding tx") throw new Denied(504);
    if (message.startsWith("tenant opening interrupted; retry the same request: ")) throw new Denied(503);
  }
  const message = data.error?.message;
  if (data.error?.code === -32000 && typeof message === "string") {
    if (method === "get_payment" && absentSession(params, data.error)) throw new MissingPayment();
    if (/active tenant limit [0-9]+ reached/.test(message) ||
        /^(global )?watchtower (channel|preimage) quota exceeded (for node )?\(max [0-9]+\)$/.test(message)) throw new Denied(429);
    if (message === "tenant channel opening requires a running Fiber actor" ||
        message === "hosted tenant runtime has no RPC context" ||
        ["Payment admission acknowledgement interrupted:", "Channel actor not found", "Failed to send message to actor",
          "Failed to send channel actor message:", "Failed to spawn actor:", "Ckb Rpc error:", "Peer not found error:",
          "Failed to send tentacle message:", "hosted tenant runtime is busy:"].some(prefix => message.startsWith(prefix))) {
      throw new Denied(503);
    }
  }
  const empty = method === "create_watch_channel" || method === "shutdown_channel";
  if (data.error || (empty ? data.result !== null : !data.result)) throw new Denied(403);
  return data.result;
}

export function gateway({ tls, wallet, ledger, approval, rpc, channels = false, mintNode }) {
  const url = new URL(wallet);
  if (url.origin !== wallet || (url.protocol !== "https:" && !/^http:\/\/127\.0\.0\.1:\d+$/.test(wallet))) {
    throw new Error("Invalid wallet origin");
  }
  const device = registry(ledger, approval, rpc, channels, mintNode);
  let active = false;
  const server = createServer({
    ...tls, maxHeaderSize: 24_576, requestTimeout: 10_000, headersTimeout: 5000, keepAliveTimeout: 2000,
  }, async (req, res) => {
    const reply = (status, data) => {
      res.writeHead(status, {
        "Cache-Control": "no-store", "Content-Type": "application/json",
        "Access-Control-Allow-Origin": wallet, "Access-Control-Allow-Headers": "Authorization, Content-Type",
        "Access-Control-Allow-Methods": "POST", "Access-Control-Max-Age": "600", "X-Content-Type-Options": "nosniff",
        ...(channels && mintNode && status === 200 && paymentHeaders),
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
        if (body.length + chunk.length > (channels ? 262144 : 16384)) throw new Denied(413);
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
  } else if (["serve", "serve-channels", "serve-payments"].includes(action)) {
    const port = Number(new URL(approval.origin).port || 443);
    const server = gateway({
      ledger, approval, channels: action !== "serve",
      mintNode: action === "serve-payments" ? file("mint-node") : undefined,
      wallet: file("wallet-origin"), tls: { key: file("tls.key"), cert: file("tls.crt") },
      rpc: async (method, params, token, guard) => {
        const status = await fetch("http://127.0.0.1:8093/v1/info", {
          redirect: "error", signal: AbortSignal.timeout(3000),
        });
        if (!status.ok) throw new Denied(503);
        checkProvider(await status.json(), approval.node);
        // A short payment authorization can expire during the provider check.
        guard?.();
        return fiberRpc(method, params, token, token ? null :
          file(method === "lsp_list_tenants" ? "status.token" : "registration.token"));
      },
    });
    server.listen(port, "127.0.0.1");
  } else {
    throw new Error("Expected enroll, serve, serve-channels, serve-payments, suspend or reapprove");
  }
}
