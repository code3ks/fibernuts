import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { JsonRpcTransformers } from "@ckb-ccc/core/advanced";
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

function fixture(t, onRead, channels = false, mintNode, waitForSigning) {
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
  const rpc = async (method, params, credential, guard) => {
    calls.push(method);
    if (method === "lsp_register_tenant") {
      assert.equal(credential, null);
      assert.deepEqual(Object.keys(params).sort(), ["request_id", "root_signer_pubkey", "signature", "signed_at"]);
      return { tenant: { root_signer_pubkey: root, tenant_id: tenant }, access_token: token,
        expires_at_ms: "0x" + (Date.now() + 3_600_000).toString(16) };
    }
    assert.ok(credential === (method === "lsp_list_tenants" ? null : token));
    const result = await onRead?.(method, params, guard);
    return result === undefined ? { channels: [] } : result;
  };
  enroll(path, approval);
  const open = () => registry(path, approval, rpc, channels, mintNode, undefined, waitForSigning);
  let db = open();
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
    noteAcceptance: (binding, id) => db.noteAcceptance(binding, id),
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
      db = open();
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

test("unsigned funding work is distinguished from wallet scope and authentication errors", async t => {
  let error;
  t.mock.method(globalThis, "fetch", async () => Response.json({ jsonrpc: "2.0", id: 1, error }));
  for (const [message, status] of [
    ["Failed to build unsigned funding tx: CkbRpcError(Http(TimedOut))", 504],
    ["Timeout waiting for unsigned funding tx", 504],
    ["tenant opening interrupted; retry the same request: timeout", 503],
    ["tenant already has a different channel opening for this signer", 403],
  ]) {
    error = { code: -32000, message };
    await assert.rejects(fiberRpc("open_channel_with_external_funding", {}, "synthetic"), denied(status));
    await assert.rejects(fiberRpc("submit_signed_funding_tx", {}, "synthetic"), denied(403));
    error.code = -32999;
    await assert.rejects(fiberRpc("open_channel_with_external_funding", {}, "synthetic"), denied(401));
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

test("a revoked signing poll cannot deliver a late event or establish a subscription", async t => {
  const pending = Promise.withResolvers();
  const { path, approval, token, message, send, calls, restart } = fixture(t, () => pending.promise, true, "02" + hash());
  const enrolled = message();
  await send(enrolled);
  const channel_id = "0x" + hash();
  const bearer = digest(token);
  for (const topic of ["channel_signing", "watchtower_signing"]) {
    const subscription = message(enrolled.id, { method: "subscribe", bearer, params: { topic, channel_id } });
    await assert.rejects(send(subscription, token), denied(403));
  }
  const poll = message(enrolled.id, { method: "get_channel_signing_status", bearer, params: { channel_id } });
  const reply = send(poll, token);
  setSuspended(path, approval, true);
  pending.resolve({ channel_id, status: { type: "SignatureRequired", request_id: "synthetic-late-response" } });
  await assert.rejects(reply, denied(409));
  restart();
  await assert.rejects(send(message(poll.id, { method: "get_watchtower_signing_status", bearer,
    params: { channel_id } }), token), denied(423));
  assert.deepEqual(calls, ["lsp_register_tenant", "get_channel_signing_status"]);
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

test("opening status distinguishes watch-only and commitment aborts and seals only undispatched funding", async t => {
  const channel_id = "0x" + hash(), request_id = "0x" + hash();
  const tx = { version: "0x0", cell_deps: [], header_deps: [], inputs: [], outputs: [], outputs_data: [], witnesses: [] };
  const funding_tx_hash = JsonRpcTransformers.transactionTo(tx).hash();
  const ctx = { local_amount: "0xf4240", remote_amount: "0x0", remote_funding_key: "02" + hash(),
    remote_settlement_key: "03" + hash() };
  const signing = { channel_id, status: { type: "SignatureRequired", transition: "CompleteReceivedCommitment",
    request_id, content: { v2: { channel_id } },
    settlement: { local_amount: ctx.local_amount, remote_amount: ctx.remote_amount, tlcs: [] } } };
  const tower = { channel_id, status: { type: "NoSignatureRequired" } };
  let all = [], pending = [];
  const { path, reserve, message, send, token, approval, calls, restart } = fixture(t, (method, params) => {
    if (method === "list_channels") return { channels: params.only_pending ? pending : all };
    if (method === "open_channel_with_external_funding") return { channel_id, opening_context: ctx, unsigned_funding_tx: tx };
    if (method === "create_watch_channel") return null;
    if (method === "get_channel_signing_status") return signing;
    if (method === "get_watchtower_signing_status") return tower;
    if (method === "submit_channel_signature") throw new Error("lost dispatch reply");
    throw new Error("unexpected method");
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
  const { operation } = intent;
  const script = { code_hash: asset.codeHash, hash_type: asset.hashType, args: asset.args };
  const request = syntheticRequest(approval.node, { code_hash: "0x" + hash(), hash_type: "type", args: "0xaa" }, script);
  await dispatch("open_channel_with_external_funding", { intent, request, supersedes: null });
  const status = async overrides => JSON.parse((await dispatch("get_opening_status",
    { operation, channel_id, signing: true, ...overrides })).result);
  const before = calls.length;
  await assert.rejects(status({ operation: hash() }), denied(409));
  await assert.rejects(status({ channel_id: "0x" + hash() }), denied(409));
  await assert.rejects(status({ signing: 1 }), denied(409));
  await assert.rejects(status({ tenant: approval.tenant }), denied(403));
  assert.equal(calls.length, before);
  const stopped = { channel_id, pubkey: approval.node, is_public: false, is_acceptor: false, is_one_way: false,
    tlc_expiry_delta: "0x0", tlc_fee_proportional_millionths: "0x0",
    state: { state_name: "Closed", state_flags: "FUNDING_ABORTED" }, channel_features: "0x1", enabled: false,
    local_balance: ctx.local_amount, remote_balance: "0x0", pending_tlcs: [], offered_tlc_balance: "0x0",
    received_tlc_balance: "0x0", channel_outpoint: null, funding_udt_type_script: null,
    shutdown_transaction_hash: null, latest_commitment_transaction_hash: null };
  pending = [stopped];
  assert.equal((await status()).unsubmitted, undefined);
  const confirm = async overrides => JSON.parse((await dispatch("confirm_unfunded_opening",
    { operation, channel_id, funding_tx_hash, ...overrides })).result);
  assert.equal(await confirm(), null);
  const keys = request.external_channel_signer.base_public_keys;
  const watch = { operation, request: { channel_id, channel_features: "0x1",
    funding_udt_type_script: script, local_funding_pubkey: keys.funding_pubkey, local_settlement_key_pubkey: keys.tlc_base_key,
    remote_funding_pubkey: ctx.remote_funding_key, remote_settlement_key: ctx.remote_settlement_key,
    settlement_data: signing.status.settlement } };
  await dispatch("create_watch_channel", watch);
  restart();
  assert.equal((await dispatch("create_watch_channel", watch)).result, "null");
  assert.equal(calls.filter(m => m === "create_watch_channel").length, 1);
  assert.deepEqual((await status()).unsubmitted, { operation, channel_id });
  pending = [{ ...stopped, pending_tlcs: [{}] }];
  await assert.rejects(status(), denied(409));
  all = pending = [{ channel_id, state: { state_name: "SigningCommitment" } }];
  const lists = { all: { channels: all }, pending: { channels: pending } };
  assert.deepEqual(await status({ signing: false }), lists);
  assert.deepEqual(await status(), { ...lists, signing, tower });
  await assert.rejects(dispatch("submit_channel_signature", { operation, request: {
    channel_id, request_id, partial_signature: "0x" + hash(), next_material: null } }), /lost dispatch reply/);
  restart();
  all = [];
  pending = [stopped];
  assert.equal((await status()).unsubmitted, undefined);
  for (const wrong of [{ operation: hash() }, { channel_id: "0x" + hash() }, { funding_tx_hash: "0x" + hash() }]) {
    await assert.rejects(confirm(wrong), denied(409));
  }
  all = [stopped];
  assert.equal(await confirm(), null);
  all = pending = [];
  assert.equal(await confirm(), null);
  for (const mismatch of [{ pending_tlcs: [{}] }, { pubkey: "02" + hash() }, { tlc_expiry_delta: "0x1" },
    { latest_commitment_transaction_hash: "0x" + hash() }]) {
    pending = [{ ...stopped, ...mismatch }];
    await assert.rejects(confirm(), denied(409));
  }
  pending = [stopped];
  const other = new DatabaseSync(path);
  try {
    other.prepare("INSERT INTO actions VALUES(?,?,?)").run(operation, "submit_channel_signatureSendCommitmentSigned", hash());
    // A lost funding reply still leaves the pre-dispatch row. A receipt
    // without that row is also insufficient evidence of non-submission.
    for (const table of ["actions", "receipts"]) {
      other.prepare(`INSERT INTO ${table} VALUES(?,?,?)`).run(operation, "submit_signed_funding_tx", funding_tx_hash);
      try {
        assert.equal(await confirm(), null);
      } finally {
        other.prepare(`DELETE FROM ${table} WHERE operation=? AND kind='submit_signed_funding_tx'`).run(operation);
      }
    }
  } finally { other.close(); }
  const expected = { all: { channels: [] }, pending: { channels: pending },
    stopped: { operation, binding: { channel_id, funding_tx_hash } } };
  assert.deepEqual(await confirm(), expected);
  restart();
  assert.deepEqual(await confirm(), expected);
  all = lists.all.channels;
  await assert.rejects(status(), denied(409));
  all = [];
  await assert.rejects(dispatch("open_channel_with_external_funding", { intent, request, supersedes: null }), denied(409));
  await assert.rejects(dispatch("create_watch_channel", watch), denied(409));
  await assert.rejects(dispatch("renew_opening", { operation, channel_id, expires: intent.expires }), denied(409));
  await assert.rejects(dispatch("submit_signed_funding_tx", { operation, funding_tx_hash,
    request: { channel_id, signed_funding_tx: { ...tx, witnesses: ["0x1234"] } } }), denied(409));
  assert.equal(calls.filter(m => m === "submit_signed_funding_tx").length, 0);
});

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

test("two unsigned failures leave only the bound proposal in pending status across restarts", async t => {
  const ids = Array.from({ length: 3 }, () => "0x" + hash());
  const channel_id = ids[2];
  const amount = "0xf4240";
  let pending = [], bound = [], count = 0;
  const { approval, message, reserve, send, token, restart, noteAcceptance } = fixture(t, async (method, params) => {
    if (method === "list_channels") return { channels: params.only_pending ? pending : bound };
    assert.equal(method, "open_channel_with_external_funding");
    const id = ids[count++];
    const binding = { tenant: approval.tenant, operation: intent.operation, amount,
      key: request.external_channel_signer.base_public_keys.tlc_base_key };
    assert.throws(() => noteAcceptance({ ...binding, key: "03" + hash() }, id), denied(409));
    assert.throws(() => noteAcceptance({ ...binding, tenant: hash() }, id), denied(502));
    noteAcceptance(binding, id);
    noteAcceptance(binding, id);
    assert.throws(() => noteAcceptance({ ...binding, amount: "0x1" }, id), denied(409));
    if (id !== channel_id) throw new Denied(504);
    return { channel_id, opening_context: { local_amount: amount, remote_amount: "0x0" }, unsigned_funding_tx: {} };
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
  const open = () => dispatch("open_channel_with_external_funding", { intent, request, supersedes: null });
  const read = async () => JSON.parse((await dispatch("list_channels", { only_pending: true })).result).channels;
  const aborted = id => ({ channel_id: id, pubkey: approval.node, is_public: false, is_one_way: false,
    is_acceptor: false, channel_features: "0x1", channel_outpoint: null, funding_udt_type_script: null,
    state: { state_name: "Closed", state_flags: "FUNDING_ABORTED" }, local_balance: amount, remote_balance: "0x0",
    offered_tlc_balance: "0x0", received_tlc_balance: "0x0", pending_tlcs: [], latest_commitment_transaction_hash: null,
    created_at: "0x123", enabled: false, tlc_expiry_delta: "0x0", tlc_fee_proportional_millionths: "0x0",
    shutdown_transaction_hash: null, failure_detail: "test timeout" });
  for (const id of ids.slice(0, 2)) {
    await assert.rejects(open(), denied(504));
    pending.push(aborted(id));
    restart();
    assert.deepEqual(await read(), pending);
  }
  await open();
  restart();
  bound = [{ channel_id, state: { state_name: "SigningCommitment" } }];
  pending.push(...bound);
  assert.deepEqual(await read(), bound);
  const status = JSON.parse((await dispatch("get_opening_status",
    { operation: intent.operation, channel_id, signing: false })).result);
  assert.deepEqual(status.pending.channels, bound);
  assert.deepEqual(status.all.channels, bound);
  const unknown = aborted("0x" + hash());
  pending = [aborted(channel_id), unknown, ...ids.slice(0, 2).map(aborted)];
  assert.deepEqual(await read(), [aborted(channel_id), unknown]);
  for (const change of [{ pubkey: "03" + hash() }, { channel_outpoint: "0x" + hash() + "00000000" },
    { shutdown_transaction_hash: "0x" + hash() }, { latest_commitment_transaction_hash: "0x" + hash() },
    { local_balance: "0x1" }, { enabled: true }, { pending_tlcs: [{}] }, { remote_balance: "0x1" },
    { funding_udt_type_script: {} }, { state: { state_name: "ChannelReady" } }, { new_field: true }]) {
    pending = [{ ...aborted(ids[0]), ...change }];
    await assert.rejects(read(), denied(409));
  }
  pending = [aborted(ids[0]), aborted(ids[0])];
  await assert.rejects(read(), denied(409));
  assert.equal(count, 3);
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
  let tower = { type: "NoSignatureRequired" };
  const opening = Promise.withResolvers();
  const funding = Promise.withResolvers();
  const { reserve, message, send, calls, token, approval, restart, path } = fixture(t, (method, params) => {
    if (method === "list_channels") return { channels: params.only_pending ? pending : rows };
    if (method === "get_watchtower_signing_status") return { channel_id, status: tower };
    if (method === "submit_watchtower_signature") return { type: "Applied" };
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
  const template = { inputs: [{ since: "0x0" }], outputs: [{ type: script, lock: {}, capacity: "0x100000000" }],
    outputs_data: ["0x" + "00".repeat(16)], witnesses: ["0xaa"] };
  const signed = { ...template, outputs: [{ type: script, lock, capacity: "0xfffffffe" }] };
  const request_id = "0x" + hash();
  const signature = "0x" + hash() + hash() + "01";
  const withdraw = (tx = signed, extra = {}) => act("submit_watchtower_signature",
    { signature, request_id, signed_transaction: tx, ...extra });
  await assert.rejects(withdraw(), denied(409));
  tower = { type: "ExternalFundingRequired", request_id, expires_at_ms: "0x" + (Date.now() + 15000).toString(16),
    content: { key_purpose: { type: "Settlement" }, transaction: template } };
  await assert.rejects(withdraw(signed, { request_id: "0x" + hash() }), denied(409));
  for (const change of [
    { inputs: [...signed.inputs, {}] }, { witnesses: ["0xcc"] }, { outputs_data: ["0xff"] },
    { outputs: [{ ...signed.outputs[0], capacity: "0x1" }] },
    { outputs: [{ ...signed.outputs[0], lock: script }] },
    { outputs: [{ ...signed.outputs[0], type: lock }] },
  ]) await assert.rejects(withdraw({ ...signed, ...change }), denied(403));
  assert.ok(!calls.includes("submit_watchtower_signature"));
  await withdraw();
  restart();
  await assert.rejects(withdraw(signed, { signature: "0x" + hash() + hash() + "00" }), denied(409));
  await withdraw();
  assert.equal(calls.filter(m => m === "submit_watchtower_signature").length, 2);
  rows[0].state.state_flags = "UNCOOPERATIVE_LOCAL";
  await assert.rejects(withdraw(), denied(409));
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
    assert.ok(!JSON.stringify(rows).includes(witness) && !JSON.stringify(rows).includes(token) &&
      !JSON.stringify(rows).includes(signature));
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

async function paymentFixture(t, read, waitForSigning) {
  const channel_id = "0x" + hash();
  const closed = [];
  const funding_tx_hash = "0x" + hash();
  const mintNode = "03" + hash();
  const script = { code_hash: asset.codeHash, hash_type: "type", args: asset.args };
  const lock = { code_hash: "0x" + hash(), hash_type: "type", args: "0x01" };
  const { message, reserve, token, approval, send, ...rest } = fixture(t, async (method, request, guard) => {
    if (method === "open_channel_with_external_funding") return {
      channel_id: closed.length ? "0x" + hash() : channel_id, opening_context: { local_amount: request.funding_amount, remote_amount: "0x0" },
      unsigned_funding_tx: { witnesses: ["0x"] },
    };
    if (method === "submit_signed_funding_tx") return { channel_id, funding_tx_hash };
    if (method === "list_channels") return { channels: request.only_pending ? [] : closed };
    return read(method, request, guard);
  }, true, mintNode, waitForSigning);
  const first = message();
  await send(first);
  let head = first.id;
  const dispatch = (method, params, overrides = {}) => {
    const p = message(head, { method, params, bearer: digest(token), ...overrides });
    if (!overrides.expires && !method.includes("funding")) p.expires = p.issued + 5000;
    if (!Object.keys(overrides).length) head = p.id;
    return send(p, token);
  };
  const { intent } = reserve(head).params;
  const { operation } = intent;
  await dispatch("open_channel_with_external_funding", { intent: { ...intent, amount: "2000000" }, supersedes: null,
    request: { ...syntheticRequest(approval.node, lock, script), funding_amount: "0x1e8480" } });
  const fund = () => dispatch("submit_signed_funding_tx", {
    operation, funding_tx_hash, request: { channel_id, signed_funding_tx: { witnesses: ["0x" + hash()] } },
  });
  const replace = (local_balance, remote_balance, pending_tlcs = []) => {
    closed[0] = { channel_id, local_balance, remote_balance, pubkey: approval.node, is_public: false, is_one_way: false,
      is_acceptor: false, channel_features: "0x1", channel_outpoint: funding_tx_hash + "00000000", pending_tlcs,
      offered_tlc_balance: "0x0", received_tlc_balance: "0x0", funding_udt_type_script: script,
      shutdown_transaction_hash: "0x" + hash(), state: { state_name: "Closed", state_flags: "COOPERATIVE" } };
    return dispatch("open_channel_with_external_funding", { supersedes: channel_id,
      intent: reserve(head).params.intent, request: syntheticRequest(approval.node, lock, script) });
  };
  return { ...rest, approval, token, rows: closed, mintNode, provider: approval.node, script, lock, dispatch, fund, replace,
    scope: { channel_id, operation, payment: hash().slice(0, 32), payment_hash: "0x" + hash() } };
}

test("payment status is scoped to the funded opening and wakes only for an authorized transfer", async t => {
  let idle = true, waits = 0, expire = false, wrongHash = false, malformed = false;
  const { dispatch, scope, script, rows, fund, restart, approval, token, calls } = await paymentFixture(t, method => {
    if (method === "get_channel_signing_status") return { channel_id, status: { type: idle ? "NoSignatureRequired" : "SignatureRequired" } };
    if (method === "get_watchtower_signing_status") return { channel_id, status: { type: "NoSignatureRequired" } };
    if (method === "lsp_list_tenants") return { tenants: malformed ? null : [{ tenant_id: approval.tenant, root_signer_pubkey: approval.root,
      channels: [{ channel_id, funding_udt_type_script: script, online: true }] }] };
    if (method === "get_invoice") return { invoice: { data: { payment_hash: wrongHash && idle ? "0x" + hash() : payment_hash } },
      status: idle ? "Open" : "Received" };
    if (method === "new_invoice") return {};
    throw new Error("Unexpected payment method");
  }, async (id, credential) => {
    assert.equal(id, channel_id);
    assert.equal(credential, token);
    waits++;
    idle = false;
    if (expire) {
      const later = Date.now() + 5001;
      t.mock.method(Date, "now", () => later);
    }
    return { status: "Paid" }; // Event data cannot authorize a release.
  });
  const { operation, channel_id, payment_hash } = scope;
  const opening = { operation, channel_id };
  const status = async params => JSON.parse((await dispatch("get_payment_status", params)).result);
  await assert.rejects(status(opening), denied(409));
  await fund();
  rows.push({ channel_id, state: { state_name: "ChannelReady" } });
  assert.deepEqual(Object.keys(await status(opening)).sort(), ["all", "online", "pending", "signing", "tower"]);
  await assert.rejects(status(scope), denied(409));
  await dispatch("new_invoice", { ...scope, request: { payment_hash, amount: "0xf4240", udt_type_script: script,
    hash_algorithm: "ckb_hash", currency: "Fibt", expiry: "0x384", final_expiry_delta: "0x5265c00", allow_mpp: false } });
  restart();
  const previous = calls.length;
  for (const edit of [{ channel_id: "0x" + hash() }, { operation: hash() }, { payment: hash().slice(0, 32) },
    { payment_hash: "0x" + hash() }]) await assert.rejects(status({ ...scope, ...edit }), denied(409));
  await assert.rejects(status({ ...scope, tenant: hash() }), denied(403));
  assert.equal(calls.length, previous);
  wrongHash = true;
  await assert.rejects(status(scope), denied(502));
  assert.equal(waits, 0);
  wrongHash = false;
  malformed = true;
  await assert.rejects(status(opening), denied(502));
  malformed = false;
  const result = await status(scope);
  assert.equal(result.online, true);
  assert.equal(result.result.status, "Received");
  assert.equal(result.signing.status.type, "SignatureRequired");
  assert.equal(calls.filter(m => m === "get_invoice").length, 3);
  await status(scope);
  assert.equal(waits, 1);
  idle = expire = true;
  await assert.rejects(status(scope), denied(409));
  assert.equal(waits, 2);
  assert.equal(calls.filter(m => m === "get_invoice").length, 5);
  assert.ok(!calls.includes("settle_invoice"));
});

test("a paid invoice waits for the final commitment, but a held or cleared invoice returns immediately", async t => {
  let state = "Received", waits = 0;
  const { dispatch, scope, script, rows, fund, approval } = await paymentFixture(t, method => {
    if (method === "get_channel_signing_status" || method === "get_watchtower_signing_status") {
      return { channel_id, status: { type: "NoSignatureRequired" } };
    }
    if (method === "lsp_list_tenants") return { tenants: [{ tenant_id: approval.tenant, root_signer_pubkey: approval.root,
      channels: [{ channel_id, funding_udt_type_script: script, online: true }] }] };
    if (method === "get_invoice") return { invoice: { data: { payment_hash } }, status: state };
    if (method === "new_invoice") return {};
    throw new Error("Unexpected payment method");
  }, async () => {
    waits++;
    rows[0] = { ...rows[0], pending_tlcs: [] };
    return false; // The event can be lost after the peer clears the TLC.
  });
  const { channel_id, payment_hash } = scope;
  await fund();
  rows.push({ channel_id, state: { state_name: "ChannelReady" }, received_tlc_balance: "0x0", offered_tlc_balance: "0x0",
    pending_tlcs: [{ payment_hash, amount: "0xf4240", id: "0x1", expiry: "0x2", status: { Inbound: "RemoveWaitAck" } }] });
  await dispatch("new_invoice", { ...scope, request: { payment_hash, amount: "0xf4240", udt_type_script: script,
    hash_algorithm: "ckb_hash", currency: "Fibt", expiry: "0x384", final_expiry_delta: "0x5265c00", allow_mpp: false } });
  const status = async () => JSON.parse((await dispatch("get_payment_status", scope)).result);
  assert.equal((await status()).result.status, "Received");
  assert.equal(waits, 0);
  state = "Paid";
  assert.deepEqual((await status()).all.channels[0].pending_tlcs, []);
  assert.equal(waits, 1);
  await status();
  assert.equal(waits, 1);
});

test("only a recorded cooperative shutdown permits the matching closing signature after restart", async t => {
  for (const force of [false, true]) {
    const { scope, lock, dispatch, fund, restart, calls } = await paymentFixture(t, method => {
      if (method === "shutdown_channel") return null;
      if (method === "get_channel_signing_status") return { channel_id, status: pending };
      if (method === "submit_channel_signature") return { type: "Applied" };
      throw new Error("Unexpected method");
    });
    const { operation, channel_id } = scope;
    const request_id = "0x" + hash();
    const pending = { type: "SignatureRequired", transition: "SendClosingSigned", settlement: null, request_id,
      content: { v2: { channel_id }, content: { type: "CooperativeCloseTransaction" } } };
    const request = { channel_id, request_id, partial_signature: "0x" + hash(), next_material: null };
    const submit = () => dispatch("submit_channel_signature", { operation, request });
    await fund();
    await assert.rejects(submit(), denied(409));
    await dispatch("shutdown_channel", { operation, request: force ? { channel_id, force } :
      { channel_id, force, close_script: lock, fee_rate: "0x3e8" } });
    restart();
    await assert.rejects(fund(), denied(409));
    pending.content.content.type = "CommitmentTransaction";
    await assert.rejects(submit(), denied(409));
    pending.content.content.type = "CooperativeCloseTransaction";
    if (force) await assert.rejects(submit(), denied(409));
    else {
      await submit();
      request.partial_signature = "0x" + hash();
      await assert.rejects(submit(), denied(409));
    }
    assert.equal(calls.filter(m => m === "submit_channel_signature").length, force ? 0 : 1);
  }
});

test("a lost RUSD payment cannot be dispatched again, repriced or moved to a different channel", async t => {
  let pending;
  const { dispatch, scope, fund, mintNode, provider, script, restart, calls, replace } = await paymentFixture(t, (method, args) => {
    if (method === "get_channel_signing_status") return { channel_id: scope.channel_id, status: pending };
    if (method === "submit_channel_signature") return { type: "Applied" };
    if (method === "get_payment") return { status: "Inflight" };
    if (method !== "send_payment") throw new Error("Unexpected method");
    if (!args.dry_run) throw new Denied(503);
    return { payment_hash: scope.payment_hash, status: "Created", fee: "0x7" };
  });
  const { payment_hash, channel_id } = scope;
  const probe = { invoice: "fibt10000001" + "a".repeat(150), payment_hash, amount: "0xf4240",
    trampoline_hops: [provider],
    target_pubkey: mintNode, udt_type_script: script, max_parts: "0x1", keysend: false, allow_self_payment: false,
    dry_run: true, max_fee_amount: "0x1388", max_fee_rate: "0x5", tlc_expiry_limit: "0x48190800" };
  const send = (request, change = {}, overrides) => dispatch("send_payment", { ...scope, request, ...change }, overrides);
  await assert.rejects(send(probe), denied(409));
  await fund();
  for (const bad of [{ mint: "https://susd.fibernuts.xyz" }, { unit: "susd" }, { tenant: hash() },
    { expires: Date.now() - 1 }, { expires: Date.now() + 45_000 }]) {
    await assert.rejects(send(probe, {}, bad), denied(403));
  }
  for (const bad of [{ max_parts: "0x2" }, { keysend: true }, { allow_self_payment: true }, { max_fee_amount: "0x1389" },
    { trampoline_hops: undefined }, { trampoline_hops: [mintNode] }, { trampoline_hops: [provider, "02" + hash()] },
    { payment_hash: "0x" + hash() }, { target_pubkey: "02" + hash() }, { udt_type_script: { ...script, args: "0x01" } }]) {
    await assert.rejects(send({ ...probe, ...bad }), denied(403));
  }
  await assert.rejects(send(probe, { channel_id: "0x" + hash() }), denied(409));
  await send(probe);
  const pay = { ...probe, dry_run: false, max_fee_amount: "0x7", max_fee_rate: "0x1" };
  await assert.rejects(send({ ...pay, invoice: pay.invoice + "a" }), denied(409));
  await assert.rejects(send({ ...pay, max_fee_amount: "0x6" }), denied(409));
  await assert.rejects(send(pay), denied(503));
  restart();
  await assert.rejects(send(pay), denied(409));
  await assert.rejects(send(probe, { payment: hash().slice(0, 32) }), denied(409));
  await dispatch("get_payment", { ...scope, request: { payment_hash } });
  await assert.rejects(dispatch("get_invoice", { ...scope, request: { payment_hash } }), denied(403));
  const request = { channel_id, request_id: "0x" + hash(), partial_signature: "0x" + hash(), next_material: null };
  const tlc = { payment_hash, inbound: false, payment_amount: "0xf4240" };
  pending = { type: "SignatureRequired", request_id: request.request_id, content: { v2: { channel_id } },
    transition: "SendCommitmentSigned", settlement: { tlcs: [tlc] } };
  const submit = (edits = {}) => dispatch("submit_payment_signature", { ...scope, request: { ...request, ...edits } });
  await assert.rejects(submit(), denied(409));
  tlc.payment_amount = "0xf4247";
  await submit();
  restart();
  await assert.rejects(submit({ partial_signature: "0x" + hash() }), denied(409));
  assert.equal(calls.filter(m => m === "send_payment").length, 2);
  assert.equal(calls.filter(m => m === "submit_channel_signature").length, 1);
  for (const remote of [false, true]) {
    pending = { ...pending, request_id: "0x" + hash(),
      transition: remote ? "SendCommitmentSigned" : "CompleteReceivedCommitment",
      settlement: { for_remote: remote, local_amount: "0xf4239", remote_amount: "0xf4247", tlcs: [] } };
    await submit({ request_id: pending.request_id });
    if (!remote) await assert.rejects(replace("0xf4239", "0xf4247"), denied(409));
  }
  restart();
  await assert.rejects(replace("0x1e8480", "0x0"), denied(409));
  await assert.rejects(replace("0xf4240", "0xf4240"), denied(409));
  await replace("0xf4239", "0xf4247");
});

test("only a recorded refund with both closing balances can clear a retained RC2 removal", async t => {
  let pending;
  const { dispatch, scope, fund, mintNode, provider, script, restart, replace } = await paymentFixture(t, method => {
    if (method === "get_channel_signing_status") return { channel_id: scope.channel_id, status: pending };
    if (method === "submit_channel_signature") return { type: "Applied" };
    if (method === "send_payment") return { payment_hash: scope.payment_hash, status: "Created", fee: "0x7" };
    throw new Error("Unexpected method");
  });
  const { payment_hash, channel_id } = scope;
  const request = { invoice: "fibt10000001" + "a".repeat(150), payment_hash, amount: "0xf4240",
    trampoline_hops: [provider], target_pubkey: mintNode, udt_type_script: script, max_parts: "0x1",
    keysend: false, allow_self_payment: false, dry_run: true, max_fee_amount: "0x1388",
    max_fee_rate: "0x5", tlc_expiry_limit: "0x48190800" };
  await fund();
  await dispatch("send_payment", { ...scope, request });
  await dispatch("send_payment", { ...scope, request: { ...request, dry_run: false, max_fee_amount: "0x7", max_fee_rate: "0x1" } });
  const removed = { id: "0x0", amount: "0xf4247", payment_hash, expiry: "0x1", status: { Outbound: "RemoveAckConfirmed" },
    forwarding_channel_id: null, forwarding_tlc_id: null };
  const next = (changes = {}) => replace("0x1e8480", "0x0", [{ ...removed, ...changes }]);
  await assert.rejects(next(), denied(409));
  for (const remote of [false, true]) {
    const request_id = "0x" + hash();
    pending = { type: "SignatureRequired", request_id, content: { v2: { channel_id } },
      transition: remote ? "SendCommitmentSigned" : "CompleteReceivedCommitment",
      settlement: { for_remote: remote, local_amount: "0x1e8480", remote_amount: "0x0", tlcs: [] } };
    await dispatch("submit_payment_signature", { ...scope, request: { channel_id, request_id,
      partial_signature: "0x" + hash(), next_material: null } });
    if (!remote) await assert.rejects(next(), denied(409));
  }
  restart();
  for (const changes of [{ status: { Outbound: "RemoveWaitAck" } }, { status: { Inbound: "RemoveAckConfirmed" } },
    { payment_hash: "0x" + hash() }, { amount: "0xf4240" }, { forwarding_tlc_id: "0x1" }]) {
    await assert.rejects(next(changes), denied(409));
  }
  await assert.rejects(replace("0x1e8480", "0x0", [removed, removed]), denied(409));
  await next();
});

test("an expired authorization cannot release a preimage after a slow provider check", async t => {
  let released = false;
  const { dispatch, scope, fund, script } = await paymentFixture(t, (method, _, guard) => {
    if (method === "settle_invoice") {
      const later = Date.now() + 5001;
      t.mock.method(Date, "now", () => later);
      guard();
      released = true;
    }
    return {};
  });
  await fund();
  const { payment_hash } = scope;
  await dispatch("new_invoice", { ...scope, request: { payment_hash, amount: "0xf4240", udt_type_script: script,
    hash_algorithm: "ckb_hash", currency: "Fibt", expiry: "0x384", final_expiry_delta: "0x5265c00", allow_mpp: false } });
  await assert.rejects(dispatch("settle_invoice", { ...scope,
    request: { payment_hash, payment_preimage: "0x" + hash() } }), denied(409));
  assert.equal(released, false);
});

test("only the same held invoice can be looked up and settled after restart, without storing secrets", async t => {
  const { dispatch, scope, fund, script, restart, calls, path } = await paymentFixture(t, () => ({}));
  await fund();
  const { payment_hash } = scope;
  const payment_preimage = "0x" + hash();
  const request = { payment_hash, amount: "0xf4240", udt_type_script: script, hash_algorithm: "ckb_hash",
    currency: "Fibt", expiry: "0x384", final_expiry_delta: "0x5265c00", allow_mpp: false };
  const invoice = edits => dispatch("new_invoice", { ...scope, request: { ...request, ...edits } });
  for (const bad of [{ payment_preimage }, { allow_mpp: true }, { currency: "Fibb" }, { expiry: "0x1" },
    { final_expiry_delta: "0x1" }, { hash_algorithm: "sha256" }, { amount: "0x1" }]) {
    await assert.rejects(invoice(bad), denied(403));
  }
  await invoice();
  restart();
  await assert.rejects(invoice(), denied(409));
  await dispatch("get_invoice", { ...scope, request: { payment_hash } });
  const settle = (secret, changes) => dispatch("settle_invoice", {
    ...scope, ...changes, request: { payment_hash, payment_preimage: secret },
  });
  await assert.rejects(settle(payment_preimage, { operation: hash().slice(0, 32) }), denied(409));
  await settle(payment_preimage);
  restart();
  await assert.rejects(settle("0x" + hash()), denied(409));
  await settle(payment_preimage);
  assert.equal(calls.filter(m => m === "new_invoice").length, 1);
  const db = new DatabaseSync(path);
  try {
    const saved = JSON.stringify([db.prepare("SELECT * FROM actions").all(), db.prepare("SELECT * FROM transfers").all()]);
    assert.ok(!saved.includes(payment_preimage) && !saved.includes(payment_hash));
  } finally { db.close(); }
});
