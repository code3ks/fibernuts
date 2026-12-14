import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { isDeepStrictEqual } from "node:util";

const genesis = "0x10639e0895502b5688a6be8cf69460d76541bfa4821629d86d62ba0aae3f9606";
const release = "0.11.0-rc2";
const rusd = {
  code_hash: "0x1142755a044bf2ee358cba9f2da187ce928c91cd4dc8692ded0337efa677d21a",
  hash_type: "type",
  args: "0x878fcc6f1f08d48e87bb1c3b3d5083f23f8a39c5d5c764f253b55b998526439b",
};
const deps = [{
  type_id: {
    code_hash: "0x00000000000000000000000000000000000000000000000000545950455f4944",
    hash_type: "type",
    args: "0x97d30b723c0b2c66e9cb8d4d0df4ab5d7222cbb00d4a9a2055ce2e5d7f0d8b0f",
  },
}];

export function publicIdentity(node, service, expectedKey) {
  const [asset] = node.udt_cfg_infos;
  if (
    !/^0[23][0-9a-f]{64}$/.test(expectedKey) ||
    node.pubkey !== expectedKey || service.public_node_id !== expectedKey ||
    service.tenant_store_root !== "/state/lsp/tenants" ||
    node.chain_hash !== genesis || node.version !== release ||
    node.commit_hash !== "b6f722f-dirty 2026-12-02" ||
    !Array.isArray(node.features) || !node.features.includes("CHANNEL_V2_REQUIRED") ||
    !node.features.includes("TRAMPOLINE_ROUTING_REQUIRED") ||
    node.auto_accept_channel_ckb_funding_amount !== "0x0" ||
    node.udt_cfg_infos.length !== 1 || asset.name !== "RUSD" || asset.auto_accept_amount !== null ||
    !isDeepStrictEqual(asset.script, rusd) || !isDeepStrictEqual(asset.cell_deps, deps)
  ) {
    throw new Error("Unexpected testnet LSP identity");
  }

  // Construct the entire projection here. Never forward RPC envelopes or tenant state.
  return {
    network: "ckb-testnet", chain_hash: genesis, public_node_id: expectedKey,
    fiber_version: release, fiber_commit: node.commit_hash,
    asset: { symbol: "RUSD", decimals: 8, script: rusd },
    registration_enabled: false, automatic_channel_acceptance: false,
    funding_enabled: false, hosted_payments_enabled: false,
  };
}

async function query(method, token) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = "Bearer " + token;
  const response = await fetch("http://127.0.0.1:8227", {
    method: "POST", headers, redirect: "error", signal: AbortSignal.timeout(3500),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [] }),
  });
  if (!response.ok) throw new Error("RPC unavailable");
  const data = await response.json();
  if (data.jsonrpc !== "2.0" || data.id !== 1) throw new Error("Wrong response");
  if (!token && data.error?.code === -32999 && !("result" in data)) return;
  if (!token || "error" in data || !data.result) throw new Error("RPC authorization failed");
  return data.result;
}

export async function probe(token, expectedKey) {
  const [node, service] = await Promise.all([
    query("node_info", token), query("lsp_get_status", token),
    query("node_info"), query("lsp_get_status"),
  ]);
  return publicIdentity(node, service, expectedKey);
}

// Limit traffic per address and globally. The trusted edge replaces X-Real-IP.
function rateLimit() {
  const counts = new Map();
  let start = performance.now();
  let total = 0;
  return (address) => {
    if (performance.now() - start >= 60_000) {
      counts.clear();
      start = performance.now();
      total = 0;
    }
    if (total >= 600) return false;
    const count = counts.get(address) ?? 0;
    if (count >= 60) return false;
    counts.set(address, count + 1);
    total++;
    return true;
  };
}

export function statusServer(read) {
  const allow = rateLimit();
  let snapshot;
  let checked = -Infinity;
  let pending;
  async function refresh() {
    try {
      snapshot = await read();
    } catch {
      snapshot = undefined;
    } finally {
      checked = performance.now();
      pending = undefined;
    }
  }

  return createServer({
    maxHeaderSize: 8192, headersTimeout: 5000, requestTimeout: 5000, keepAliveTimeout: 2000,
  }, async (req, res) => {
    const reply = (code, data) => {
      res.writeHead(code, {
        "Content-Type": "application/json", "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff", "Access-Control-Allow-Origin": "*",
      });
      res.end(JSON.stringify(data));
    };
    if (req.method !== "GET" || !["/healthz", "/v1/info"].includes(req.url) ||
        req.headers["transfer-encoding"] || Number(req.headers["content-length"] ?? 0) !== 0) {
      return reply(404, { error: "not_found" });
    }
    const address = req.headers["x-real-ip"] ?? req.socket.remoteAddress;
    const localCheck = req.socket.remoteAddress === "127.0.0.1" && !req.headers["x-real-ip"];
    if (!localCheck && !allow(address)) {
      res.setHeader("Retry-After", "60");
      return reply(429, { error: "rate_limited" });
    }
    if (performance.now() - checked >= 2000) await (pending ??= refresh());
    if (!snapshot) return reply(503, { status: "unavailable" });
    return reply(200, req.url === "/healthz" ? { status: "ok" } : snapshot);
  });
}

if (import.meta.main) {
  const token = readFileSync("/probe/token", "utf8").trim();
  const expectedKey = readFileSync("/probe/identity", "utf8").trim();
  const server = statusServer(() => probe(token, expectedKey));
  server.maxConnections = 64;
  server.listen(8093, "0.0.0.0");
}
