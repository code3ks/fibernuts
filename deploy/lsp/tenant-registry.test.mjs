import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fiberRpc } from "./tenant-gateway.mjs";
import { checkProvider, Denied, enroll, registry, setSuspended } from "./tenant-registry.mjs";

// Synthetic enrollment. FNN checks the inner secp256k1 proof in the opt-in drill.
const hash = () => randomBytes(32).toString("hex");
const digest = token => createHash("sha256").update(token).digest("hex");
const encode = obj => Buffer.from(JSON.stringify(obj)).toString("base64url");
const header = encode({ alg: "ES256", typ: "fibernuts-tenant+jws" });
const denied = status => error => error instanceof Denied && error.status === status;
const chain = "0x10639e0895502b5688a6be8cf69460d76541bfa4821629d86d62ba0aae3f9606";
const asset = {
  codeHash: "0x1142755a044bf2ee358cba9f2da187ce928c91cd4dc8692ded0337efa677d21a", hashType: "type",
  args: "0x878fcc6f1f08d48e87bb1c3b3d5083f23f8a39c5d5c764f253b55b998526439b",
};

function fixture(t, onRead, channels = false) {
  const dir = mkdtempSync(join(tmpdir(), "fibernuts-device-"));
  const path = join(dir, "test.sqlite");
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const key = publicKey.export({ format: "jwk" });
  const device = "04" + [key.x, key.y].map(c => Buffer.from(c, "base64url").toString("hex")).join("");
  const approval = { node: "02" + hash(), root: "03" + hash(), profile: hash(), tenant: hash(),
    device, context: hash(), origin: "https://private.example" };
  const { node, root, profile, tenant, context, origin } = approval;
  const calls = [];
  const token = hash();
  const rpc = async (method, params, credential) => {
    calls.push(method);
    if (method === "lsp_register_tenant") {
      assert.equal(credential, null);
      assert.deepEqual(Object.keys(params).sort(), ["request_id", "root_signer_pubkey", "signature", "signed_at"]);
      return { tenant: { root_signer_pubkey: root, tenant_id: tenant }, access_token: token,
        expires_at_ms: "0x" + (Date.now() + 3_600_000).toString(16) };
    }
    assert.ok(credential === (method === "lsp_list_tenants" ? null : token));
    const result = await onRead?.(method, params);
    return result === undefined ? { channels: [] } : result;
  };
  enroll(path, approval);
  let db = registry(path, approval, rpc, channels);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const signBody = p => {
    const input = header + "." + encode(p);
    const sig = sign("sha256", Buffer.from(input), { key: privateKey, dsaEncoding: "ieee-p1363" });
    return input + "." + sig.toString("base64url");
  };
  const message = (previous = null, overrides = {}) => {
    const issued = Date.now();
    return { node, profile, context, tenant, aud: origin, chain, asset, unit: "rusd", mint: "https://mint.fibernuts.xyz",
      issued, expires: issued + 30_000, previous, id: hash(), method: "register", bearer: null,
      params: { root_signer_pubkey: root, request_id: "0x" + hash(),
        signature: hash() + hash(), signed_at: "0x" + issued.toString(16) }, ...overrides };
  };
  const reserve = (previous, params) => message(previous, {
    method: "reserve_opening", bearer: digest(token),
    params: params ?? { intent: { chain, asset, tenant, operation: hash().slice(0, 32),
      counterparty: node, amount: "1000000", expires: Date.now() + 60_000 }, fingerprint: hash() },
  });
  return { path, approval, calls, token, message, reserve,
    send: (p, auth = null) => db.handle(signBody(p), auth),
    restart({ legacy = false } = {}) {
      db.close();
      if (legacy) {
        const old = new DatabaseSync(path);
        try {
          old.exec("ALTER TABLE device DROP COLUMN bearer_expires");
        } finally {
          old.close();
        }
      }
      db = registry(path, approval, rpc, channels);
    },
  };
}

