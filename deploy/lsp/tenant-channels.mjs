// Opt-in, single-device channel operations. Never proxy arbitrary RPC or accept a tenant selector.
import { isDeepStrictEqual as equal } from "node:util";
import { JsonRpcTransformers } from "@ckb-ccc/core/advanced";
import { asset, channel, digest, fields, genesis, noLockedTransfers, requireThat } from "./tenant-scope.mjs";

export const channelMethods = new Set([
  "open_channel_with_external_funding", "get_opening_status", "confirm_unfunded_opening", "renew_opening",
  "create_watch_channel", "submit_channel_signature",
  "submit_signed_funding_tx", "channel_online", "shutdown_channel", "submit_watchtower_signature",
]);

const rusd = { code_hash: asset.codeHash, hash_type: asset.hashType, args: asset.args };
const pubkey = value => typeof value === "string" && /^0[23][a-f0-9]{64}$/.test(value);
const nonce = value => typeof value === "string" && /^0x(0[23][a-f0-9]{64}){2}$/.test(value);
const rate = value => typeof value === "string" && /^0x[1-9a-f][a-f0-9]{0,15}$/.test(value);
const fingerprint = value => digest(JSON.stringify(value));
// Fiber's packed WitnessArgs has nonzero offsets even when the 65-byte lock is blank.
const blankSignature = "0x5500000010000000550000005500000041000000" + "00".repeat(65);

export async function channelOnline(approval, channelId, list, status) {
  requireThat(Array.isArray(list?.channels), 502);
  requireThat(list.channels.filter(c => c?.channel_id === channelId).length === 1, 409);
  const tenants = (await status())?.tenants;
  requireThat(Array.isArray(tenants), 502);
  const matches = tenants.filter(t => t?.tenant_id === approval.tenant);
  requireThat(matches.length === 1 && matches[0].root_signer_pubkey === approval.root &&
    Array.isArray(matches[0].channels), 502);
  const peers = matches[0].channels.filter(c => c?.channel_id === channelId);
  requireThat(peers.length === 1 && equal(peers[0].funding_udt_type_script, rusd) &&
    typeof peers[0].online === "boolean", 502);
  return peers[0].online;
}

function checkOpen({ intent, request: req, supersedes }, approval, profile) {
  fields(intent, "tenant operation chain asset counterparty amount expires");
  requireThat(intent.tenant === approval.tenant && intent.chain === genesis && equal(intent.asset, asset) &&
    intent.counterparty === approval.node && typeof intent.operation === "string" && /^[a-f0-9]{32}$/.test(intent.operation) &&
    Number.isSafeInteger(intent.expires) && intent.expires > 0 && typeof intent.amount === "string" &&
    /^[1-9][0-9]{0,38}$/.test(intent.amount) && BigInt(intent.amount) < (1n << 128n) &&
    (supersedes === null || channel(supersedes)));
  fields(req, "pubkey funding_amount public funding_udt_type_script shutdown_script funding_lock_script " +
    "funding_lock_script_cell_deps commitment_delay_epoch commitment_fee_rate funding_fee_rate tlc_expiry_delta " +
    "tlc_min_value tlc_fee_proportional_millionths max_tlc_value_in_flight max_tlc_number_in_flight external_channel_signer");
  requireThat(req.pubkey === approval.node && req.public === false && equal(req.funding_udt_type_script, rusd) &&
    req.funding_amount === "0x" + BigInt(intent.amount).toString(16) &&
    [req.commitment_delay_epoch, req.commitment_fee_rate, req.funding_fee_rate].every(rate) &&
    [req.tlc_expiry_delta, req.tlc_min_value, req.tlc_fee_proportional_millionths,
      req.max_tlc_value_in_flight, req.max_tlc_number_in_flight].every(x => x === null));
  for (const lock of [req.shutdown_script, req.funding_lock_script]) {
    fields(lock, "code_hash hash_type args");
    requireThat(channel(lock.code_hash) && ["type", "data", "data1", "data2"].includes(lock.hash_type) &&
      typeof lock.args === "string" && /^0x([a-f0-9]{2}){1,512}$/.test(lock.args));
  }
  requireThat(Array.isArray(req.funding_lock_script_cell_deps) && req.funding_lock_script_cell_deps.length <= 64);
  if (profile) {
    const { wallet, funding: { policy } } = profile;
    const lock = { code_hash: wallet.codeHash, hash_type: wallet.hashType, args: wallet.args };
    requireThat(equal(req.shutdown_script, lock) && equal(req.funding_lock_script, lock) &&
      equal(req.funding_lock_script_cell_deps, policy.wallet_deps) &&
      ["commitment_delay_epoch", "commitment_fee_rate", "funding_fee_rate"].every(
        name => req[name] === "0x" + policy[name].toString(16)));
  }
  for (const dep of req.funding_lock_script_cell_deps) {
    fields(dep, "out_point dep_type");
    fields(dep.out_point, "tx_hash index");
    requireThat(channel(dep.out_point.tx_hash) && /^0x(0|[1-9a-f][a-f0-9]{0,7})$/.test(dep.out_point.index) &&
      ["code", "dep_group"].includes(dep.dep_type));
  }
  const material = req.external_channel_signer;
  fields(material, "v2_nonces base_public_keys first_commitment_point second_commitment_point " +
    "commitment_nonce next_commitment_nonce revocation_nonce channel_announcement_nonce");
  const keys = material.base_public_keys;
  fields(keys, "funding_pubkey tlc_base_key");
  requireThat([keys.funding_pubkey, keys.tlc_base_key, material.first_commitment_point, material.second_commitment_point]
    .every(pubkey) && material.channel_announcement_nonce === null && Array.isArray(material.v2_nonces) &&
    material.v2_nonces.length === 64 && new Set(material.v2_nonces).size === 64 &&
    [material.commitment_nonce, material.next_commitment_nonce, material.revocation_nonce, ...material.v2_nonces].every(nonce));
  return keys;
}

