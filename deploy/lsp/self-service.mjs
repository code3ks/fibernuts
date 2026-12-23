import { randomBytes } from "node:crypto";
import { closeSync, linkSync, openSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { provider } from "../../wallet/src/hosted/provider.ts";
import { database, enroll, registry } from "./tenant-registry.mjs";
import { channel, Denied, digest, fields, hash, requireThat } from "./tenant-scope.mjs";
import { verifySignIn } from "./wallet-signin.mjs";

const index = dir => join(dir, "accounts.sqlite");
const ledger = (dir, tenant) => {
  requireThat(hash(tenant));
  return join(dir, tenant + ".sqlite");
};

// Run once per installation. Never recreate a missing index at startup.
export function initialize(dir) {
  closeSync(openSync(index(dir), "wx", 0o600));
  const db = database(index(dir));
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

export function selfService({ dir, site, rpc, limit = 128, coverage, accept, waitForSigning, identity }) {
  requireThat(Number.isSafeInteger(limit) && limit > 0);
  closeSync(openSync(index(dir), "r+"));
  const db = database(index(dir));
  db.exec("PRAGMA synchronous = FULL");
  const byTenant = db.prepare("SELECT * FROM accounts WHERE tenant=?");
  const registered = db.prepare("SELECT 1 FROM accounts WHERE binding=?");
  const available = () => db.prepare("SELECT count(*) n FROM accounts").get().n < limit;
  const pending = new Map();
  const touched = new Map();
  const started = Date.now();

  // Never infer closure from an offline peer. Only terminal actor receipts
  // and expired, never-bound proposals can become idle. RC2 independently
  // vetoes eviction for active TLCs, deliveries and pending channel work.
  async function idle(now = Date.now()) {
    await identity?.();
    const { tenants } = await rpc("lsp_list_tenants", null, null);
    for (const { tenant_id: id, root_signer_pubkey: root, channels, runtime_status } of tenants) {
      if (runtime_status !== "active" || !hash(id) || !Array.isArray(channels) ||
        pending.has(id) || now - (touched.get(id) ?? started) < 900_000) continue;
      pending.set(id, null);
      try {
        const row = byTenant.get(id);
        if (!row || !root || parseJson(row.approval).root !== root) continue;
        const device = database(ledger(dir, id), { readOnly: true });
        try {
          const modern = device.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='retired_channels'").get();
          if (!modern) {
            if (channels.length || device.prepare("SELECT 1 FROM openings WHERE channel IS NOT NULL OR expires > ?").get(now)) continue;
          } else {
            const retired = device.prepare("SELECT 1 FROM retired_channels WHERE channel=?");
            const stopped = device.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='abandoned'").get()
              ? "NOT EXISTS (SELECT 1 FROM abandoned b WHERE b.operation=o.operation) AND" : "";
            if (channels.some(c => c.online !== false || !channel(c.channel_id) || !retired.get(c.channel_id)) ||
                device.prepare(`SELECT 1 FROM openings o WHERE ${stopped}
                  ((o.channel IS NULL AND o.expires > ?) OR
                  (o.channel IS NOT NULL AND NOT EXISTS (SELECT 1 FROM retired_channels WHERE channel=o.channel)))
                  LIMIT 1`).get(now)) continue;
          }
        } finally { device.close(); }
        await rpc("lsp_evict_tenant", { tenant_id: id }, null);
        touched.delete(id);
      } catch {
        // A busy actor or locked ledger must not starve the remaining tenants.
        continue;
      } finally { pending.delete(id); }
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
    requireThat(available() && !byTenant.get(approval.tenant) && !registered.get(binding), 409);
    // Finish all SQLite initialization before taking the shared writer lock.
    // The exclusive link publishes a complete cursor and never replaces one.
    const staged = path + "." + randomBytes(16).toString("hex");
    enroll(staged, approval);
    try {
      try { linkSync(staged, path); }
      catch (error) {
        if (error.code !== "EEXIST") throw error;
        // Only resume our exact unused ledger after an interrupted enrollment.
        const existing = database(path, { readOnly: true });
        try {
          requireThat(existing.prepare(`SELECT 1 FROM device WHERE id=1 AND approval=? AND head IS NULL
            AND bearer IS NULL AND suspended=0 AND NOT EXISTS (SELECT 1 FROM requests)`)
            .get(JSON.stringify(approval)), 409);
        } finally { existing.close(); }
      }
    } finally { unlinkSync(staged); }
    db.exec("BEGIN IMMEDIATE");
    try {
      requireThat(db.prepare("DELETE FROM challenges WHERE nonce=? AND expires>?")
        .run(request.nonce, Date.now()).changes === 1, 409);
      requireThat(available(), 503);
      requireThat(db.prepare("INSERT OR IGNORE INTO accounts VALUES(?,?,?,?,?)").run(approval.tenant,
        approval.profile, binding, JSON.stringify(approval), JSON.stringify(profile)).changes === 1, 409);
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
    const key = digest(JSON.stringify([body, token]));
    if (pending.has(tenant)) {
      const current = pending.get(tenant);
      // An overlapping recovery read needs the preceding cursor commit.
      // A rate-limit response would delay it past RC2's signing window.
      requireThat(current?.key === key, 503);
      return current.result;
    }
    const result = Promise.resolve().then(() => dispatch(row, tenant, method, params, body, token));
    pending.set(tenant, { key, result });
    try { return await result; }
    finally { pending.delete(tenant); }
  }

  async function dispatch(row, tenant, method, params, body, token) {
    let client;
    try {
      const profile = parseJson(row.policy);
      const prepare = async (name, request) => {
        touched.set(tenant, Date.now());
        // Only authenticated operations reach this callback. Check coverage
        // again at dispatch, including when the client received a stale lease.
        const paymentSignature = method === "submit_payment_signature" && name === "submit_channel_signature";
        if (coverage && (paymentSignature || ["submit_signed_funding_tx", "new_invoice", "send_payment", "settle_invoice"].includes(name))) {
          const watch = db.prepare("SELECT channel FROM watches WHERE tenant=? AND operation=?").get(tenant, params.operation);
          requireThat(watch && watch.channel === (params.channel_id ?? request.channel_id), 409);
          await coverage(watch.channel, params.operation, params.funding_tx_hash);
        }
        await identity?.();
      };
      const scoped = async (name, request, credential, guard) => {
        // A real send is prepared under the registry's final cursor guard.
        if (name !== "send_payment" || request.dry_run) await prepare(name, request);
        guard?.();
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
      client = registry(ledger(dir, tenant), parseJson(row.approval), scoped, true, provider.mintNode, profile, waitForSigning, prepare);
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
    }
  }
  return { challenge, signIn, handle, available, idle, close: () => db.close() };
}