test("registration credential failures belong to the provider, tenant failures to the device", async t => {
  for (const response of [
    new Response(null, { status: 401 }), new Response(null, { status: 403 }),
    Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32999 } }),
  ]) {
    const fetch = t.mock.method(globalThis, "fetch", async () => response.clone());
    await assert.rejects(fiberRpc("lsp_register_tenant", {}, null, "synthetic"), denied(503));
    await assert.rejects(fiberRpc("list_channels", {}, "synthetic", null), denied(401));
    fetch.mock.restore();
  }
});

test("registration never relays the operator credential to the tenant", async t => {
  const operator = "synthetic-operator-only==";
  let reply;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    assert.ok(init.headers.Authorization === "Bearer " + operator);
    return Response.json({ jsonrpc: "2.0", id: 1, result: reply });
  });
  for (const echo of [
    { access_token: operator }, { access_token: operator.slice(0, -2) },
    { access_token: "synthetic-tenant", tenant: { details: "Bearer " + operator } },
  ]) {
    reply = echo;
    await assert.rejects(fiberRpc("lsp_register_tenant", {}, null, operator), denied(502));
  }
});

test("an older ledger retains the replay cursor, approval, hold and reservation across renewal", async t => {
  const { path, approval, message, reserve, send, token, restart, calls } = fixture(t);
  const p = message();
  await send(p);
  const locked = reserve(p.id);
  await send(locked, token);
  restart({ legacy: true });
  await assert.rejects(send(reserve(locked.id, locked.params), token), denied(401));
  await assert.rejects(send(message()), denied(409));
  await assert.rejects(send(message(locked.id, { params: p.params })), denied(409));
  assert.throws(() => registry(path, { ...approval, profile: hash() }), denied(403));
  setSuspended(path, approval, true);
  restart({ legacy: true });
  await assert.rejects(send(message(locked.id)), denied(423));
  assert.deepEqual(calls, ["lsp_register_tenant", "list_channels"]);
  setSuspended(path, approval, false);
  const fresh = message(locked.id);
  await send(fresh);
  const changed = reserve(fresh.id, { ...locked.params, fingerprint: hash() });
  await assert.rejects(send(changed, token), denied(409));
  assert.equal((await send(reserve(changed.id, locked.params), token)).result, locked.params.fingerprint);
});

test("a proof rejected on hold cannot become valid on reapproval in the same clock tick", async t => {
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { path, approval, message, send, restart, calls } = fixture(t);
  setSuspended(path, approval, true);
  const blocked = message();
  await assert.rejects(send(blocked), denied(423));
  setSuspended(path, approval, false);
  restart();
  await assert.rejects(send(blocked), denied(409));
  await assert.rejects(send(message(null, { params: blocked.params })), denied(409));
  assert.deepEqual(calls, []);
  await send(message());
});

test("device identity and ledger cannot be silently replaced or recreated", t => {
  const { approval, path } = fixture(t);
  assert.throws(() => enroll(path, approval), { code: "EEXIST" });
  assert.throws(() => registry(path, { ...approval, node: "03" + hash() }), denied(403));
  assert.throws(() => setSuspended(path, { ...approval, context: hash() }, true), denied(403));
  assert.throws(() => registry(path + ".missing", approval), { code: "ENOENT" });
  assert.equal(existsSync(path + ".missing"), false);
  const info = { public_node_id: approval.node, chain_hash: chain, network: "ckb-testnet",
    fiber_version: "0.11.0-rc2", fiber_commit: "b6f722f-dirty 2026-12-02",
    asset: { symbol: "RUSD", decimals: 8, script: { code_hash: asset.codeHash, hash_type: "type", args: asset.args } } };
  checkProvider(info, approval.node);
  for (const change of [{ chain_hash: hash() }, { asset: {} }, { public_node_id: hash() }, { fiber_version: "0.10.1" }]) {
    assert.throws(() => checkProvider({ ...info, ...change }, approval.node), denied(503));
  }
});

