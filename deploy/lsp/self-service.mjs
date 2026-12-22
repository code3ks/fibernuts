import { randomBytes } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { provider } from "../../wallet/src/hosted/provider.ts";
import { enroll, registry } from "./tenant-registry.mjs";
import { Denied, fields, hash, requireThat } from "./tenant-scope.mjs";
import { verifySignIn } from "./wallet-signin.mjs";

const index = dir => join(dir, "accounts.sqlite");
const ledger = (dir, tenant) => {
  requireThat(hash(tenant));
  return join(dir, tenant + ".sqlite");
};

// Run once per installation. Never recreate a missing index at startup.
export function initialize(dir) {
  closeSync(openSync(index(dir), "wx", 0o600));
  const db = new DatabaseSync(index(dir));
  try {
    db.exec(`CREATE TABLE accounts (
      tenant TEXT PRIMARY KEY, profile TEXT UNIQUE NOT NULL, binding TEXT UNIQUE NOT NULL,
      approval TEXT NOT NULL, policy TEXT NOT NULL
    ) STRICT;
    CREATE TABLE challenges (
      nonce TEXT PRIMARY KEY, binding TEXT NOT NULL, expires INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE watches (
      channel TEXT PRIMARY KEY, tenant TEXT NOT NULL, operation TEXT NOT NULL,
      tx TEXT NOT NULL, lock TEXT NOT NULL, UNIQUE(tenant, operation)
    ) STRICT;`);
  } finally { db.close(); }
}

export function parseJson(body) {
  try {
    const value = JSON.parse(body);
    requireThat(JSON.stringify(value) === body);
    return value;
  } catch { throw new Denied(400); }
}

