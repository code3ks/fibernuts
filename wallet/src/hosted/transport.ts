import { check, type Approval, type HostedProfile, randomId, sha256, SignerError, utf8 } from "./profile";
import type { Vault } from "./vault";
import type { Binding, PaymentView } from "./channel";

type Method = "register" | "head" | "list_channels" | "get_opening_status" | "confirm_unfunded_opening" | "retire_unbound_opening" | "get_channel_signing_status"
  | "send_payment" | "get_payment" | "get_payment_status" | "new_invoice" | "get_invoice" | "cancel_invoice" | "settle_invoice" | "submit_payment_signature"
  | "get_watchtower_signing_status" | "submit_watchtower_signature" | "reserve_opening"
  | "open_channel_with_external_funding" | "renew_opening" | "create_watch_channel" | "submit_channel_signature"
  | "submit_signed_funding_tx" | "channel_online" | "shutdown_channel";
const MAX_RESPONSE = 256 * 1024;

export interface OpeningStatus {
  all: string;
  pending: string;
  signing?: string;
  tower?: string;
  unsubmitted?: { operation: string; channel_id: string };
  stopped?: { operation: string; binding: Binding };
}

function base64url(data: Uint8Array) {
  return btoa(Array.from(data, c => String.fromCharCode(c)).join(""))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

const header = base64url(utf8.encode(JSON.stringify({ alg: "ES256", typ: "fibernuts-tenant+jws" })));

export async function readJson(response: Response): Promise<unknown> {
  check(response.headers.get("content-type")?.split(";")[0] === "application/json", "UnknownData");
  const reader = response.body?.getReader();
  check(reader, "UnknownData");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let raw = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      check(size <= MAX_RESPONSE, "UnknownData");
      try { raw += decoder.decode(value, { stream: true }); }
      catch { throw new SignerError("UnknownData"); }
    }
    let body;
    try { body = JSON.parse(raw + decoder.decode()); }
    catch { throw new SignerError("UnknownData"); }
    check(JSON.stringify(body) === raw, "UnknownData");
    return body;
  } finally {
    void reader.cancel().catch(() => {});
  }
}

export class Transport {
  private snapshots = false;
  private receipts = false;

  constructor(
    private readonly vault: Vault, private readonly profile: HostedProfile, private readonly approval: Approval,
  ) {}

  // Negotiate on an ordinary authenticated reply. Older gateways keep the
  // original read sequence without probing an unsupported method or retrying
  // a failed snapshot as a legacy request.
  async paymentStatus(operation: string, channel_id: string, signal: AbortSignal, payment?: PaymentView) {
    if (!this.snapshots) return null;
    const raw = await this.send("get_payment_status", { operation, channel_id,
      ...(payment && { payment: payment.id, payment_hash: payment.hash }) }, signal);
    return this.parseStatus(JSON.parse(raw), channel_id, payment);
  }

  async submitPaymentSignature(params: { operation: string; channel_id: string; payment: string; payment_hash: string; request: unknown },
    payment: PaymentView, signal: AbortSignal, until: number) {
    check(params.payment === payment.id && params.payment_hash === payment.hash, "SignerConflict");
    const combined = this.receipts;
    const raw = await this.send("submit_payment_signature", combined ? { ...params, include_status: true } : params, signal, until);
    const reply = JSON.parse(raw);
    const receipt = combined ? reply?.receipt : reply;
    check(receipt && Object.keys(receipt).length === 1 &&
      (receipt.type === "Applied" || receipt.type === "AlreadyApplied"), "UnknownData");
    if (!combined) return null;
    check(Object.keys(reply).length === 2 && reply.status, "UnknownData");
    return this.parseStatus(reply.status, params.channel_id, payment);
  }