test("valid device signatures cannot change scope, issue operator RPCs or smuggle parameters", async t => {
  const { calls, message, send, token } = fixture(t);
  const p = message();
  for (const change of [
    { context: hash() }, { node: "02" + hash() }, { profile: hash() }, { tenant: hash() },
    { aud: "https://other.example" }, { unit: "susd" }, { mint: "https://susd.fibernuts.xyz" },
    { chain: "0x" + hash() }, { asset: { ...asset, args: "0x" + hash() } }, { extra: true },
    { issued: p.issued - 31_000, expires: p.issued - 1000 }, { expires: p.expires + 1 },
    { params: { ...p.params, root_signer_pubkey: "03" + hash() } },
    { params: { ...p.params, signature: [p.params.signature] } }, { params: { ...p.params, signed_at: "0x1" } },
    { params: { ...p.params, tenant_id: hash() } },
  ]) await assert.rejects(send({ ...p, ...change }), denied(403));
  assert.deepEqual(calls, []);
  await send(p);
  const auth = { bearer: digest(token), method: "list_channels", params: { include_closed: true } };
  for (const change of [
    { method: "lsp_revoke_tenant_tokens" }, { method: "open_channel" }, { method: "send_payment" },
    { method: "submit_channel_signature" }, { params: { ...auth.params, tenant_id: hash() } },
    { method: "open_channel_with_external_funding" }, { method: "submit_signed_funding_tx" },
    { method: "shutdown_channel" }, { method: "create_watch_channel" }, { method: "channel_online" },
    { method: "get_channel_signing_status", params: { channel_id: hash() } },
  ]) await assert.rejects(send(message(p.id, { ...auth, ...change }), token), denied(403));
  await assert.rejects(send(message(p.id, auth), hash()), denied(401));
  await assert.rejects(send(message(p.id, { ...auth, bearer: digest("other") }), "other"), denied(401));
  assert.deepEqual(calls, ["lsp_register_tenant"]);
});

test("one-use proofs, rollback protection and operator suspension survive a provider restart", async t => {
  const { path, approval, calls, message, send, restart } = fixture(t);
  const p = message();
  await send(p);
  restart();
  await assert.rejects(send(p), denied(409));
  await assert.rejects(send(message(p.id, { params: p.params })), denied(409));
  await assert.rejects(send(message()), denied(409));
  const recover = id => message(null, { method: "head", params: { pending: id } });
  await assert.rejects(send(recover(hash())), denied(409));
  assert.equal((await send(recover(p.id))).result, "after");
  setSuspended(path, approval, true);
  restart();
  await assert.rejects(send(message(p.id)), denied(423));
  assert.deepEqual(calls, ["lsp_register_tenant"]);
  setSuspended(path, approval, false);
  await send(message(p.id));
  assert.equal(calls.length, 2);
});

test("a negative cursor check fences a delayed registration even across restart", async t => {
  const { calls, message, send, restart } = fixture(t);
  const lost = message();
  const check = message(null, { method: "head", params: { pending: lost.id } });
  assert.equal((await send(check)).result, "before");
  restart();
  await assert.rejects(send(lost), denied(409));
  assert.deepEqual(calls, []);
  await send(message());
  assert.deepEqual(calls, ["lsp_register_tenant"]);
});

test("a new device signature cannot substitute different terms or nonces on a pending opening", async t => {
  const { message, send, token, reserve, restart } = fixture(t);
  const p = message();
  await send(p);
  const first = reserve(p.id);
  const { intent, fingerprint } = first.params;
  assert.equal((await send(first, token)).result, fingerprint);
  restart();
  const changed = reserve(first.id, { intent: { ...intent, amount: "2000000" }, fingerprint });
  await assert.rejects(send(changed, token), denied(409));
  const other = reserve(changed.id, { intent, fingerprint: hash() });
  await assert.rejects(send(other, token), denied(409));
  const retry = reserve(other.id, { intent, fingerprint });
  assert.equal((await send(retry, token)).result, fingerprint);
});

test("suspending an in-flight reservation prevents any later write from that approval", async t => {
  const delayed = Promise.withResolvers();
  const { path, approval, token, send, message, restart, reserve } = fixture(t, () => delayed.promise);
  const enrollment = message();
  await send(enrollment);
  const first = reserve(enrollment.id);
  const pending = send(first, token);
  setSuspended(path, approval, true);
  delayed.resolve();
  await assert.rejects(pending, denied(409));
  restart();
  setSuspended(path, approval, false);
  const next = message(first.id);
  await send(next);
  const fresh = reserve(next.id);
  assert.equal((await send(fresh, token)).result, fresh.params.fingerprint);
});

