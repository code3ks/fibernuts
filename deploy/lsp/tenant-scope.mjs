import { createHash } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";

export const genesis = "0x10639e0895502b5688a6be8cf69460d76541bfa4821629d86d62ba0aae3f9606";
export const asset = {
  codeHash: "0x1142755a044bf2ee358cba9f2da187ce928c91cd4dc8692ded0337efa677d21a",
  hashType: "type",
  args: "0x878fcc6f1f08d48e87bb1c3b3d5083f23f8a39c5d5c764f253b55b998526439b",
};
export const digest = bytes => createHash("sha256").update(bytes).digest("hex");
export const hash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
export const channel = value => typeof value === "string" && /^0x[a-f0-9]{64}$/.test(value);

// RC2 retains a failed removal until the next commitment. RemoveWaitAck
// can also report zero locked value, but still requires a signature.
export function acknowledged(t) {
  return channel(t?.payment_hash) &&
    typeof t.amount === "string" && /^0x[1-9a-f][0-9a-f]{0,31}$/.test(t.amount) &&
    typeof t.id === "string" && /^0x(0|[1-9a-f][0-9a-f]{0,15})$/.test(t.id) &&
    typeof t.expiry === "string" && /^0x[1-9a-f][0-9a-f]{0,15}$/.test(t.expiry) &&
    (equal(t.status, { Outbound: "RemoveAckConfirmed" }) || equal(t.status, { Inbound: "RemoveAckConfirmed" }));
}

export function noLockedTransfers(row) {
  const tlcs = row.pending_tlcs;
  return row.offered_tlc_balance === "0x0" && row.received_tlc_balance === "0x0" &&
    Array.isArray(tlcs) && tlcs.every(acknowledged) &&
    new Set(tlcs.map(t => t.id + !!t.status.Inbound)).size === tlcs.length;
}

export class Denied extends Error {
  constructor(status) {
    super("Request rejected");
    this.status = status;
  }
}

// Only an exact, hash-scoped RC2 response is evidence about session absence.
export class MissingPayment extends Denied {
  constructor() { super(503); }
}

export function requireThat(ok, status = 403) {
  if (!ok) throw new Denied(status);
}

export function fields(object, names) {
  requireThat(object && typeof object === "object" && !Array.isArray(object) &&
    equal(Object.keys(object).sort(), names.split(" ").sort()));
}
