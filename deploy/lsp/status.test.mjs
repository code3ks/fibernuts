import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { probe, publicIdentity, statusServer } from "./status.mjs";
import { verifyPublic } from "./verify-public.mjs";

// Synthetic RPC fixture with deliberately private fields.
const key = "02" + "11".repeat(32);
const service = {
  public_node_id: key, tenant_store_root: "/state/lsp/tenants", registered_tenants: "0x12",
};
const node = {
  pubkey: key, version: "0.11.0-rc2", commit_hash: "b6f722f-dirty 2026-12-02",
  chain_hash: "0x10639e0895502b5688a6be8cf69460d76541bfa4821629d86d62ba0aae3f9606",
  features: ["CHANNEL_V2_REQUIRED", "TRAMPOLINE_ROUTING_REQUIRED"],
  auto_accept_channel_ckb_funding_amount: "0x0",
  default_funding_lock_script: "synthetic-private",
  udt_cfg_infos: [{
    name: "RUSD", auto_accept_amount: null,
    script: {
      code_hash: "0x1142755a044bf2ee358cba9f2da187ce928c91cd4dc8692ded0337efa677d21a",
      hash_type: "type",
      args: "0x878fcc6f1f08d48e87bb1c3b3d5083f23f8a39c5d5c764f253b55b998526439b",
    },
    cell_deps: [{
      type_id: {
        code_hash: "0x00000000000000000000000000000000000000000000000000545950455f4944",
        hash_type: "type",
        args: "0x97d30b723c0b2c66e9cb8d4d0df4ab5d7222cbb00d4a9a2055ce2e5d7f0d8b0f",
      },
    }],
  }],
};

test("public identity includes only the approved testnet fields", () => {
  assert.deepEqual(publicIdentity(node, service, key), {
    network: "ckb-testnet", chain_hash: node.chain_hash, public_node_id: key,
    fiber_version: node.version, fiber_commit: node.commit_hash,
    asset: { symbol: "RUSD", decimals: 8, script: node.udt_cfg_infos[0].script },
    registration_enabled: false, automatic_channel_acceptance: false,
    funding_enabled: false, hosted_payments_enabled: false,
  });
});

test("release checks use only public GETs and distinguish both issuers from LSP policy", async () => {
  const referenceNode = "02990b2b4c8e8ac58e89108bb80bd268b1012b948b8d06094aeaecdacf8ca66b26";
  const base = publicIdentity({ ...node, pubkey: referenceNode }, { ...service, public_node_id: referenceNode }, referenceNode);
  const info = {
    ...base, registration_enabled: true, funding_enabled: true, hosted_payments_enabled: true,
    hosted_channel_acceptance: true,
  };
  const method = unit => ({ disabled: false, methods: [{ method: "fiber", unit }] });
  const mint = unit => ({
    version: "cdk-mintd/0.18.3", nuts: { 4: method(unit), 5: method(unit), 9: { supported: true } },
  });
  const replies = {
    "https://lsp.fibernuts.xyz/healthz": { status: "ok" },
    "https://lsp.fibernuts.xyz/v1/info": info,
    "https://mint.fibernuts.xyz/v1/info": mint("rusd"),
    "https://susd.fibernuts.xyz/v1/info": mint("susd"),
  };
  const seen = [];
  const request = async (url, options) => {
    seen.push([url, options]);
    return Response.json(replies[url]);
  };
  const ok = { health: "match", hostedLsp: "match", rusdMint: "match", susdMint: "match" };
  assert.deepEqual(await verifyPublic(request), ok);
  assert.deepEqual(seen.map(([url]) => url), Object.keys(replies));
  for (const [, { signal, ...options }] of seen) {
    assert.ok(signal instanceof AbortSignal);
    assert.deepEqual(options, { method: "GET", redirect: "error", credentials: "omit" });
  }
  for (const change of [
    base, { ...info, public_node_id: key }, { ...info, fiber_version: "0.10.1" },
    { ...info, asset: { ...info.asset, symbol: "SUSD" } },
    ...Object.keys(info).filter(field => typeof info[field] === "boolean")
      .map(field => ({ ...info, [field]: !info[field] })),
  ]) {
    replies["https://lsp.fibernuts.xyz/v1/info"] = change;
    assert.deepEqual(await verifyPublic(request), { ...ok, hostedLsp: "mismatch" });
  }
  replies["https://lsp.fibernuts.xyz/v1/info"] = info;
  replies["https://mint.fibernuts.xyz/v1/info"].nuts[5] = method("susd");
  replies["https://susd.fibernuts.xyz/v1/info"].nuts[4].disabled = true;
  assert.deepEqual(await verifyPublic(request), { ...ok, rusdMint: "mismatch", susdMint: "mismatch" });
  assert.deepEqual(await verifyPublic(async () => { throw new Error("synthetic private response"); }),
    { health: "unavailable", hostedLsp: "unavailable", rusdMint: "unavailable", susdMint: "unavailable" });
});