test("a late authentication error cannot suspend a reapproved device", async t => {
  const delayed = Promise.withResolvers();
  const { path, approval, token, send, message } = fixture(t, () => delayed.promise);
  const first = message();
  await send(first);
  const read = message(first.id, { method: "list_channels", params: { include_closed: true }, bearer: digest(token) });
  const rejected = send(read, token);
  setSuspended(path, approval, true);
  setSuspended(path, approval, false);
  delayed.reject(new Denied(401));
  await assert.rejects(rejected, denied(401));
  await send(message(read.id));
});

test("normal expiry during a tenant RPC still permits renewal without operator intervention", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const delayed = Promise.withResolvers();
  const { token, send, message, restart } = fixture(t, () => delayed.promise);
  const first = message();
  await send(first);
  restart();
  now += 3_599_500;
  const read = message(first.id, { method: "list_channels", params: { include_closed: true }, bearer: digest(token) });
  const result = send(read, token);
  now += 500;
  delayed.reject(new Denied(401));
  await assert.rejects(result, denied(401));
  await send(message(read.id));
});

test("a reservation RPC that returns after the signed request expires does not bind an opening", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const delayed = Promise.withResolvers();
  const { token, send, message, reserve } = fixture(t, () => delayed.promise);
  const first = message();
  await send(first);
  const expired = reserve(first.id);
  const late = send(expired, token);
  now = expired.expires;
  delayed.resolve();
  await assert.rejects(late, denied(409));
  const next = reserve(expired.id);
  assert.equal((await send(next, token)).result, next.params.fingerprint);
});

function syntheticRequest(node, lock, script) {
  const key = () => "02" + hash();
  const nonce = () => "0x" + key() + key();
  return {
    pubkey: node, public: false, funding_amount: "0xf4240", funding_udt_type_script: script,
    shutdown_script: lock, funding_lock_script: lock, funding_lock_script_cell_deps: [],
    commitment_delay_epoch: "0x10000000001", commitment_fee_rate: "0x3e8", funding_fee_rate: "0x3e8",
    tlc_expiry_delta: null, tlc_min_value: null, tlc_fee_proportional_millionths: null,
    max_tlc_value_in_flight: null, max_tlc_number_in_flight: null,
    external_channel_signer: { v2_nonces: Array.from({ length: 64 }, nonce),
      base_public_keys: { funding_pubkey: key(), tlc_base_key: key() },
      first_commitment_point: key(), second_commitment_point: key(),
      commitment_nonce: nonce(), next_commitment_nonce: nonce(), revocation_nonce: nonce(),
      channel_announcement_nonce: null },
  };
}

test("an expired opening can read a cached proposal but needs fresh approval for any dispatch", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const channel_id = "0x" + hash();
  const proposal = { channel_id, opening_context: {}, unsigned_funding_tx: { witnesses: ["0x"] } };
  const { reserve, message, send, calls, token, approval, restart } = fixture(t, method => {
    if (method === "list_channels") return { channels: [] };
    assert.equal(method, "open_channel_with_external_funding");
    return proposal;
  }, true);
  const first = message();
  await send(first);
  let head = first.id;
  const dispatch = (method, params) => {
    const call = message(head, { method, params, bearer: digest(token) });
    head = call.id;
    return send(call, token);
  };
  const { intent } = reserve(head).params;
  const request = syntheticRequest(approval.node, { code_hash: "0x" + hash(), hash_type: "type", args: "0x01" },
    { code_hash: asset.codeHash, hash_type: asset.hashType, args: asset.args });
  const open = overrides => dispatch("open_channel_with_external_funding", { intent, request, supersedes: null, ...overrides });
  now = intent.expires;
  await assert.rejects(open({ recover_only: true }), denied(409));
  await assert.rejects(open(), denied(409));
  assert.equal(calls.includes("open_channel_with_external_funding"), false);
  const renewed_until = now + 5000;
  assert.deepEqual(JSON.parse((await open({ renewed_until })).result), proposal);
  restart();
  now = renewed_until;
  await assert.rejects(open({ recover_only: true, request: { ...request, funding_fee_rate: "0x1" } }), denied(409));
  assert.deepEqual(JSON.parse((await open({ recover_only: true })).result), proposal);
  const renewal = { operation: intent.operation, channel_id, expires: now + 5000 };
  await assert.rejects(dispatch("renew_opening", { ...renewal, channel_id: "0x" + hash() }), denied(409));
  await dispatch("renew_opening", renewal);
  restart();
  await dispatch("renew_opening", renewal);
  await assert.rejects(dispatch("renew_opening", { ...renewal, expires: now + 6000 }), denied(409));
  assert.equal(calls.filter(m => m === "open_channel_with_external_funding").length, 1);
});