  private parseStatus(data: unknown, channel_id: string, payment?: PaymentView) {
    check(data && typeof data === "object", "UnknownData");
    const { all, pending, signing, tower, online, result } = data as {
      all?: { channels?: { channel_id: string; state?: { state_name: string } }[] };
      pending?: { channels?: unknown[] }; signing?: { channel_id: string }; tower?: { channel_id: string };
      online?: boolean; result?: { invoice?: { data?: { payment_hash: string } }; payment_hash?: string };
    };
    check(Array.isArray(all?.channels) && Array.isArray(pending?.channels), "UnknownData");
    const matching = all.channels.filter(row => row?.channel_id === channel_id);
    check(matching.length === 1 &&
      signing?.channel_id === channel_id && tower?.channel_id === channel_id && typeof online === "boolean" &&
      Object.keys(data).length === (payment ? 6 : 5) && (payment
        ? (payment.inbound ? result?.invoice?.data?.payment_hash : result?.payment_hash) === payment.hash
        : result === undefined), "UnknownData");
    return { node: { all: JSON.stringify(all), pending: JSON.stringify(pending), signing: JSON.stringify(signing),
      tower: JSON.stringify(tower), online: online && matching[0].state?.state_name === "ChannelReady" },
      result: payment ? JSON.stringify(result) : undefined };
  }

  // After a lost reply only the two already recorded cursor values may be adopted.
  // An older database must never learn a new head and continue signing.
  async recover(signal: AbortSignal): Promise<void> {
    const { pending, head } = this.vault.cursor;
    if (pending === null) return;
    const match = await this.send("head", { pending }, signal);
    check(match === "before" || match === "after", "SignerConflict");
    await this.vault.moveCursor({ head: match === "after" ? pending : head, pending: null });
  }

  async openingStatus(operation: string, channel_id: string, signing: boolean, signal: AbortSignal): Promise<OpeningStatus> {
    const deadline = Date.now() + 15_000;
    const online = () => !signal.aborted && globalThis.navigator?.onLine !== false && Date.now() < deadline;
    let raw: string;
    for (let attempt = 0; ; attempt++) {
      try {
        // Even a read moves the device cursor. Resolve each lost reply
        // before asking for a fresh snapshot of the same opening.
        if (attempt) {
          await this.recover(signal);
          check(online(), "Unavailable");
        }
        raw = await this.send("get_opening_status", { operation, channel_id, signing }, signal);
        break;
      } catch (error) {
        if (attempt >= 2 || !(error instanceof SignerError) || !["Unavailable", "SlowDown"].includes(error.reason) || !online()) throw error;
        if (attempt) await new Promise(resolve => setTimeout(resolve, 750));
        if (!online()) throw error;
      }
    }
    const data = JSON.parse(raw);
    const { all, pending, signing: request, tower, unsubmitted } = data ?? {};
    check(Array.isArray(all?.channels) && Array.isArray(pending?.channels), "UnknownData");
    const result = { all: JSON.stringify(all), pending: JSON.stringify(pending) };
    if (request || tower) {
      check(request?.channel_id === channel_id && tower?.channel_id === channel_id &&
        Object.keys(data).length === 4, "UnknownData");
      return { ...result, signing: JSON.stringify(request), tower: JSON.stringify(tower) };
    }
    if (unsubmitted) {
      check(unsubmitted.operation === operation && unsubmitted.channel_id === channel_id &&
        Object.keys(unsubmitted).length === 2 && Object.keys(data).length === 3, "UnknownData");
      return { ...result, unsubmitted: { operation, channel_id } };
    }
    check(Object.keys(data).length === 2, "UnknownData");
    return result;
  }

  async confirmUnfunded(operation: string, binding: Binding, signal: AbortSignal): Promise<OpeningStatus | null> {
    const raw = await this.send("confirm_unfunded_opening", { operation, ...binding }, signal);
    const data = JSON.parse(raw);
    if (data === null) return null;
    const { all, pending, stopped } = data;
    check(Array.isArray(all?.channels) && Array.isArray(pending?.channels) && Object.keys(data).length === 3 &&
      stopped?.operation === operation && Object.keys(stopped).length === 2 &&
      stopped.binding?.channel_id === binding.channel_id && stopped.binding.funding_tx_hash === binding.funding_tx_hash &&
      Object.keys(stopped.binding).length === 2, "UnknownData");
    return { all: JSON.stringify(all), pending: JSON.stringify(pending), stopped };
  }

