import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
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

function fixture(t) {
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
      return { tenant: { root_signer_pubkey: root, tenant_id: tenant }, access_token: token };
    }
    assert.ok(credential === token);
    return { channels: [] };
  };
  enroll(path, approval);
  let db = registry(path, approval, rpc);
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
  return { path, approval, calls, token, message,
    send: (p, auth = null) => db.handle(signBody(p), auth),
    restart() { db.close(); db = registry(path, approval, rpc); },
  };
}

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
  await assert.rejects(send(message(p.id)), denied(401));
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
  const { message, send, token, approval, restart } = fixture(t);
  const p = message();
  await send(p);
  const intent = { chain, asset, tenant: approval.tenant, operation: hash().slice(0, 32),
    counterparty: approval.node, amount: "1000000", expires: Date.now() + 60_000 };
  const fingerprint = hash();
  const reserve = (id, params) => message(id, { method: "reserve_opening", params, bearer: digest(token) });
  const first = reserve(p.id, { intent, fingerprint });
  assert.equal((await send(first, token)).result, fingerprint);
  restart();
  const changed = reserve(first.id, { intent: { ...intent, amount: "2000000" }, fingerprint });
  await assert.rejects(send(changed, token), denied(409));
  const other = reserve(changed.id, { intent, fingerprint: hash() });
  await assert.rejects(send(other, token), denied(409));
  const retry = reserve(other.id, { intent, fingerprint });
  assert.equal((await send(retry, token)).result, fingerprint);
});