export function selfService({ dir, site, rpc, limit = 128, coverage, accept, waitForSigning }) {
  requireThat(Number.isSafeInteger(limit) && limit > 0);
  closeSync(openSync(index(dir), "r+"));
  const db = new DatabaseSync(index(dir));
  db.exec("PRAGMA synchronous = FULL");
  const byTenant = db.prepare("SELECT * FROM accounts WHERE tenant=?");
  const registered = db.prepare("SELECT 1 FROM accounts WHERE binding=?");
  const available = () => db.prepare("SELECT count(*) n FROM accounts").get().n < limit;
  const pending = new Set();
  const touched = new Map();
  const started = Date.now();

  // RC2 limits running tenants, not saved accounts. Release only unused
  // sign-ins with no opened channel. Fiber also refuses a busy runtime.
  async function idle(now = Date.now()) {
    const { tenants } = await rpc("lsp_list_tenants", null, null);
    for (const { tenant_id: id, root_signer_pubkey: root, channels, runtime_status } of tenants) {
      if (runtime_status !== "active" || !hash(id) || !Array.isArray(channels) || channels.length ||
        pending.has(id) || now - (touched.get(id) ?? started) < 900_000) continue;
      const row = byTenant.get(id);
      if (!row || parseJson(row.approval).root !== root) continue;
      const device = new DatabaseSync(ledger(dir, id), { readOnly: true });
      try {
        if (device.prepare("SELECT 1 FROM openings LIMIT 1").get()) continue;
      } finally { device.close(); }
      pending.add(id);
      try { await rpc("lsp_evict_tenant", { tenant_id: id }, null); }
      finally { pending.delete(id); }
    }
  }

  function challenge(request, now = Date.now()) {
    fields(request, "binding");
    const { binding } = request;
    requireThat(hash(binding));
    if (registered.get(binding)) return { binding, registered: true };
    requireThat(available(), 503);
    db.prepare("DELETE FROM challenges WHERE expires <= ?").run(now);
    requireThat(db.prepare("SELECT count(*) n FROM challenges").get().n < 2048, 429);
    const nonce = randomBytes(32).toString("hex");
    const expires = now + 180_000;
    db.prepare("INSERT INTO challenges VALUES(?, ?, ?)").run(nonce, binding, expires);
    return { binding, nonce, expires };
  }

  function signIn(request) {
    requireThat(hash(request?.nonce));
    const challenge = db.prepare("SELECT * FROM challenges WHERE nonce=?").get(request.nonce);
    requireThat(challenge && challenge.expires > Date.now(), 409);
    const { binding, profile } = verifySignIn(site, request, challenge);
    const { approval } = request;
    const path = ledger(dir, approval.tenant);
    db.exec("BEGIN IMMEDIATE");
    try {
      requireThat(db.prepare("DELETE FROM challenges WHERE nonce=? AND expires>?")
        .run(request.nonce, Date.now()).changes === 1, 409);
      requireThat(available(), 503);
      requireThat(db.prepare("INSERT OR IGNORE INTO accounts VALUES(?,?,?,?,?)").run(approval.tenant,
        approval.profile, binding, JSON.stringify(approval), JSON.stringify(profile)).changes === 1, 409);
      // No one can dispatch a request before this transaction commits. A
      // crash may leave an unused file, never an account with a reset cursor.
      enroll(path, approval);
      db.exec("COMMIT");
      return { binding, registered: true };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  async function handle(body, token) {
    const parts = body.split(".");
    requireThat(parts.length === 3);
    const { tenant, method, params } = parseJson(Buffer.from(parts[1], "base64url").toString("utf8")) ?? {};
    requireThat(hash(tenant));
    const row = byTenant.get(tenant);
    requireThat(row, 403);
    // The lookup selects a verification key only. registry authenticates the
    // entire JWS, account and cursor before any RPC or ledger mutation.
    requireThat(!pending.has(tenant), 429);
    pending.add(tenant);
    let client;
    try {
      const profile = parseJson(row.policy);
      const scoped = async (name, request, credential, guard) => {
        touched.set(tenant, Date.now());
        // Only authenticated operations reach this callback. Check coverage
        // again at dispatch, including when the client received a stale lease.
        const paymentSignature = method === "submit_payment_signature" && name === "submit_channel_signature";
        if (coverage && (paymentSignature || ["submit_signed_funding_tx", "new_invoice", "send_payment", "settle_invoice"].includes(name))) {
          const watch = db.prepare("SELECT channel FROM watches WHERE tenant=? AND operation=?").get(tenant, params.operation);
          requireThat(watch && watch.channel === (params.channel_id ?? request.channel_id), 409);
          await coverage(watch.channel, params.operation, params.funding_tx_hash);
          guard?.();
        }
        if (name === "open_channel_with_external_funding" && accept) {
          const stop = new AbortController();
          const binding = { tenant, operation: params.intent.operation,
            key: request.external_channel_signer.base_public_keys.tlc_base_key, amount: request.funding_amount };
          // Acceptance precedes CKB construction. Record it immediately, even
          // if the unsigned proposal times out or the browser disconnects.
          const acceptance = accept(binding, stop.signal).catch(() => undefined).then(id => {
            if (id !== undefined) client.noteAcceptance(binding, id);
            return id;
          });
          const proposal = Promise.resolve().then(() => rpc(name, request, credential, guard))
            .finally(() => stop.abort());
          const [accepted, opened] = await Promise.allSettled([acceptance, proposal]);
          if (accepted.status === "rejected") throw accepted.reason;
          if (opened.status === "rejected") throw opened.reason;
          requireThat(!accepted.value || accepted.value === opened.value.channel_id, 409);
          return opened.value;
        }
        return rpc(name, request, credential, guard);
      };
      client = registry(ledger(dir, tenant), parseJson(row.approval), scoped, true, provider.mintNode, profile, waitForSigning);
      const result = await client.handle(body, token);
      if (method === "create_watch_channel") {
        const { operation, request } = params;
        const tx = client.watchedTransaction(operation, request.channel_id);
        const lock = { code_hash: profile.wallet.codeHash, hash_type: profile.wallet.hashType, args: profile.wallet.args };
        requireThat(db.prepare(`INSERT INTO watches VALUES(?,?,?,?,?) ON CONFLICT(channel) DO UPDATE
          SET tx=excluded.tx WHERE watches.tx=excluded.tx AND watches.tenant=excluded.tenant AND
          watches.operation=excluded.operation AND watches.lock=excluded.lock`)
          .run(request.channel_id, tenant, operation, JSON.stringify(tx), JSON.stringify(lock)).changes === 1, 409);
      }
      return result;
    } finally {
      client?.close();
      pending.delete(tenant);
    }
  }
  return { challenge, signIn, handle, available, idle, close: () => db.close() };
}
