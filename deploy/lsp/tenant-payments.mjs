// Private payment mode. The tenant can act only on the funded opening and
// the exact RUSD invoice it registered. Never store payloads or secrets here.
import { isDeepStrictEqual as equal } from "node:util";
import { asset, channel, digest, fields, noLockedTransfers, requireThat } from "./tenant-scope.mjs";
import { channelOnline, checkSignature } from "./tenant-channels.mjs";

export const paymentMethods = new Set([
  "new_invoice", "get_invoice", "settle_invoice", "send_payment", "get_payment", "get_payment_status", "submit_payment_signature",
]);

const script = { code_hash: asset.codeHash, hash_type: "type", args: asset.args };
const fingerprint = value => digest(JSON.stringify(value));
const hex = value => "0x" + value.toString(16);
const cents = value => typeof value === "string" && /^0x[1-9a-f][0-9a-f]{0,31}$/.test(value) &&
  BigInt(value) % 1_000_000n === 0n && BigInt(value) / 1_000_000n <= BigInt(Number.MAX_SAFE_INTEGER);

function checkInvoice(req, hash) {
  fields(req, "amount currency payment_hash expiry final_expiry_delta allow_mpp udt_type_script hash_algorithm");
  requireThat(cents(req.amount) && req.currency === "Fibt" && req.payment_hash === hash &&
    req.expiry === hex(900) && req.final_expiry_delta === hex(86_400_000) && req.hash_algorithm === "ckb_hash" &&
    req.allow_mpp === false && equal(req.udt_type_script, script));
}

function checkSend(req, hash, mintNode, provider) {
  fields(req, "invoice payment_hash target_pubkey amount udt_type_script trampoline_hops max_parts keysend allow_self_payment " +
    "max_fee_amount max_fee_rate tlc_expiry_limit dry_run");
  requireThat(typeof req.invoice === "string" && req.invoice.length <= 8192 && /^fibt[1-9][0-9]*1[a-z0-9]{112,}$/.test(req.invoice) &&
    cents(req.amount) && req.invoice.startsWith("fibt" + BigInt(req.amount).toString() + "1") &&
    req.target_pubkey === mintNode && req.payment_hash === hash && equal(req.udt_type_script, script) &&
    equal(req.trampoline_hops, [provider]) && req.max_parts === "0x1" && req.keysend === false && req.allow_self_payment === false &&
    req.tlc_expiry_limit === hex(1_209_600_000) && typeof req.dry_run === "boolean");
  const { max_fee_amount, max_fee_rate, dry_run, ...terms } = req;
  const amount = BigInt(req.amount);
  const cap = amount * 5n / 1000n;
  requireThat(typeof max_fee_amount === "string" && /^0x(0|[1-9a-f][0-9a-f]{0,31})$/.test(max_fee_amount));
  const fee = BigInt(max_fee_amount);
  requireThat(fee <= cap && (!dry_run || fee === cap) && max_fee_rate === hex((fee * 1000n + amount - 1n) / amount));
  return fingerprint(terms);
}