test("fail closed on a different node, build, chain, contract, asset or funding policy", () => {
  const [asset] = node.udt_cfg_infos;
  const other = "03" + "22".repeat(32);
  for (const change of [
    { pubkey: other }, { version: "0.10.1" }, { commit_hash: "unknown" },
    { chain_hash: "0x" + "00".repeat(32) }, { features: ["CHANNEL_V2_REQUIRED"] },
    { auto_accept_channel_ckb_funding_amount: "0x1" }, { udt_cfg_infos: [] },
    { udt_cfg_infos: [asset, asset] },
  ]) assert.throws(() => publicIdentity({ ...node, ...change }, service, key));
  for (const change of [
    { name: "SUSD" }, { auto_accept_amount: "0x0" }, { cell_deps: [] },
    ...["code_hash", "hash_type", "args"].map((field) => ({
      script: { ...asset.script, [field]: "different" },
    })),
  ]) assert.throws(() => publicIdentity({ ...node, udt_cfg_infos: [{ ...asset, ...change }] }, service, key));
  assert.throws(() => publicIdentity(node, { ...service, public_node_id: other }, key));
  assert.throws(() => publicIdentity(node, { ...service, tenant_store_root: "/tmp" }, key));
  assert.throws(() => publicIdentity(node, service, other));
});

test("require authenticated RPC and rejection of anonymous node and LSP reads", async (t) => {
  let anonymousAccess;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "http://127.0.0.1:8227");
    assert.equal(options.redirect, "error");
    const { method, id } = JSON.parse(options.body);
    const reply = { id, jsonrpc: "2.0" };
    if (!options.headers.Authorization && method !== anonymousAccess) {
      return Response.json({ ...reply, error: { code: -32999 } });
    }
    if (options.headers.Authorization) assert.equal(options.headers.Authorization, "Bearer synthetic");
    return Response.json({ ...reply, result: method === "node_info" ? node : service });
  });
  assert.equal((await probe("synthetic", key)).public_node_id, key);
  for (anonymousAccess of ["node_info", "lsp_get_status"]) await assert.rejects(probe("synthetic", key));
});

test("reject mismatched RPC envelopes and ambiguous authorization results", async (t) => {
  let change;
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    const { method, id, jsonrpc } = JSON.parse(options.body);
    if (!options.headers.Authorization) return Response.json({ id, jsonrpc, error: { code: -32999 } });
    const result = method === "node_info" ? node : service;
    return Response.json({ id, jsonrpc, result, ...change });
  });
  for (change of [{ id: 2 }, { jsonrpc: "1.0" }, { error: { code: -32999 } }, { result: null }]) {
    await assert.rejects(probe("synthetic", key));
  }
});

async function listen(t, read) {
  const server = statusServer(read);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return "http://127.0.0.1:" + server.address().port;
}

test("private, malformed and mutating requests never reach Fiber", async (t) => {
  let reads = 0;
  const origin = await listen(t, async () => { reads++; return {}; });
  for (const route of ["/", "/rpc", "/healthz?token=synthetic", "/v1/info/"]) {
    assert.equal((await fetch(origin + route)).status, 404);
  }
  assert.equal((await fetch(origin + "/v1/info", { method: "POST", body: "synthetic" })).status, 404);
  assert.equal(reads, 0);
});

test("failed RPC checks return no internal error, identity or credentials", async (t) => {
  const origin = await listen(t, async () => { throw new Error("synthetic-private"); });
  for (const route of ["/healthz", "/v1/info"]) {
    const response = await fetch(origin + route);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { status: "unavailable" });
  }
});

test("discard stale identity on a failed refresh and recover on a fresh check", async (t) => {
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  let reads = 0;
  const identity = publicIdentity(node, service, key);
  const origin = await listen(t, async () => {
    if (++reads === 2) throw new Error("synthetic-private");
    return identity;
  });
  const info = () => fetch(origin + "/v1/info");
  assert.deepEqual(await (await info()).json(), identity);
  clock = 2000;
  assert.equal((await info()).status, 503);
  clock = 3999;
  assert.deepEqual(await (await info()).json(), { status: "unavailable" });
  clock = 4000;
  assert.deepEqual(await (await info()).json(), identity);
  assert.equal(reads, 3);
});

test("coalesce status probes and cap traffic per address without blocking local health", async (t) => {
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  let reads = 0;
  const origin = await listen(t, async () => { reads++; return publicIdentity(node, service, key); });
  const request = (ip) => fetch(origin + "/healthz", { headers: { "X-Real-IP": ip } });
  for (let i = 0; i < 60; i++) assert.equal((await request("192.0.2.1")).status, 200);
  assert.equal((await request("192.0.2.1")).status, 429);
  assert.equal((await request("192.0.2.2")).status, 200);
  const local = await fetch(origin + "/healthz");
  assert.deepEqual(await local.json(), { status: "ok" });
  assert.equal(reads, 1);
  clock = 60_000;
  assert.equal((await request("192.0.2.1")).status, 200);
  assert.equal(reads, 2);
});