export function checkSignature(req) {
  fields(req, "channel_id request_id partial_signature next_material");
  requireThat(channel(req.request_id) && channel(req.partial_signature));
  const m = req.next_material;
  if (m === null) return;
  fields(m, "v2_nonces commitment_points next_commitment_point next_commitment_nonce next_revocation_nonce");
  requireThat(Array.isArray(m.v2_nonces) && m.v2_nonces.length <= 64 && m.v2_nonces.every(nonce) &&
    Array.isArray(m.commitment_points) && m.commitment_points.every(point =>
      Array.isArray(point) && point.length === 2 && rate(point[0]) && pubkey(point[1])) &&
    (m.next_commitment_point === null || pubkey(m.next_commitment_point)) &&
    [m.next_revocation_nonce, m.next_commitment_nonce].every(v => v === null || nonce(v)));
}

function checkFunding(req, proposal) {
  fields(req, "channel_id signed_funding_tx");
  const signed = req.signed_funding_tx;
  const original = proposal.unsigned_funding_tx;
  const witness = signed?.witnesses?.[0];
  requireThat(typeof witness === "string" && /^0x([a-f0-9]{2})+$/.test(witness) && !/^0x0+$/.test(witness) &&
    Array.isArray(signed.witnesses) && witness !== blankSignature &&
    ["0x", blankSignature, undefined].includes(original.witnesses[0]) &&
    equal(signed, { ...original, witnesses: [witness, ...original.witnesses.slice(1)] }));
}

// Only an existing RUSD balance may cover this withdrawal. Preserve every
// template field except the placeholder payout lock and its bounded fee.
function checkPayout(req, current, shutdown) {
  fields(req, "channel_id request_id signature signed_transaction");
  requireThat(channel(req.request_id) && typeof req.signature === "string" &&
    /^0x[0-9a-f]{128}0[0-3]$/.test(req.signature));
  const pending = current?.status;
  requireThat(current?.channel_id === req.channel_id && pending?.type === "ExternalFundingRequired" &&
    pending.request_id === req.request_id && rate(pending.expires_at_ms) &&
    Date.now() < Number(pending.expires_at_ms) && pending.required_expiry_since == null &&
    equal(pending.content?.key_purpose, { type: "Settlement" }), 409);
  const template = pending.content.transaction;
  const outputs = template?.outputs;
  requireThat(Array.isArray(outputs) && [1, 2].includes(outputs.length) && template.inputs?.length === 1 &&
    template.witnesses?.length === 1 && template.outputs_data?.length === outputs.length, 409);
  const last = outputs.at(-1);
  const capacity = req.signed_transaction?.outputs?.[outputs.length - 1]?.capacity;
  requireThat(equal(last?.type, rusd) && rate(last.capacity) && rate(capacity));
  const fee = BigInt(last.capacity) - BigInt(capacity);
  requireThat(fee > 0n && fee <= 1_000_000n && equal(req.signed_transaction, { ...template,
    outputs: [...outputs.slice(0, -1), { ...last, lock: shutdown, capacity }] }));
}