test("channel opt-in binds exact attempts and scopes status without exposing operator data", async t => {
  const channel_id = "0x" + hash();
  const funding_tx_hash = "0x" + hash();
  const script = { code_hash: asset.codeHash, hash_type: "type", args: asset.args };
  const lock = { code_hash: "0x" + hash(), hash_type: "type", args: "0xaabb" };
  const proposal = { channel_id, opening_context: { local_amount: "0xf4240", remote_amount: "0x0" },
    unsigned_funding_tx: { witnesses: ["0x", "0xaa"] } };
  let rows = [], pending = [];
  const nextId = "0x" + hash();
  const opening = Promise.withResolvers();
  const funding = Promise.withResolvers();
  const { reserve, message, send, calls, token, approval, restart, path } = fixture(t, (method, params) => {
    if (method === "list_channels") return { channels: params.only_pending ? pending : rows };
    if (method === "lsp_list_tenants") return { tenants: [{ tenant_id: hash() }, {
      tenant_id: approval.tenant, root_signer_pubkey: approval.root,
      channels: [{ channel_id, funding_udt_type_script: script, online: true }],
    }] };
    if (method === "open_channel_with_external_funding") {
      if (calls.filter(m => m === method).length > 1) return { ...proposal, channel_id: nextId };
      assert.deepEqual(params, request);
      rows = [{ channel_id, state: { state_name: "ChannelReady" } }];
      return opening.promise;
    }
    if (method === "submit_signed_funding_tx") {
      assert.deepEqual(Object.keys(params).sort(), ["channel_id", "signed_funding_tx"]);
      return funding.promise;
    }
    if (method === "shutdown_channel") return null;
    throw new Error("Unexpected method");
  }, true);
  const first = message();
  await send(first);
  let head = first.id;
  for (const method of ["abandon_channel", "open_channel", "lsp_list_tenants", "lsp_register_tenant", "send_payment"]) {
    await assert.rejects(send(message(head, { method, bearer: digest(token), params: {} }), token), denied(403));
  }
  const dispatch = (method, params) => {
    const p = message(head, { method, params, bearer: digest(token) });
    head = p.id;
    return send(p, token);
  };
  const { intent } = reserve(head).params;
  const { operation } = intent;
  const request = syntheticRequest(approval.node, lock, script);
  const open = params => dispatch("open_channel_with_external_funding", { intent, supersedes: null, request, ...params });
  pending = [{ channel_id, state: { state_name: "NegotiatingFunding" } }];
  await assert.rejects(open(), denied(409));
  pending = [];
  await assert.rejects(open({ request: { ...request, public: true } }), denied(403));
  await assert.rejects(open({ request: { ...request, tenant_id: approval.tenant } }), denied(403));
  await assert.rejects(open({ request: { ...request, funding_udt_type_script: lock } }), denied(403));
  const interrupted = assert.rejects(open(), denied(409));
  await new Promise(setImmediate);
  const resumed = open();
  await new Promise(setImmediate);
  opening.resolve(proposal);
  await interrupted;
  assert.deepEqual(JSON.parse((await resumed).result), proposal);
  restart();
  assert.deepEqual(JSON.parse((await open()).result), proposal);
  await assert.rejects(open({ request: { ...request, funding_fee_rate: "0x1" } }), denied(409));
  await assert.rejects(open({ intent: reserve(head).params.intent, request: syntheticRequest(approval.node, lock, script) }), denied(409));
  assert.equal(calls.filter(m => m === "open_channel_with_external_funding").length, 1);
  await assert.rejects(dispatch("channel_online", { channel_id: "0x" + hash() }), denied(403));
  assert.equal((await dispatch("channel_online", { channel_id })).result, "true");
  const act = (method, args) => dispatch(method, { operation, request: { channel_id, ...args } });
  await assert.rejects(act("create_watch_channel", { local_settlement_key: "forbidden" }), denied(403));
  const submit = (signature, other = "0xaa") => dispatch("submit_signed_funding_tx",
    { operation, funding_tx_hash, request: { channel_id, signed_funding_tx: { witnesses: [signature, other] } } });
  const witness = "0x" + hash();
  await assert.rejects(submit(witness, "0xbb"), denied(403));
  await assert.rejects(submit("0x5500000010000000550000005500000041000000" + "00".repeat(65)), denied(403));
  const earlier = assert.rejects(submit(witness), denied(409));
  const retry = submit(witness);
  funding.resolve({ channel_id, funding_tx_hash });
  await earlier;
  const receipt = await retry;
  restart();
  assert.equal((await submit(witness)).result, receipt.result);
  await assert.rejects(submit("0x" + hash()), denied(409));
  assert.equal(calls.filter(m => m === "submit_signed_funding_tx").length, 1);
  await assert.rejects(act("shutdown_channel", { force: false, close_script: script, fee_rate: "0x1" }), denied(403));
  await act("shutdown_channel", { force: true });
  restart();
  await act("shutdown_channel", { force: true });
  assert.equal(calls.filter(m => m === "shutdown_channel").length, 1);
  await assert.rejects(act("shutdown_channel", { force: false, close_script: lock, fee_rate: "0x1" }), denied(409));
  const replacement = { intent: reserve(head).params.intent, supersedes: channel_id,
    request: syntheticRequest(approval.node, lock, script) };
  rows = [];
  await assert.rejects(open(replacement), denied(409));
  pending = [{ channel_id, state: { state_name: "NegotiatingFunding" } }];
  await assert.rejects(open(replacement), denied(409));
  assert.equal(calls.filter(m => m === "open_channel_with_external_funding").length, 1);
  pending = [];
  rows = [{ channel_id, pubkey: approval.node, is_public: false, is_one_way: false, is_acceptor: false,
    channel_features: "0x1", channel_outpoint: funding_tx_hash + "00000000", pending_tlcs: [],
    local_balance: "0xf4240", remote_balance: "0x0", offered_tlc_balance: "0x0", received_tlc_balance: "0x0",
    funding_udt_type_script: script, shutdown_transaction_hash: "0x" + hash(),
    state: { state_name: "Closed", state_flags: "UNCOOPERATIVE_LOCAL|WAITING_ONCHAIN_SETTLEMENT" } }];
  await assert.rejects(open(replacement), denied(409));
  rows[0].state.state_flags = "UNCOOPERATIVE_LOCAL";
  const complete = rows[0];
  for (const mismatch of [{ local_balance: "0x1" }, { offered_tlc_balance: "0x1" },
    { channel_outpoint: "0x" + hash() + "00000000" }, { is_acceptor: true }]) {
    rows = [{ ...complete, ...mismatch }];
    await assert.rejects(open(replacement), denied(409));
  }
  rows = [complete];
  assert.equal(JSON.parse((await open(replacement)).result).channel_id, nextId);
  const db = new DatabaseSync(path);
  try {
    const rows = [db.prepare("SELECT * FROM openings").all(), db.prepare("SELECT * FROM actions").all(),
      db.prepare("SELECT * FROM receipts").all()];
    assert.ok(!JSON.stringify(rows).includes(witness) && !JSON.stringify(rows).includes(token));
  } finally { db.close(); }
});

test("only reviewed unit-returning RPCs accept null success", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ jsonrpc: "2.0", id: 1, result: null }));
  for (const method of ["create_watch_channel", "shutdown_channel"]) {
    assert.equal(await fiberRpc(method, {}, "synthetic", null), null);
  }
  await assert.rejects(fiberRpc("submit_signed_funding_tx", {}, "synthetic", null), denied(403));
  await assert.rejects(fiberRpc("lsp_list_tenants", null, "synthetic", null), denied(403));
});