async function paymentStatus(approval, channel_id, transfer, payment_hash, rpc, status, wait) {
  const read = async () => {
    const signing = await rpc("get_channel_signing_status", { channel_id });
    requireThat(signing?.channel_id === channel_id &&
      ["SignatureRequired", "NoSignatureRequired"].includes(signing.status?.type), 502);
    const result = transfer ? await rpc(transfer.inbound ? "get_invoice" : "get_payment", { payment_hash }) : undefined;
    if (transfer) requireThat(transfer.inbound
      ? result?.invoice?.data?.payment_hash === payment_hash &&
        ["Open", "Received", "Paid", "Cancelled", "Expired"].includes(result.status)
      : result?.payment_hash === payment_hash && ["Created", "Inflight", "Success", "Failed"].includes(result.status), 502);
    const all = await rpc("list_channels", { include_closed: true });
    requireThat(Array.isArray(all?.channels), 502);
    const rows = all.channels.filter(row => row?.channel_id === channel_id);
    requireThat(rows.length === 1, 409);
    return { all, signing, result, row: rows[0] };
  };
  let { all, signing, result, row } = await read();
  // RC2 can report Success or Paid before the last commitment clears.
  // A held invoice needs the browser immediately to decide on release.
  if (wait && transfer && row.state?.state_name === "ChannelReady" && signing.status.type === "NoSignatureRequired" &&
      result.status !== "Received" && (["Created", "Inflight", "Open"].includes(result.status) ||
        (Array.isArray(row.pending_tlcs) && row.pending_tlcs.some(t => t?.payment_hash === payment_hash) && !noLockedTransfers(row)))) {
    await wait(channel_id);
    // Notifications only wake the reader. Revalidate under the same guard, even on timeout.
    ({ all, signing, result } = await read());
  }
  const pending = await rpc("list_channels", { only_pending: true });
  const tower = await rpc("get_watchtower_signing_status", { channel_id });
  requireThat(Array.isArray(pending?.channels) && tower?.channel_id === channel_id, 502);
  const online = await channelOnline(approval, channel_id, all, status);
  return { all, pending, signing, tower, online, result };
}

