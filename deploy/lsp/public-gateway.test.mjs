import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { WebSocketServer } from "ws";
import { JsonRpcTransformers } from "@ckb-ccc/core/advanced";
import { provider } from "../../wallet/src/hosted/provider.ts";
import { acceptor, temporaryId } from "./acceptor.mjs";
import { independentChain, liquidity, monitor, observe } from "./protection.mjs";
import { publicGateway } from "./public-gateway.mjs";
import { waitForSigning } from "./signing-events.mjs";
import { initialize, selfService } from "./self-service.mjs";
import { asset, genesis } from "./tenant-scope.mjs";

const random = (bytes = 32) => randomBytes(bytes).toString("hex");
const site = "https://fibernuts.xyz";
const rusd = { code_hash: asset.codeHash, hash_type: asset.hashType, args: asset.args };
const wallet = { code_hash: "0x" + random(), hash_type: "type", args: "0x" + random(20) };

test("a loopback signing subscription only wakes on this tenant channel and closes on loss or timeout", async t => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  t.after(() => server.close());
  const token = random(), channel_id = "0x" + random();
  for (const mode of ["pending", "disconnect", "other channel"]) {
    const connection = once(server, "connection");
    const event = waitForSigning(channel_id, token, server.address().port);
    const [ws, request] = await connection;
    assert.equal(request.url, "/");
    assert.equal(request.headers.authorization, "Bearer " + token);
    const [raw] = await once(ws, "message");
    assert.deepEqual(JSON.parse(raw.toString()), {
      jsonrpc: "2.0", id: 1, method: "subscribe", params: ["channel_signing", { channel_ids: [channel_id] }],
    });
    const closed = once(ws, "close");
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "sub" }));
    ws.send(JSON.stringify({ jsonrpc: "2.0", method: "subscribe" }));
    const notify = (id, subscription, type) => ws.send(JSON.stringify({
      jsonrpc: "2.0", method: "subscribe", params: { subscription, result: {
        type: "channel_signing", data: { channel_id: id, status: { type } },
      } },
    }));
    notify(channel_id, "sub", "NoSignatureRequired");
    notify(channel_id, "other", "SignatureRequired");
    notify("0x" + random(), "sub", "SignatureRequired");
    if (mode === "pending") notify(channel_id, "sub", "SignatureRequired");
    if (mode === "disconnect") ws.terminate();
    assert.equal(await event, mode === "pending");
    await closed;
  }
});