// RC2 may retain a failed opening only in the pending index after actor cleanup.
// Missing rows, active obligations and unmatched tombstones cannot authorize replacement.
function checkInventory(all, pending, prior, known, node) {
  const byId = rows => new Map(rows.map(c => [c?.channel_id, c]));
  const rows = byId(all);
  const failures = byId(pending);
  requireThat(rows.size === all.length && failures.size === pending.length &&
    (!prior || rows.has(prior.channel) || failures.has(prior.channel)), 409);
  for (const [id, row] of [...rows, ...failures]) {
    requireThat(channel(id) && row.pubkey === node && row.is_public === false && row.is_acceptor === false &&
      row.is_one_way === false && row.channel_features === "0x1" && row.state?.state_name === "Closed" &&
      noLockedTransfers(row), 409);
    const saved = known(row);
    requireThat(saved?.proposal, 409);
    const ctx = JSON.parse(saved.proposal).opening_context;
    if (saved.local || saved.remote) {
      const closing = fingerprint([row.local_balance, row.remote_balance]);
      requireThat(rows.has(id) && row.state.state_flags !== "FUNDING_ABORTED" &&
        saved.local === closing && saved.remote === closing, 409);
    } else {
      requireThat(row.local_balance === ctx.local_amount && (!rows.has(id) || row.remote_balance === ctx.remote_amount), 409);
    }
    if (rows.has(id)) {
      requireThat(equal(row.funding_udt_type_script, rusd) &&
        typeof row.channel_outpoint === "string" && /^0x[a-f0-9]{64}00000000$/.test(row.channel_outpoint) &&
        (!saved.funding_hash || row.channel_outpoint === saved.funding_hash + "00000000"), 409);
    }
    if (row.state.state_flags === "FUNDING_ABORTED") {
      requireThat(row.shutdown_transaction_hash === null && equal(failures.get(id), row) &&
        (rows.has(id) ? equal(rows.get(id), row) : row.channel_outpoint === null && row.funding_udt_type_script === null &&
          row.enabled === false && row.remote_balance === "0x0" && row.latest_commitment_transaction_hash === null &&
          row.tlc_expiry_delta === "0x0" && row.tlc_fee_proportional_millionths === "0x0"), 409);
    } else {
      requireThat(!failures.has(id) && channel(row.shutdown_transaction_hash) &&
        ["COOPERATIVE", "UNCOOPERATIVE_LOCAL", "UNCOOPERATIVE_REMOTE"].includes(row.state.state_flags), 409);
    }
  }
}