export function paymentLedger(db, approval, mintNode) {
  requireThat(typeof mintNode === "string" && /^0[23][0-9a-f]{64}$/.test(mintNode) && mintNode !== approval.node);
  db.exec(`CREATE TABLE IF NOT EXISTS transfers (
    payment TEXT PRIMARY KEY, operation TEXT NOT NULL, hash TEXT UNIQUE NOT NULL, inbound INTEGER NOT NULL,
    terms TEXT NOT NULL, fee TEXT, sent INTEGER NOT NULL, debit TEXT
  ) STRICT;`);
  const opening = db.prepare(`SELECT o.channel,o.operation,o.proposal FROM openings o
    WHERE o.rowid=(SELECT max(rowid) FROM openings) AND EXISTS
    (SELECT 1 FROM actions WHERE operation=o.operation AND kind='submit_signed_funding_tx')
    AND NOT EXISTS (SELECT 1 FROM actions WHERE operation=o.operation AND kind='shutdown_channel')`);
  const find = db.prepare("SELECT * FROM transfers WHERE payment=? AND operation=? AND hash=?");
  const start = db.prepare("INSERT OR IGNORE INTO transfers VALUES(?,?,?,?,?,NULL,?,?)");
  const price = db.prepare("UPDATE transfers SET fee=? WHERE payment=? AND sent=0 AND fee IS NULL");
  const send = db.prepare("UPDATE transfers SET sent=1, debit=? WHERE payment=? AND sent=0 AND terms=? AND fee=?");
  const lock = db.prepare(`INSERT INTO actions VALUES(?,?,?) ON CONFLICT(operation,kind) DO UPDATE
    SET fingerprint=excluded.fingerprint WHERE actions.fingerprint=excluded.fingerprint`);
  const balance = db.prepare(`INSERT INTO actions VALUES(?,?,?) ON CONFLICT(operation,kind) DO UPDATE
    SET fingerprint=excluded.fingerprint`);

  return async ({ method, params }, guard, rpc, status, wait) => {
    const snapshot = method === "get_payment_status";
    const beforeDispatch = snapshot && params?.payment === undefined;
    fields(params, beforeDispatch ? "operation channel_id" :
      snapshot ? "operation channel_id payment payment_hash" : "operation channel_id payment payment_hash request");
    const { operation, channel_id, payment, payment_hash, request } = params;
    const current = opening.get();
    requireThat(current && current.operation === operation && current.channel === channel_id, 409);
    if (beforeDispatch) return paymentStatus(approval, channel_id, null, null, rpc, status);
    requireThat(typeof payment === "string" && /^[0-9a-f]{32}$/.test(payment) && channel(payment_hash), 409);
    const hash = digest(payment_hash);
    const transfer = find.get(payment, operation, hash);
    if (method === "new_invoice" || method === "send_payment") {
      const inbound = method === "new_invoice";
      if (inbound) checkInvoice(request, payment_hash);
      const terms = inbound ? fingerprint(request) : checkSend(request, payment_hash, mintNode, approval.node);
      guard();
      if (inbound || request.dry_run) {
        requireThat(start.run(payment, operation, hash, Number(inbound), terms, Number(inbound),
          inbound ? digest(request.amount) : null).changes === 1, 409);
      } else {
        // Mark sent before dispatch. After a crash or timeout only get_payment is permitted.
        const debit = hex(BigInt(request.amount) + BigInt(request.max_fee_amount));
        requireThat(transfer?.inbound === 0 && send.run(digest(debit), payment, terms, request.max_fee_amount).changes === 1, 409);
      }
      const result = await rpc(method, request);
      if (!inbound && request.dry_run) {
        guard();
        requireThat(result?.payment_hash === payment_hash && result.status === "Created" &&
          typeof result.fee === "string" && /^0x(0|[1-9a-f][0-9a-f]{0,31})$/.test(result.fee) &&
          BigInt(result.fee) <= BigInt(request.max_fee_amount) && price.run(result.fee, payment).changes === 1, 502);
      }
      return result;
    }
    requireThat(transfer?.sent === 1, 409);
    if (snapshot) return paymentStatus(approval, channel_id, transfer, payment_hash, rpc, status, wait);
    if (method === "get_invoice" || method === "get_payment") {
      requireThat(!!transfer.inbound === (method === "get_invoice") && equal(request, { payment_hash }));
      return rpc(method, request);
    }
    if (method === "settle_invoice") {
      fields(request, "payment_hash payment_preimage");
      requireThat(transfer.inbound && request.payment_hash === payment_hash && channel(request.payment_preimage));
      guard();
      requireThat(lock.run(operation, method + payment, fingerprint(request)).changes === 1, 409);
      return rpc(method, request);
    }
    requireThat(method === "submit_payment_signature" && request?.channel_id === channel_id);
    checkSignature(request);
    const result = await rpc("get_channel_signing_status", { channel_id });
    const pending = result?.status;
    requireThat(result?.channel_id === channel_id && pending?.type === "SignatureRequired" &&
      pending.request_id === request.request_id && pending.content?.v2?.channel_id === channel_id, 409);
    const tlcs = pending.settlement?.tlcs;
    if (["CompleteReceivedCommitment", "SendCommitmentSigned"].includes(pending.transition)) {
      requireThat(Array.isArray(tlcs) && tlcs.length <= 1 &&
        tlcs.every(t => t.payment_hash === payment_hash && t.inbound === !!transfer.inbound &&
          typeof t.payment_amount === "string" && digest(t.payment_amount) === transfer.debit), 409);
    } else {
      requireThat(["SendRevokeAndAck", "CompleteReceivedRevokeAndAck"].includes(pending.transition) &&
        pending.settlement === null, 409);
    }
    guard();
    requireThat(lock.run(operation, method + request.request_id, fingerprint({ payment, request, pending })).changes === 1, 409);
    // Retain a digest for each clear commitment. A later opening needs both
    // signed views to agree with the closed actor, even after a lost reply.
    if (tlcs?.length === 0) {
      const { local_amount, remote_amount, for_remote } = pending.settlement;
      const initial = JSON.parse(current.proposal).opening_context;
      requireThat(for_remote === (pending.transition === "SendCommitmentSigned") &&
        [local_amount, remote_amount].every(v => typeof v === "string" && /^0x(0|[1-9a-f][0-9a-f]{0,31})$/.test(v)) &&
        BigInt(local_amount) + BigInt(remote_amount) === BigInt(initial.local_amount) + BigInt(initial.remote_amount), 409);
      balance.run(operation, for_remote ? "remote_balance" : "local_balance", fingerprint([local_amount, remote_amount]));
    }
    return rpc("submit_channel_signature", request);
  };
}
