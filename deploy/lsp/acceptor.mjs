import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { database } from "./tenant-registry.mjs";
import { setTimeout as pause } from "node:timers/promises";
import { isDeepStrictEqual as equal } from "node:util";
import { blake2b } from "@noble/hashes/blake2.js";
import { fiberRpc } from "./tenant-gateway.mjs";
import { asset, channel, fields, hash, requireThat } from "./tenant-scope.mjs";

const rusd = { code_hash: asset.codeHash, hash_type: asset.hashType, args: asset.args };

// RC2 derive_temp_channel_id_from_tlc_key. An unrelated incoming channel,
// even from this tenant, is never accepted by the public onboarding flow.
export function temporaryId(key) {
  requireThat(typeof key === "string" && /^0[23][a-f0-9]{64}$/.test(key));
  const seed = Buffer.concat([Buffer.from(key, "hex"), Buffer.alloc(33)]);
  return "0x" + Buffer.from(blake2b(seed, {
    dkLen: 32, personalization: Buffer.from("ckb-default-hash"),
  })).toString("hex");
}

export function acceptor({ registered, rpc, limit, script = rusd }) {
  requireThat(Number.isSafeInteger(limit) && limit > 0);
  const waiting = new Set();
  const accepting = new Map();
  return async (binding, signal) => {
    fields(binding, "tenant operation key amount");
    const { tenant, operation, key, amount } = binding;
    requireThat(hash(tenant) && /^[a-f0-9]{32}$/.test(operation) && typeof amount === "string" &&
      /^0x[1-9a-f][0-9a-f]{0,31}$/.test(amount));
    const id = temporaryId(key);
    const { peer, expires } = await registered(tenant, operation, key) ?? {};
    requireThat(typeof peer === "string" && /^0[23][0-9a-f]{64}$/.test(peer) &&
      Number.isSafeInteger(expires) && expires > Date.now() && !waiting.has(peer), 409);
    waiting.add(peer);
    try {
      const end = Math.min(expires, Date.now() + 22_000);
      for (let delay = 60; Date.now() < end; delay = Math.min(delay * 2, 900)) {
        await pause(delay, null, { signal });
        const { channels } = await rpc("list_channels", { only_pending: true });
        const matches = channels.filter(c => c.channel_id === id);
        if (!matches.length) continue;
        const [row] = matches;
        requireThat(matches.length === 1 && row.pubkey === peer && row.is_acceptor === true &&
          row.is_public === false && row.is_one_way === false && row.channel_outpoint == null &&
          row.state?.state_name === "NegotiatingFunding" && equal(row.funding_udt_type_script, script) &&
          row.local_balance === "0x0" && row.remote_balance === amount && equal(row.pending_tlcs, []), 409);
        const all = await rpc("list_channels", { include_closed: false });
        const active = all.channels.filter(c => c.is_acceptor && c.state?.state_name !== "Closed");
        // Reserve a slot only for a validated offer. Another caller can be
        // polling without an offer, or already visible in this same list.
        for (const [owner, until] of accepting) {
          if (until <= Date.now()) accepting.delete(owner);
        }
        const reserved = [...accepting.keys()].filter(owner => !active.some(c => c.pubkey === owner));
        requireThat(!active.some(c => c.pubkey === peer) && !accepting.has(peer) &&
          active.length + reserved.length < limit, 503);
        requireThat(Date.now() < end && !signal.aborted, 409);
        // Only reserve CKB. The account supplies all of the channel's RUSD.
        accepting.set(peer, Date.now() + 30_000);
        const result = await rpc("accept_channel", { temporary_channel_id: id, funding_amount: "0x0" });
        requireThat(channel(result.channel_id), 502);
        return result.channel_id;
      }
      requireThat(false, 504);
    } finally { waiting.delete(peer); }
  };
}

if (import.meta.main) {
  const token = readFileSync("/acceptor/token", "utf8").trim();
  const status = readFileSync("/probe/token", "utf8").trim();
  const index = database("/accounts/accounts.sqlite", { readOnly: true });
  const account = index.prepare("SELECT approval FROM accounts WHERE tenant=?");
  const accept = acceptor({
    limit: Number(process.env.CHANNEL_LIMIT),
    rpc: (method, params) => fiberRpc(method, params, token),
    async registered(tenant, operation, key) {
      const entry = account.get(tenant);
      requireThat(entry, 409);
      const { root } = JSON.parse(entry.approval);
      const { tenants } = await fiberRpc("lsp_list_tenants", null, null, status);
      const rows = tenants.filter(t => t.tenant_id === tenant && t.root_signer_pubkey === root);
      requireThat(rows.length === 1);
      const db = database("/accounts/" + tenant + ".sqlite", { readOnly: true });
      try {
        const record = db.prepare( `SELECT expires FROM openings o WHERE operation=? AND signer=? AND channel IS NULL
          AND NOT EXISTS (SELECT 1 FROM abandoned WHERE operation=o.operation)`)
          .get(operation, key);
        requireThat(record, 409);
        return { peer: rows[0].invoice_pubkey, expires: record.expires };
      } finally { db.close(); }
    },
  });
  const server = createServer({ requestTimeout: 3000, headersTimeout: 3000 }, async (req, res) => {
    const stop = new AbortController();
    res.on("close", () => stop.abort());
    try {
      requireThat(req.method === "POST" && req.url === "/accept" && req.headers.host === "127.0.0.1:8096" &&
        !req.headers.origin && req.socket.remoteAddress === "127.0.0.1");
      let body = "";
      for await (const part of req) { body += part; requireThat(body.length < 512); }
      const id = await accept(JSON.parse(body), stop.signal);
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ channel_id: id }));
    } catch { res.writeHead(503).end(); }
  });
  server.listen(8096, "127.0.0.1");
}