// RC2 assigns a new final ID when it retries an opening after failing to
// construct the unsigned transaction. Keep the acceptor's receipt for each
// attempt, including ones that never produced a proposal for the signer.
export function openingAttempts(db, approval) {
  db.exec(`CREATE TABLE IF NOT EXISTS opening_acceptances (
    channel TEXT PRIMARY KEY, operation TEXT NOT NULL REFERENCES openings(operation), amount TEXT NOT NULL
  ) STRICT`);
  const record = db.prepare(`INSERT INTO opening_acceptances(channel,operation,amount)
    SELECT ?,operation,? FROM openings WHERE operation=? AND signer=? AND channel IS NULL
      AND NOT EXISTS (SELECT 1 FROM openings WHERE channel=?)
    ON CONFLICT(channel) DO UPDATE SET amount=excluded.amount
      WHERE operation=excluded.operation AND amount=excluded.amount`);
  const superseded = db.prepare(`SELECT a.amount FROM opening_acceptances a JOIN openings o USING(operation)
    WHERE a.channel=? AND o.channel IS NOT NULL AND o.channel!=a.channel AND o.proposal IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM openings WHERE channel=a.channel)`);
  return {
    record({ tenant, operation, key, amount }, id) {
      requireThat(tenant === approval.tenant && channel(id) && pubkey(key) &&
        typeof amount === "string" && /^0x[1-9a-f][0-9a-f]{0,31}$/.test(amount), 502);
      requireThat(record.run(id, amount, operation, key, id).changes === 1, 409);
    },
    pending(list) {
      requireThat(Array.isArray(list?.channels), 502);
      const ids = new Set();
      return { ...list, channels: list.channels.filter(row => {
        const id = row?.channel_id;
        requireThat(channel(id) && !ids.has(id), 409);
        ids.add(id);
        const accepted = superseded.get(id);
        if (!accepted) return true;
        // Never discard an actor, a proposal ID, or an unmatched failure.
        // Compare the complete RC2 synthetic record, including zero balances
        // for pending transfers. Unexpected fields must also stop recovery.
        requireThat(rate(row.created_at) && typeof row.failure_detail === "string" && row.failure_detail.length &&
          equal(row, {
            channel_id: id, pubkey: approval.node, is_acceptor: false, is_public: false, is_one_way: false,
            channel_features: "0x1", channel_outpoint: null, funding_udt_type_script: null,
            state: { state_name: "Closed", state_flags: "FUNDING_ABORTED" },
            local_balance: accepted.amount, remote_balance: "0x0", offered_tlc_balance: "0x0",
            received_tlc_balance: "0x0", pending_tlcs: [], latest_commitment_transaction_hash: null,
            shutdown_transaction_hash: null, enabled: false, tlc_expiry_delta: "0x0",
            tlc_fee_proportional_millionths: "0x0", created_at: row.created_at, failure_detail: row.failure_detail,
          }), 409);
        return false;
      }) };
    },
  };
}