const directory = t => {
  const dir = mkdtempSync(join(tmpdir(), "hosted-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("signup requires the existing ledger, limits registrations and preserves challenges across restart", t => {
  const dir = directory(t);
  const config = { dir, site, limit: 1 };
  assert.throws(() => selfService(config));
  initialize(dir);
  assert.throws(() => initialize(dir));
  const service = selfService(config);
  const binding = random();
  const first = service.challenge({ binding }, Date.now() - 181000);
  const second = service.challenge({ binding });
  assert.notEqual(first.nonce, second.nonce);
  service.close();
  const restart = selfService(config);
  t.after(() => restart.close());
  assert.throws(() => restart.signIn({ nonce: first.nonce }), { status: 409 });
  assert.throws(() => restart.signIn({ nonce: second.nonce }), { status: 403 });
  const db = new DatabaseSync(join(dir, "accounts.sqlite"));
  db.prepare("INSERT INTO accounts VALUES(?,?,?,?,?)").run(random(), random(), binding, "{}", "{}");
  db.close();
  assert.equal(restart.available(), false);
  assert.deepEqual(restart.challenge({ binding }), { registered: true, binding });
  assert.throws(() => restart.challenge({ binding: random() }), { status: 503 });
});

test("public HTTP routes pin the browser and never expose internal RPC or error details", async t => {
  const dir = directory(t);
  initialize(dir);
  let up = true;
  const server = publicGateway({
    dir, site, identity: async () => {
      if (!up) throw new Error("private diagnostic");
      return { public_node_id: provider.node };
    },
    coverage() {}, accept() {}, rpc: () => assert.fail("No authenticated request"),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const call = (path, { method = "POST", origin = site, body = "{}", headers = {} } = {}) =>
    new Promise((resolve, reject) => {
      const req = request({
        host: "127.0.0.1", port: server.address().port, method, path, agent: false,
        headers: { Host: new URL(provider.origin).host, Origin: origin, "Content-Type": "application/json", ...headers },
      }, res => {
        let data = "";
        res.on("data", chunk => { data += chunk; });
        res.on("end", () => resolve({ status: res.statusCode, data, headers: res.headers }));
      });
      req.on("error", reject);
      req.end(method === "POST" ? body : "");
    });
  const path = "/v1/challenge";
  const binding = random();
  const result = await call(path, { body: JSON.stringify({ binding }) });
  assert.equal(result.status, 200);
  assert.equal(result.headers["access-control-allow-origin"], site);
  assert.equal(result.headers["cache-control"], "no-store");
  assert.equal(JSON.parse(result.data).binding, binding);
  assert.equal((await call(path, { method: "OPTIONS" })).status, 204);
  for (const p of ["/", "/rpc", "/internal/coverage", path + "?q=1"]) assert.equal((await call(p)).status, 404);
  assert.equal((await call(path, { origin: "https://other.invalid" })).status, 404);
  assert.equal((await call(path, { headers: { Host: "wrong.invalid" } })).status, 404);
  assert.equal((await call(path, { body: " ".repeat(257) })).status, 413);
  assert.equal((await call(path, { body: '{"binding":"a","binding":"b"}' })).status, 400);
  const { data } = await call("/v1/info", { method: "GET" });
  assert.equal(JSON.parse(data).registration_enabled, true);
  up = false;
  const unavailable = await call(path);
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.data, "{}");
  for (let i = 0; i < 30; i++) await call(path);
  assert.equal((await call(path)).status, 429);
});

test("only a matching private RUSD offer can receive a zero-RUSD acceptance", async () => {
  const peer = "02" + random();
  const binding = { tenant: random(), operation: random(16), key: "03" + random(), amount: "0x123" };
  const row = { channel_id: temporaryId(binding.key), is_acceptor: true, is_public: false, is_one_way: false,
    pubkey: peer, channel_outpoint: null, funding_udt_type_script: rusd, local_balance: "0x0",
    remote_balance: binding.amount, state: { state_name: "NegotiatingFunding" }, pending_tlcs: [] };
  let change = {}, active = [], dispatched = 0;
  const accepted = "0x" + random();
  const accept = acceptor({
    limit: 1, registered: () => ({ peer, expires: Date.now() + 5000 }),
    async rpc(method, params) {
      if (method === "list_channels") return { channels: params.only_pending ? [{ ...row, ...change }] : active };
      assert.equal(method, "accept_channel");
      assert.deepEqual(params, { temporary_channel_id: row.channel_id, funding_amount: "0x0" });
      dispatched++;
      return { channel_id: accepted };
    },
  });
  const run = () => accept(binding, AbortSignal.timeout(2500));
  for (change of [{ remote_balance: "0x2" }, { is_public: true }, { pubkey: "02" + random() },
    { funding_udt_type_script: null }, { channel_outpoint: "0x" + random() }]) await assert.rejects(run(), { status: 409 });
  change = {};
  active = [row];
  await assert.rejects(run(), { status: 503 });
  assert.equal(dispatched, 0);
  active = [];
  assert.equal(await run(), accepted);
  assert.equal(dispatched, 1);
});

const removed = { id: "0x1", amount: "0xf4240", expiry: "0x2", payment_hash: "0x" + random(),
  status: { Outbound: "RemoveAckConfirmed" } };

test("the largest available single route is measured independently in each direction", () => {
  const row = { state: { state_name: "ChannelReady" }, channel_features: "0x1", enabled: true, pubkey: provider.mintNode,
    funding_udt_type_script: rusd, offered_tlc_balance: "0x0", received_tlc_balance: "0x0",
    pending_tlcs: [], local_balance: "0x50", remote_balance: "0x3" };
  const large = { ...row, local_balance: "0x100", remote_balance: "0x100" };
  assert.deepEqual(liquidity([row, { ...row, remote_balance: "0x5", local_balance: "0x4" }, { ...large, enabled: false },
    { ...large, pubkey: provider.node }, { ...large, pending_tlcs: [{}] }, { ...large, funding_udt_type_script: null }]),
    { outbound: "80", inbound: "5" });
  const refunded = { ...large, pending_tlcs: [removed] };
  assert.deepEqual(liquidity([row, refunded]), { outbound: "256", inbound: "256" });
  for (const change of [{ offered_tlc_balance: "0x1" }, { received_tlc_balance: "0x1" },
    { pending_tlcs: [{ ...removed, status: { Outbound: "RemoveWaitAck" } }] },
    { pending_tlcs: [removed, { ...removed, status: { Inbound: "LocalRemoved" } }] },
    { pending_tlcs: [{ ...removed, payment_hash: null }] }]) {
    assert.deepEqual(liquidity([row, { ...refunded, ...change }]), { outbound: "80", inbound: "3" });
  }
});

test("the observer refuses stale, wrong-network or conflicting chain views", async () => {
  const chain = { get_block_hash: genesis, get_tip_block_number: "0x11", get_block_median_time: Date.now() };
  const head = changes => independentChain(async (url, method) => url === provider.rpc ? chain[method] :
    changes[method] ?? chain[method]).head();
  assert.equal((await head({})).height, 17);
  await assert.rejects(head({ get_block_hash: "0x" + random() }));
  await assert.rejects(head({ get_tip_block_number: "0x1" }));
  chain.get_block_hash = "0x" + random();
  await assert.rejects(head({}));
  chain.get_block_hash = genesis;
  chain.get_block_median_time = Date.now() - 620000;
  await assert.rejects(head({}));
});

test("a protection lease requires a bound live output, adequate recovery and no funding regression", async t => {
  const dir = directory(t);
  initialize(dir);
  const accounts = join(dir, "accounts.sqlite");
  const history = join(dir, "history.sqlite");
  const funding = { ...wallet, code_hash: "0x6c67887fe201ee0c7853f1682c0b77c0e6214044c156c7558269390a8afa6d7c" };
  const input = { tx_hash: "0x" + random(), index: "0x0" };
  const tx = { version: "0x0", cell_deps: [], header_deps: [], witnesses: [],
    inputs: [{ previous_output: input, since: "0x0" }], outputs: [{ capacity: "0x880000000", lock: funding, type: rusd }],
    outputs_data: ["0x01" + "00".repeat(15)] };
  const id = JsonRpcTransformers.transactionTo(tx).hash();
  const channel_id = "0x" + random(), operation = random(16);
  const row = { channel_id, channel_outpoint: id + "00000000", state: { state_name: "AwaitingTxSignatures" },
    channel_features: "0x1", funding_udt_type_script: rusd, pending_tlcs: [] };
  let committed = false, free = false;
  const chain = {
    head: () => ({ height: 50, median: Date.now() }), funding: () => committed,
    live: point => point.tx_hash === id ? { output: tx.outputs[0], data: { content: tx.outputs_data[0] } }
      : { output: { lock: wallet, type: rusd } },
    recovery() { if (!free) throw new Error("No reserve"); },
  };
  const watch = { tx, lock: wallet, channel_id };
  await assert.rejects(observe(watch, [row], chain), /No reserve/);
  free = true;
  row.state = { state_name: "SigningCommitment", state_flags: "OUR_COMMITMENT_SIGNED_SENT|COMMITMENT_SIGNED_SENT" };
  await assert.rejects(observe(watch, [row], chain));
  row.state.state_flags = "OUR_COMMITMENT_SIGNED_SENT|THEIR_COMMITMENT_SIGNED_SENT|COMMITMENT_SIGNED_SENT";
  assert.equal((await observe(watch, [row], chain)).committed, false);
  await assert.rejects(observe(watch, [{ ...row, channel_outpoint: "0x" + random() }], chain));
  await assert.rejects(observe(watch, [{ ...row, pending_tlcs: [{ expiry: Date.now() }] }], chain));
  const db = new DatabaseSync(accounts);
  db.prepare("INSERT INTO watches VALUES(?,?,?,?,?)").run(channel_id, random(), operation, JSON.stringify(tx), JSON.stringify(wallet));
  db.close();
  const open = () => monitor({ accounts, history, channels: () => [row], chain });
  const body = { operation, binding: { channel_id, funding_tx_hash: id }, challenge: random() };
  const observer = open();
  await assert.rejects(observer.protect({ ...body, operation: random(16) }));
  assert.ok((await observer.protect(body)).protected_until > Date.now());
  committed = true;
  row.state.state_name = "ChannelReady";
  const returned = { ...row, offered_tlc_balance: "0x0", received_tlc_balance: "0x0",
    pending_tlcs: [{ ...removed, status: { Inbound: "RemoveAckConfirmed" } }] };
  assert.equal((await observe(watch, [returned], chain)).committed, true);
  await assert.rejects(observe(watch, [{ ...returned, received_tlc_balance: "0x1" }], chain));
  await observer.poll();
  observer.close();
  committed = false;
  row.state.state_name = "AwaitingTxSignatures";
  const restarted = open();
  t.after(() => restarted.close());
  await assert.rejects(restarted.protect(body));
});
