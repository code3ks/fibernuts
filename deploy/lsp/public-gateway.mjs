import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { provider } from "../../wallet/src/hosted/provider.ts";
import { parseJson, selfService } from "./self-service.mjs";
import { fiberRpc } from "./tenant-gateway.mjs";
import { checkProvider, Denied } from "./tenant-registry.mjs";
import { requireThat } from "./tenant-scope.mjs";
import { waitForSigning } from "./signing-events.mjs";

const limits = { "/v1/challenge": 256, "/v1/sign-in": 16_384, "/v1/tenant": 262_144,
  "/v1/protection": 1024, "/internal/coverage": 512, "/v1/liquidity": 16 };

// Caddy terminates TLS on the public host, supplies the client address and
// only forwards exact paths. The internal listener has no published port.
export function webService({ site, origin, routes, info }) {
  const window = new Map();
  let reset = 0, active = 0, total = 0, checks = 0;
  const server = createServer({ maxHeaderSize: 24_576, requestTimeout: 12_000, headersTimeout: 5000,
    keepAliveTimeout: 125_000 }, async (req, res) => {
    const reply = (status, value) => {
      res.writeHead(status, {
        "Cache-Control": "no-store", "Content-Type": "application/json", "X-Content-Type-Options": "nosniff",
        "Access-Control-Allow-Origin": site, "Access-Control-Allow-Methods": "POST",
        "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Max-Age": "600",
        ...(req.url === "/v1/tenant" && status === 200 && {
          "Access-Control-Expose-Headers": "FiberNuts-Payment-Status", "FiberNuts-Payment-Status": "1",
        }),
      });
      res.end(JSON.stringify(value));
    };
    const path = req.url;
    if (performance.now() >= reset) {
      reset = performance.now() + 60_000;
      window.clear();
      total = 0;
    }
    const address = req.headers["x-real-ip"] ?? req.socket.remoteAddress;
    const allow = (lane, limit) => {
      const key = lane + address;
      const count = window.get(key) ?? 0;
      if (active >= 24 || total >= 2400 || count >= limit) return false;
      window.set(key, count + 1);
      total++;
      return true;
    };
    if (info && req.method === "GET" && req.headers.host === new URL(origin).host && path.startsWith("/signer/")) {
      const match = /^\/signer\/([a-f0-9]{64})\/(fibernuts_signer\.js|fibernuts_signer_bg\.wasm)$/.exec(path);
      if (!match) return reply(404, {});
      if (!allow("build", 12)) return reply(429, {});
      try {
        const [, digest, name] = match;
        const file = readFileSync("/signer/" + digest + "/" + name);
        if (createHash("sha256").update(file).digest("hex") !== digest) return reply(503, {});
        res.writeHead(200, {
          "Cache-Control": "public, max-age=31536000, immutable",
          "Content-Type": name.endsWith(".js") ? "text/javascript" : "application/wasm",
          "X-Content-Type-Options": "nosniff", "Content-Length": file.length,
        });
        return res.end(file);
      } catch { return reply(404, {}); }
    }
    const status = info && req.method === "GET" && ["/healthz", "/v1/info"].includes(path);
    const internal = path === "/internal/coverage" && req.socket.remoteAddress === "127.0.0.1" &&
      req.headers.host === "127.0.0.1:8095" && Object.hasOwn(routes, path);
    if (!internal && (path === "/internal/coverage" || req.headers.host !== new URL(origin).host || (!status &&
        (!Object.hasOwn(routes, path) || req.headers.origin !== site)))) return reply(404, {});
    if (!status && req.method === "OPTIONS") return reply(204);
    const signup = path === "/v1/challenge" || path === "/v1/sign-in";
    const health = status && path === "/healthz" && req.socket.remoteAddress === "127.0.0.1" &&
      !req.headers["x-real-ip"] && !req.headers.origin;
    if (internal || health) {
      if (checks >= (health ? 17 : 16)) return reply(503, {});
      checks++;
    } else {
      if (!allow(signup ? "signup" : "session", signup ? 30 : 480)) return reply(429, {});
      active++;
    }
    try {
      if (status) {
        const identity = await info();
        return reply(200, path === "/healthz" ? { status: "ok" } : identity);
      }
      const tenant = path === "/v1/tenant";
      const auth = req.headers.authorization;
      requireThat(req.method === "POST" && !req.headers.cookie && !req.headers["content-encoding"] &&
        req.headers["content-type"] === (tenant ? "application/jose" : "application/json") &&
        !(req.headersDistinct.authorization?.length > 1) &&
        (auth === undefined || (tenant && /^Bearer [A-Za-z0-9_-]+={0,2}$/.test(auth))));
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        requireThat(size <= limits[path], 413);
        chunks.push(chunk);
      }
      const body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
      const result = await routes[path](tenant ? body : parseJson(body), auth?.slice(7) ?? null);
      reply(200, result);
    } catch (error) {
      reply(error instanceof Denied ? error.status : 503, {});
    } finally {
      if (internal || health) checks--;
      else active--;
    }
  });
  server.maxConnections = 48;
  return server;
}

export function publicGateway({ dir, site, identity, rpc, limit, coverage, accept, waitForSigning }) {
  requireThat(typeof coverage === "function" && typeof accept === "function");
  const service = selfService({ dir, site, rpc, limit, coverage, accept, waitForSigning, identity });
  const server = webService({
    site, origin: provider.origin,
    routes: {
      "/v1/challenge": async body => {
        await identity();
        return service.challenge(body);
      },
      "/v1/sign-in": async body => {
        await identity();
        return service.signIn(body);
      },
      "/v1/tenant": service.handle,
    },
    info: async () => ({
      ...await identity(), registration_enabled: service.available(), funding_enabled: true, hosted_payments_enabled: true,
      hosted_channel_acceptance: true,
    }),
  });
  const timer = setInterval(() => service.idle().catch(() => {
    console.warn("Unable to release idle sign-ins");
  }), 300_000).unref();
  server.on("close", () => { clearInterval(timer); service.close(); });
  return server;
}

if (import.meta.main) {
  process.umask(0o077);
  const dir = "/accounts";
  const identity = async () => {
    const response = await fetch("http://127.0.0.1:8093/v1/info", {
      redirect: "error", signal: AbortSignal.timeout(4000),
    });
    requireThat(response.ok, 503);
    const info = await response.json();
    checkProvider(info, provider.node);
    return info;
  };
  const server = publicGateway({
    dir, site: "https://fibernuts.xyz", identity, limit: Number(process.env.ACCOUNT_LIMIT), waitForSigning,
    async accept(body, signal) {
      const response = await fetch("http://127.0.0.1:8096/accept", {
        method: "POST", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(23_000)]),
        headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      requireThat(response.status === 200, 503);
      return (await response.json()).channel_id;
    },
    async coverage(channel_id, operation, funding_tx_hash) {
      const response = await fetch("http://127.0.0.1:8095/internal/coverage", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(16_000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ channel_id, operation, funding_tx_hash }),
      });
      requireThat(response.ok && (await response.json()).until > Date.now(), 503);
    },
    async rpc(method, params, token, guard) {
      const operator = token ? null : readFileSync(method === "lsp_list_tenants"
        ? "/probe/token" : "/service/token", "utf8").trim();
      guard?.();
      return fiberRpc(method, params, token, operator);
    },
  });
  server.listen(8094, "0.0.0.0");
}