export function channelLedger(db, approval, profile) {
  db.exec(`CREATE TABLE IF NOT EXISTS openings (
    operation TEXT PRIMARY KEY, signer TEXT UNIQUE NOT NULL, request TEXT NOT NULL,
    expires INTEGER NOT NULL, keys TEXT NOT NULL, shutdown TEXT NOT NULL,
    channel TEXT UNIQUE, proposal TEXT
  ) STRICT;
  CREATE TABLE IF NOT EXISTS actions (
    operation TEXT NOT NULL, kind TEXT NOT NULL, fingerprint TEXT NOT NULL, PRIMARY KEY (operation,kind)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS receipts (
    operation TEXT NOT NULL, kind TEXT NOT NULL, funding_hash TEXT, PRIMARY KEY (operation,kind)
  ) STRICT;`);
  const latest = db.prepare("SELECT * FROM openings ORDER BY rowid DESC LIMIT 1");
  const previous = db.prepare(`SELECT o.operation, o.proposal, r.funding_hash, l.fingerprint AS local, p.fingerprint AS remote
    FROM openings o LEFT JOIN receipts r ON o.operation=r.operation AND r.kind='submit_signed_funding_tx'
    LEFT JOIN actions l ON l.operation=o.operation AND l.kind='local_balance'
    LEFT JOIN actions p ON p.operation=o.operation AND p.kind='remote_balance' WHERE o.channel=?`);
  function known(row) {
    const saved = previous.get(row.channel_id);
    if (row.pending_tlcs.length) {
      // Require the original sent debit and both signed closing balances
      // before treating a retained outbound cancellation as history.
      const [t] = row.pending_tlcs;
      requireThat(row.pending_tlcs.length === 1 && t.status.Outbound === "RemoveAckConfirmed" &&
        t.forwarding_channel_id === null && t.forwarding_tlc_id === null &&
        saved?.funding_hash && saved.local && saved.remote &&
        db.prepare(`SELECT 1 FROM transfers WHERE operation=? AND hash=? AND debit=? AND inbound=0 AND sent=1`)
          .get(saved.operation, digest(t.payment_hash), digest(t.amount)), 409);
    }
    return saved;
  }
  const receipt = db.prepare("SELECT funding_hash FROM receipts WHERE operation=? AND kind=?");
  const watchOnly = db.prepare(`SELECT 1 FROM actions WHERE operation=$operation AND kind='create_watch_channel'
    AND NOT EXISTS (SELECT 1 FROM actions WHERE operation=$operation AND kind<>'create_watch_channel')
    AND NOT EXISTS (SELECT 1 FROM receipts WHERE operation=$operation AND kind<>'create_watch_channel')`);
  const commitmentsOnly = db.prepare(`SELECT 1 FROM actions WHERE operation=$operation AND kind='create_watch_channel'
    AND EXISTS (SELECT 1 FROM actions WHERE operation=$operation AND kind='submit_channel_signatureCompleteReceivedCommitment')
    AND NOT EXISTS (SELECT 1 FROM actions WHERE operation=$operation AND kind NOT IN
      ('create_watch_channel','submit_channel_signatureCompleteReceivedCommitment','submit_channel_signatureSendCommitmentSigned'))
    AND NOT EXISTS (SELECT 1 FROM receipts WHERE operation=$operation AND kind NOT IN
      ('create_watch_channel','confirm_unfunded_opening'))`);
  const shutdown = db.prepare(`SELECT c.fingerprint=s.fingerprint AS cooperative FROM actions s
    LEFT JOIN actions c ON c.operation=s.operation AND c.kind='cooperative_close'
    WHERE s.operation=? AND s.kind='shutdown_channel'`);
  const acknowledge = db.prepare("INSERT INTO receipts VALUES(?,?,?)");
  const insert = db.prepare(`INSERT OR IGNORE INTO openings(operation,signer,request,expires,keys,shutdown)
    VALUES(?,?,?,?,?,?)`);
  const bind = db.prepare("UPDATE OR IGNORE openings SET channel=?, proposal=? WHERE operation=? AND channel IS NULL");
  const extend = db.prepare("UPDATE openings SET expires=? WHERE operation=? AND expires=?");
  function renew(saved, expires) {
    const now = Date.now();
    requireThat(Number.isSafeInteger(expires) && expires > now, 409);
    if (expires === saved.expires) return;
    requireThat(saved.expires <= now && extend.run(expires, saved.operation, saved.expires).changes === 1, 409);
  }
  const lock = db.prepare(`INSERT INTO actions VALUES(?,?,?) ON CONFLICT(operation,kind) DO UPDATE
    SET fingerprint=excluded.fingerprint WHERE actions.fingerprint=excluded.fingerprint`);

  // The ledger has already pinned the exact request. A retry can advance the
  // device cursor while Fiber is still processing it, before a receipt exists.
  const inFlight = new Map();
  async function dispatch(operation, method, request, rpc) {
    const key = operation + "/" + method;
    const ongoing = inFlight.get(key);
    if (ongoing) {
      await rpc("list_channels", { include_closed: true });
      return ongoing;
    }
    const result = rpc(method, request);
    inFlight.set(key, result);
    try { return await result; } finally { inFlight.delete(key); }
  }

  return async ({ method, params }, guard, rpc, status) => {
    if (method === "open_channel_with_external_funding") {
      const { recover_only, renewed_until, ...opening } = params;
      fields(opening, "intent request supersedes");
      const keys = checkOpen(opening, approval, profile);
      const { intent, request, supersedes } = opening;
      requireThat(recover_only === undefined || (recover_only === true && renewed_until === undefined));
      // Validate the current Biscuit even for a cached response. Never infer
      // abandonment from the absence of a row after a provider restart.
      const { channels } = await rpc("list_channels", { include_closed: true });
      const { channels: pending } = await rpc("list_channels", { only_pending: true });
      requireThat(Array.isArray(channels) && Array.isArray(pending), 502);
      guard();
      const prior = latest.get();
      const hash = fingerprint(opening);
      // The expired client can retrieve the exact recorded proposal. A
      // cache miss can never turn that read into a new Fiber RPC.
      if (recover_only) {
        requireThat(prior?.operation === intent.operation && prior.request === hash && prior.proposal, 409);
        return JSON.parse(prior.proposal);
      }
      const expires = renewed_until === undefined ? intent.expires : renewed_until;
      requireThat(Number.isSafeInteger(expires) && expires > Date.now() &&
        (renewed_until === undefined || intent.expires <= Date.now()), 409);
      if (prior?.operation === intent.operation) {
        requireThat(prior.request === hash && !receipt.get(prior.operation, "confirm_unfunded_opening"), 409);
        renew(prior, expires);
        if (prior.proposal) return JSON.parse(prior.proposal);
      } else {
        requireThat(prior ? prior.channel && prior.channel === supersedes : supersedes === null, 409);
        checkInventory(channels, pending, prior, known, approval.node);
        requireThat(insert.run(intent.operation, keys.tlc_base_key, hash, expires,
          JSON.stringify(keys), JSON.stringify(request.shutdown_script)).changes === 1, 409);
      }
      const proposal = await dispatch(intent.operation, method, request, rpc);
      guard();
      fields(proposal, "channel_id opening_context unsigned_funding_tx");
      requireThat(channel(proposal.channel_id) && proposal.opening_context && proposal.unsigned_funding_tx, 502);
      requireThat(bind.run(proposal.channel_id, JSON.stringify(proposal), intent.operation).changes === 1, 409);
      return proposal;
    }

    const saved = latest.get();
    requireThat(saved?.channel, 409);
    if (method === "confirm_unfunded_opening") {
      fields(params, "operation channel_id funding_tx_hash");
      const { operation, channel_id, funding_tx_hash } = params;
      requireThat(saved.proposal && operation === saved.operation && channel_id === saved.channel && channel(funding_tx_hash), 409);
      const proposal = JSON.parse(saved.proposal);
      requireThat(proposal.channel_id === channel_id &&
        JsonRpcTransformers.transactionTo(proposal.unsigned_funding_tx).hash() === funding_tx_hash, 409);
      const all = await rpc("list_channels", { include_closed: true });
      const pending = await rpc("list_channels", { only_pending: true });
      guard();
      requireThat(Array.isArray(all?.channels) && Array.isArray(pending?.channels), 502);
      if (all.channels.some(c => c.channel_id === channel_id) ||
          !pending.channels.some(c => c.channel_id === channel_id && c.state?.state_flags === "FUNDING_ABORTED") ||
          !commitmentsOnly.get({ operation })) return null;
      checkInventory(all.channels, pending.channels, saved, known, approval.node);
      // A funding attempt is journaled before its RPC. Seal a definitive
      // rejection before replying, so a late wallet return cannot dispatch.
      const prior = receipt.get(operation, method);
      if (prior) requireThat(prior.funding_hash === funding_tx_hash, 409);
      else acknowledge.run(operation, method, funding_tx_hash);
      return { all, pending, stopped: { operation, binding: { channel_id, funding_tx_hash } } };
    }
    if (method === "get_opening_status") {
      fields(params, "operation channel_id signing");
      const { operation, channel_id, signing } = params;
      requireThat(typeof signing === "boolean" && saved.proposal && operation === saved.operation &&
        channel_id === saved.channel, 409);
      // One cursor advance, separate RC2 observations. The signer still checks
      // both inventories and both signing queues before releasing any bytes.
      const all = await rpc("list_channels", { include_closed: true });
      const pending = await rpc("list_channels", { only_pending: true });
      requireThat(Array.isArray(all?.channels) && Array.isArray(pending?.channels), 502);
      const row = all.channels.find(c => c.channel_id === channel_id);
      requireThat(!row || !receipt.get(operation, "confirm_unfunded_opening"), 409);
      if (row && (signing || row.state?.state_name === "Closed")) {
        const request = await rpc("get_channel_signing_status", { channel_id });
        const tower = await rpc("get_watchtower_signing_status", { channel_id });
        return { all, pending, signing: request, tower };
      }
      // Every signature or funding dispatch is recorded before its RPC. A
      // local review interrupted before that point can outlive a removed actor.
      guard();
      if (!row && pending.channels.some(c => c.channel_id === channel_id && c.state?.state_flags === "FUNDING_ABORTED") &&
          watchOnly.get({ operation })) {
        checkInventory(all.channels, pending.channels, saved, known, approval.node);
        return { all, pending, unsubmitted: { operation, channel_id } };
      }
      return { all, pending };
    }
    requireThat(!receipt.get(saved.operation, "confirm_unfunded_opening"), 409);
    if (method === "renew_opening") {
      fields(params, "operation channel_id expires");
      requireThat(params.operation === saved.operation && params.channel_id === saved.channel, 409);
      await rpc("list_channels", { include_closed: true });
      guard();
      renew(saved, params.expires);
      return null;
    }
    if (method === "channel_online") {
      fields(params, "channel_id");
      requireThat(params.channel_id === saved.channel);
      const list = await rpc("list_channels", { include_closed: true });
      return channelOnline(approval, saved.channel, list, status);
    }

    const funding = method === "submit_signed_funding_tx";
    fields(params, funding ? "operation request funding_tx_hash" : "operation request");
    const { operation, request: req } = params;
    requireThat(operation === saved.operation && req?.channel_id === saved.channel, 409);
    const proposal = JSON.parse(saved.proposal);
    const ctx = proposal.opening_context;
    let kind = method;
    let closing = false;
    if (method === "create_watch_channel") {
      const keys = JSON.parse(saved.keys);
      requireThat(equal(req, {
        channel_id: saved.channel, channel_features: "0x1", funding_udt_type_script: rusd,
        local_funding_pubkey: keys.funding_pubkey, local_settlement_key_pubkey: keys.tlc_base_key,
        remote_funding_pubkey: ctx.remote_funding_key, remote_settlement_key: ctx.remote_settlement_key,
        settlement_data: { local_amount: ctx.local_amount, remote_amount: ctx.remote_amount, tlcs: [] },
      }));
    } else if (method === "submit_channel_signature") {
      checkSignature(req);
      const current = await rpc("get_channel_signing_status", { channel_id: saved.channel });
      const pending = current?.status;
      requireThat(current?.channel_id === saved.channel && pending?.type === "SignatureRequired" &&
        pending.request_id === req.request_id && pending.content?.v2?.channel_id === saved.channel, 409);
      closing = pending.transition === "SendClosingSigned";
      if (closing) {
        requireThat(shutdown.get(operation)?.cooperative && pending.settlement === null &&
          pending.content.content?.type === "CooperativeCloseTransaction", 409);
      } else {
        requireThat(["CompleteReceivedCommitment", "SendCommitmentSigned"].includes(pending.transition) &&
          pending.settlement?.local_amount === ctx.local_amount && pending.settlement.remote_amount === ctx.remote_amount &&
          equal(pending.settlement.tlcs, []), 409);
      }
      kind += pending.transition;
    } else if (method === "submit_watchtower_signature") {
      const rows = (await rpc("list_channels", { include_closed: true })).channels.filter(c => c.channel_id === saved.channel);
      const row = rows[0];
      requireThat(rows.length === 1 && row.state?.state_name === "Closed" &&
        /^UNCOOPERATIVE_(LOCAL|REMOTE)\|WAITING_ONCHAIN_SETTLEMENT$/.test(row.state.state_flags) &&
        channel(row.shutdown_transaction_hash) && equal(row.funding_udt_type_script, rusd) &&
        equal(row.pending_tlcs, []) && row.offered_tlc_balance === "0x0" && row.received_tlc_balance === "0x0", 409);
      const current = await rpc("get_watchtower_signing_status", { channel_id: saved.channel });
      checkPayout(req, current, JSON.parse(saved.shutdown));
      kind += req.request_id;
      closing = true;
    } else if (funding) {
      requireThat(channel(params.funding_tx_hash));
      checkFunding(req, proposal);
    } else {
      requireThat(method === "shutdown_channel" && typeof req.force === "boolean");
      fields(req, req.force ? "channel_id force" : "channel_id force close_script fee_rate");
      requireThat(req.force || (rate(req.fee_rate) && equal(req.close_script, JSON.parse(saved.shutdown))));
      if (profile && !req.force) requireThat(BigInt(req.fee_rate) <= BigInt(profile.funding.policy.max_close_fee_rate));
    }
    guard();
    requireThat(method === "shutdown_channel" || closing || (!shutdown.get(operation) && Date.now() < saved.expires), 409);
    // Record digests before dispatch, never signed transactions or credentials.
    requireThat(lock.run(operation, kind, fingerprint(req)).changes === 1, 409);
    if (method === "shutdown_channel" && !req.force) {
      requireThat(lock.run(operation, "cooperative_close", fingerprint(req)).changes === 1, 409);
    }
    if (!funding && method !== "shutdown_channel" && method !== "create_watch_channel") return rpc(method, req);
    const expected = funding ? params.funding_tx_hash : null;
    const prior = receipt.get(operation, kind);
    if (prior) {
      requireThat(prior.funding_hash === expected, 409);
      await rpc("list_channels", { include_closed: true });
      guard();
      return funding ? { channel_id: saved.channel, funding_tx_hash: expected } : null;
    }
    const result = await dispatch(operation, method, req, rpc);
    guard();
    requireThat(equal(result, funding ? { channel_id: saved.channel, funding_tx_hash: expected } : null), 502);
    acknowledge.run(operation, kind, expected);
    return result;
  };
}
