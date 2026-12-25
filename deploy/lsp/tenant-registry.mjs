// Private provider boundary for a single, explicitly enrolled device. No RPC credentials here.
import { createPublicKey, verify } from "node:crypto";
import { openSync, closeSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual as equal } from "node:util";

import { asset, channel, Denied, digest, fields, genesis, hash, noLockedTransfers, requireThat } from "./tenant-scope.mjs";
import { channelMethods, channelLedger, openingAttempts } from "./tenant-channels.mjs";
import { paymentMethods, paymentLedger } from "./tenant-payments.mjs";
export { Denied };

// The gateway, acceptor and monitor share rollback-journal files. Bound
// cross-process lock waits without ever recreating a missing device ledger.
export function database(path, options = {}) {
  const db = new DatabaseSync(path, options);
  try {
    db.exec("PRAGMA busy_timeout = 1500");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

const header = Buffer.from(JSON.stringify({ alg: "ES256", typ: "fibernuts-tenant+jws" })).toString("base64url");
const bearer = value => typeof value === "string" && value.length <= 16384 && /^[A-Za-z0-9_-]+={0,2}$/.test(value);

export function checkProvider(info, node) {
  requireThat(info?.network === "ckb-testnet" && info.public_node_id === node &&
    info.chain_hash === genesis && info.fiber_version === "0.11.0-rc2" &&
    info.fiber_commit === "b6f722f-dirty 2026-12-02" &&
    equal(info.asset, { symbol: "RUSD", decimals: 8,
      script: { code_hash: asset.codeHash, hash_type: asset.hashType, args: asset.args } }), 503);
}

export function deviceKey(approval) {
  fields(approval, "profile context node origin tenant root device");
  const { profile, context, tenant, node, root, device, origin } = approval;
  requireThat([profile, context, tenant].every(hash) &&
    [node, root].every(s => typeof s === "string" && /^0[23][a-f0-9]{64}$/.test(s)));
  requireThat(typeof device === "string" && /^04[a-f0-9]{128}$/.test(device) &&
    typeof origin === "string" && new URL(origin).protocol === "https:" && new URL(origin).origin === origin);
  const raw = Buffer.from(device, "hex");
  return createPublicKey({
    key: { kty: "EC", crv: "P-256", x: raw.subarray(1, 33).toString("base64url"),
      y: raw.subarray(33).toString("base64url") },
    format: "jwk",
  });
}

function decode(value) {
  const bytes = Buffer.from(value, "base64url");
  requireThat(bytes.toString("base64url") === value);
  return bytes;
}

function authenticate(body, token, approval, key, now, channels, payments) {
  requireThat(typeof body === "string" && body.length <= (channels ? 262144 : 16384));
  const parts = body.split(".");
  const [protectedPart, encoded, signature] = parts;
  requireThat(parts.length === 3 && protectedPart === header && signature.length === 86);
  requireThat(verify("sha256", Buffer.from(header + "." + encoded),
    { key, dsaEncoding: "ieee-p1363" }, decode(signature)));
  const json = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(decode(encoded));
  const p = JSON.parse(json);
  requireThat(JSON.stringify(p) === json);
  fields(p, "profile context tenant aud node chain asset mint unit id previous issued expires method params bearer");
  requireThat(p.profile === approval.profile && p.context === approval.context && p.tenant === approval.tenant &&
    p.aud === approval.origin && p.node === approval.node && p.chain === genesis && equal(p.asset, asset) &&
    p.mint === "https://mint.fibernuts.xyz" && p.unit === "rusd");
  requireThat(hash(p.id) && p.id !== p.previous && (p.previous === null || hash(p.previous)) &&
    Number.isSafeInteger(p.issued) && p.issued <= now + 5000 && Number.isSafeInteger(p.expires) && now < p.expires &&
    (p.expires === p.issued + 30_000 || (p.expires > p.issued && p.expires < p.issued + 30_000 &&
      ((payments && paymentMethods.has(p.method)) || (channels &&
        ["submit_signed_funding_tx", "shutdown_channel", "submit_channel_signature",
          "submit_watchtower_signature"].includes(p.method))))));
  const anonymous = p.method === "register" || p.method === "head";
  requireThat(anonymous ? token === null && p.bearer === null :
    bearer(token) && p.bearer === digest(token), 401);
  const args = p.params;
  switch (p.method) {
    case "head":
      fields(args, "pending");
      requireThat(hash(args.pending) && args.pending !== p.previous && args.pending !== p.id);
      break;
    case "register": {
      fields(args, "root_signer_pubkey request_id signed_at signature");
      requireThat(args.root_signer_pubkey === approval.root && channel(args.request_id) &&
        typeof args.signed_at === "string" && /^0x[1-9a-f][0-9a-f]{0,15}$/.test(args.signed_at) &&
        typeof args.signature === "string" && /^[a-f0-9]{128}$/.test(args.signature));
      const time = Number(args.signed_at);
      requireThat(time <= now + 30_000 && time >= now - 300_000);
      break;
    }
    case "list_channels":
      requireThat(equal(args, { include_closed: true }) || equal(args, { only_pending: true }));
      break;
    case "get_channel_signing_status":
    case "get_watchtower_signing_status":
      fields(args, "channel_id");
      requireThat(channel(args.channel_id));
      break;
    case "reserve_opening": {
      fields(args, "intent fingerprint");
      const op = args.intent;
      fields(op, "tenant operation chain asset counterparty amount expires");
      requireThat(hash(args.fingerprint) && op.tenant === p.tenant && op.chain === genesis && equal(op.asset, asset) &&
        op.counterparty === p.node && typeof op.operation === "string" && /^[a-f0-9]{32}$/.test(op.operation) &&
        Number.isSafeInteger(op.expires) && op.expires > now && typeof op.amount === "string" &&
        /^[1-9][0-9]{0,38}$/.test(op.amount) && BigInt(op.amount) < (1n << 128n));
      break;
    }
    default: requireThat((channels && channelMethods.has(p.method)) || (payments && paymentMethods.has(p.method)));
  }
  return p;
}

// Explicit provisioning only. Loss of the database must never silently reset a device's cursor.
export function enroll(path, approval) {
  deviceKey(approval);
  closeSync(openSync(path, "wx", 0o600));
  const db = database(path);
  try {
    db.exec(`CREATE TABLE device (
      id INTEGER PRIMARY KEY CHECK(id=1), approval TEXT NOT NULL, head TEXT, bearer TEXT, opening TEXT,
      suspended INTEGER NOT NULL DEFAULT 0, enabled_at INTEGER NOT NULL DEFAULT 0, bearer_expires INTEGER
    ) STRICT;
    CREATE TABLE requests (id TEXT PRIMARY KEY, expires INTEGER NOT NULL) STRICT;`);
    db.prepare("INSERT INTO device(id, approval) VALUES(1, ?)").run(JSON.stringify(approval));
  } finally {
    db.close();
  }
}

function openLedger(path, approval) {
  closeSync(openSync(path, "r+"));
  const db = database(path);
  try {
    db.exec("PRAGMA synchronous = FULL");
    requireThat(equal(approval, JSON.parse(db.prepare("SELECT approval FROM device WHERE id=1").get().approval)));
    // Older private ledgers have no reliable expiry. Preserve their cursor,
    // suspension and reservation, and require a fresh proof for access.
    const fields = db.prepare("PRAGMA table_info(device)").all().map(column => column.name);
    const original = ["id", "approval", "head", "bearer", "opening", "suspended", "enabled_at"];
    if (equal(fields, original)) db.exec("ALTER TABLE device ADD COLUMN bearer_expires INTEGER");
    else requireThat(equal(fields, [...original, "bearer_expires"]), 503);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// An operator can stop reissuance even while the old credential is still valid
// at Fiber. Lifting the hold preserves the nonce and replay history.
export function setSuspended(path, approval, suspended) {
  requireThat(typeof suspended === "boolean");
  const db = openLedger(path, approval);
  try {
    // A suspend/reapprove cycle must fence old callbacks even within one clock tick.
    const update = db.prepare(`UPDATE device SET bearer=NULL, bearer_expires=NULL, suspended=?,
      enabled_at=CASE WHEN suspended=1 THEN max(enabled_at+1, ?) ELSE enabled_at END
      WHERE id=1 AND suspended!=?`);
    requireThat(update.run(Number(suspended), Date.now(), Number(suspended)).changes === 1, 409);
  } finally {
    db.close();
  }
}

export function registry(path, expected, rpc, channels = false, mintNode, profile, waitForSigning, beforeDispatch) {
  const approval = Object.freeze(structuredClone(expected));
  const key = deviceKey(approval);
  const db = openLedger(path, approval);
  const attempts = channels === true ? openingAttempts(db, approval) : null;
  const opening = attempts && channelLedger(db, approval, profile, attempts);
  if (opening) db.exec("CREATE TABLE IF NOT EXISTS retired_channels (channel TEXT PRIMARY KEY) STRICT");
  const retired = opening && db.prepare("INSERT OR IGNORE INTO retired_channels VALUES(?)");
  const payments = opening && mintNode !== undefined ? paymentLedger(db, approval, mintNode) : null;
  const get = db.prepare("SELECT * FROM device WHERE id=1");
  const remember = db.prepare("INSERT OR IGNORE INTO requests(id, expires) VALUES(?, ?)");
  const prune = db.prepare("DELETE FROM requests WHERE expires <= ?");
  const advance = db.prepare("UPDATE device SET head=? WHERE id=1 AND head IS ?");
  const rotate = db.prepare(`UPDATE device SET bearer=?, bearer_expires=?
    WHERE id=1 AND head=? AND suspended=0 AND enabled_at=?`);
  const reserve = db.prepare(`UPDATE device SET opening=? WHERE id=1 AND head=? AND suspended=0
    AND enabled_at=? AND bearer=? AND (opening IS NULL OR opening=?)`);
  const suspend = db.prepare(`UPDATE device SET suspended=1, bearer=NULL, bearer_expires=NULL
    WHERE id=1 AND head=? AND suspended=0 AND enabled_at=? AND bearer=?`);

  function claim(p, now) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const state = get.get();
      prune.run(now);
      requireThat(remember.run(p.id, p.expires).changes === 1, 409);
      if (p.method === "head") {
        requireThat(state.head === p.previous || state.head === p.params.pending, 409);
        // If the original request was delayed, it must never advance this cursor
        // after the client has reconciled it as absent.
        if (state.head === p.previous) remember.run(p.params.pending, now + 300_001);
      } else if (state.suspended) {
        // Consume even a rejected proof. Reapproval may happen within its validity window.
        if (p.method === "register") remember.run(p.params.request_id, Number(p.params.signed_at) + 300_001);
      } else {
        requireThat(p.issued >= state.enabled_at, 401);
        if (p.method === "register") {
          const at = Number(p.params.signed_at);
          requireThat(at >= state.enabled_at, 401);
          requireThat(remember.run(p.params.request_id, at + 300_001).changes === 1, 409);
        } else {
          requireThat(p.bearer === state.bearer && state.bearer_expires > now, 401);
        }
        requireThat(advance.run(p.id, p.previous).changes === 1, 409);
      }
      db.exec("COMMIT");
      return state;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  async function read(method, params, token, p, state, guard, commit) {
    try {
      if (commit) {
        await beforeDispatch?.(method, params);
        guard();
        commit();
      }
      const result = await rpc(method, params, token, guard);
      requireThat(Date.now() < state.bearer_expires, 401);
      if (attempts && method === "list_channels") {
        for (const row of result?.channels ?? []) {
          if (channel(row?.channel_id) && row.state?.state_name === "Closed" &&
              ["COOPERATIVE", "UNCOOPERATIVE_LOCAL", "UNCOOPERATIVE_REMOTE", "FUNDING_ABORTED"].includes(row.state.state_flags) &&
              noLockedTransfers(row)) retired.run(row.channel_id);
        }
        if (params.only_pending) return attempts.pending(result);
      }
      return result;
    } catch (error) {
      if (error instanceof Denied && error.status === 401 && Date.now() < state.bearer_expires &&
          suspend.run(p.id, state.enabled_at, p.bearer).changes === 1) {
        throw new Denied(423);
      }
      throw error;
    }
  }

  return {
    close: () => db.close(),
    noteAcceptance: attempts?.record,
    watchedTransaction(operation, id) {
      const row = db.prepare("SELECT proposal FROM openings WHERE operation=? AND channel=?").get(operation, id);
      requireThat(row?.proposal, 409);
      return JSON.parse(row.proposal).unsigned_funding_tx;
    },
    async handle(body, token) {
      const now = Date.now();
      const p = authenticate(body, token, approval, key, now, opening, payments);
      // Persist replay protection before dispatch, including on a lost upstream reply.
      const state = claim(p, now);
      if (p.method === "head") {
        return { id: p.id, result: state.head === p.previous ? "before" : "after" };
      }
      requireThat(!state.suspended, 423);
      let result;
      if (p.method === "register") {
        const registered = await rpc("lsp_register_tenant", p.params, null);
        requireThat(registered?.tenant?.root_signer_pubkey === approval.root &&
          registered.tenant.tenant_id === approval.tenant && bearer(registered.access_token) &&
          equal(Object.keys(registered).sort(), ["access_token", "expires_at_ms", "tenant"]), 502);
        const expires = Number(registered.expires_at_ms);
        requireThat(typeof registered.expires_at_ms === "string" && Number.isSafeInteger(expires) &&
          registered.expires_at_ms === "0x" + expires.toString(16) && Date.now() < expires, 502);
        requireThat(Date.now() < p.expires &&
          rotate.run(digest(registered.access_token), expires, p.id, state.enabled_at).changes === 1, 409);
        result = JSON.stringify(registered);
      } else if (p.method === "reserve_opening") {
        requireThat(!opening);
        requireThat(!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='openings'").get(), 409);
        // The signer-only gateway cannot dispatch an opening.
        const list = await read("list_channels", { only_pending: true }, token, p, state);
        requireThat(equal(list, { channels: [] }) && Date.now() < Math.min(p.expires, p.params.intent.expires), 409);
        const intent = digest(JSON.stringify(p.params));
        requireThat(reserve.run(intent, p.id, state.enabled_at, p.bearer, intent).changes === 1, 409);
        result = p.params.fingerprint;
      } else if (opening && (channelMethods.has(p.method) || paymentMethods.has(p.method))) {
        const guard = () => {
          const current = get.get();
          requireThat(current.head === p.id && !current.suspended && current.enabled_at === state.enabled_at &&
            current.opening === null && current.bearer === p.bearer &&
            Date.now() < Math.min(p.expires, current.bearer_expires), 409);
        };
        const handler = paymentMethods.has(p.method) ? payments : opening;
        result = JSON.stringify(await handler(p, guard, (method, params, commit) => {
          guard();
          return read(method, params, token, p, state, guard, commit);
        }, () => {
          guard();
          return rpc("lsp_list_tenants", null, null);
        }, waitForSigning && (channel => {
          guard();
          return waitForSigning(channel, token);
        })));
      } else {
        result = JSON.stringify(await read(p.method, p.params, token, p, state));
      }
      const current = get.get();
      requireThat(current.head === p.id && !current.suspended &&
        current.enabled_at === state.enabled_at && Date.now() < p.expires, 409);
      requireThat(current.bearer_expires > Date.now(), 401);
      return { id: p.id, result };
    },
  };
}