  async send(method: Method, params: unknown, signal: AbortSignal, protectedUntil?: number): Promise<string> {
    const { vault, profile, approval } = this;
    const { head, pending } = vault.cursor;
    check(method === "head" ? pending !== null : pending === null, "SignerConflict");
    const token = method === "register" || method === "head"
      ? null : await vault.step<string>({ type: "access" });
    const now = Date.now();
    const id = randomId();
    const signedPayment = ["send_payment", "new_invoice", "settle_invoice", "submit_payment_signature"].includes(method);
    // Enforce the lease on the gateway too, including after a delayed delivery.
    if (signedPayment || method === "submit_signed_funding_tx" || method === "submit_watchtower_signature") {
      check(Number.isSafeInteger(protectedUntil), "ProtectionUnavailable");
    }
    const expires = Math.min(now + 30_000, protectedUntil ?? now + 30_000);
    check(Number.isSafeInteger(expires) && expires > now, "ProtectionUnavailable");
    const scope = {
      profile: approval.profile, context: approval.context, tenant: approval.tenant,
      aud: profile.origin, node: profile.node, chain: profile.chain,
      asset: profile.asset, mint: profile.mint, unit: profile.unit,
    };
    const payload = {
      ...scope, id, previous: head, issued: now, expires,
      method, params, bearer: token ? await sha256(token) : null,
    };
    const signingInput = header + "." + base64url(utf8.encode(JSON.stringify(payload)));
    const signature = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" }, vault.device.signer, utf8.encode(signingInput),
    );
    const envelope = signingInput + "." + base64url(new Uint8Array(signature));
    const headers: Record<string, string> = { "Content-Type": "application/jose" };
    if (token) headers.Authorization = "Bearer " + token;
    let handedOff = false;
    try {
      const timeout = method === "open_channel_with_external_funding" ? 27_000 :
        protectedUntil !== undefined ? 24_000 : 12_000;
      const request = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
      // A suspended tab can resume with a completed fetch and a paused timer.
      // Validate before reserving a cursor, handing off, and accepting a reply.
      const fresh = () => {
        const time = Date.now();
        if (protectedUntil !== undefined) check(time < protectedUntil, "ProtectionUnavailable");
        check(!request.aborted && time >= payload.issued && time < payload.expires, "Unavailable");
      };
      fresh();
      if (signedPayment) {
        await vault.step({ type: "record_request", payment: (params as { payment: string }).payment, envelope },
          { pending: id, checkedAt: null });
      } else if (method !== "head") {
        await vault.moveCursor({ pending: id, checkedAt: null });
      }
      fresh();
      handedOff = true;
      const response = await fetch(profile.origin + "/v1/tenant", {
        method: "POST", headers, body: envelope,
        cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
        signal: request,
      });
      fresh();
      if (response.status === 401) throw new SignerError("AuthExpired");
      if (response.status === 423) throw new SignerError("ReapprovalRequired");
      if (response.status === 502) throw new SignerError("UnknownData");
      if (response.status === 409) throw new SignerError("SignerConflict");
      if (response.status === 403) throw new SignerError("ScopeMismatch");
      if (response.status === 429) throw new SignerError("SlowDown");
      if (response.status === 504 && method === "open_channel_with_external_funding") {
        throw new SignerError("Unavailable", "proposal");
      }
      if (response.status === 408 || response.status >= 500) throw new SignerError("Unavailable", "lsp");
      check(response.status === 200, "UnknownData");
      const body = await readJson(response) as { id: string; result: string };
      check(body?.id === id && typeof body.result === "string" &&
        JSON.stringify(body) === JSON.stringify({ id, result: body.result }), "UnknownData");
      const result = body.result;
      if (method !== "head" && method !== "reserve_opening") {
        let decoded;
        try { decoded = JSON.parse(result); } catch { throw new SignerError("UnknownData"); }
        check(JSON.stringify(decoded) === result, "UnknownData");
      }
      fresh();
      // Expiry during the commit cannot invalidate an already accepted reply.
      if (method !== "head") await vault.moveCursor({ head: id, pending: null });
      this.snapshots = response.headers.get("FiberNuts-Payment-Status") === "1";
      this.receipts = this.snapshots && response.headers.get("FiberNuts-Payment-Receipt") === "1";
      return result;
    } catch (error) {
      if (!handedOff && vault.cursor.head === head && vault.cursor.pending === id) {
        await vault.moveCursor({ head, pending: null });
      }
      if (signal.aborted) throw new SignerError("SignedOut");
      if (error instanceof SignerError && (error.reason !== "Unavailable" || error.service)) throw error;
      throw new SignerError("Unavailable", "lsp");
    }
  }
}
