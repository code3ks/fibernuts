import { ChainReader, freshPaymentScan, MissingFundingCell, script, type Cell, type FundingTransaction, type Script } from "./chain";
import { check, SignerError, type Approval, type HostedProfile, type OpeningIntent, type PublicIdentity } from "./profile";
import type { OpeningStatus, Transport } from "./transport";
import type { Vault } from "./vault";

type Stage = "Unregistered" | "CredentialIssued" | "SignerRestored" | "FundingReview" | "ProposalVerified"
  | "AwaitingWalletSignature" | "FundingDispatchRecorded" | "FundingSubmitted" | "ChannelPending"
  | "ChannelReady" | "Closing" | "Closed";
type Reason = "AuthExpired" | "ScopeMismatch" | "UnknownData" | "SignerUnavailable" | "SignerConflict"
  | "StorageFailure" | "UnknownOutcome" | "ChainConflict" | "ProtectionUnavailable" | "PeerClosing";

export interface Binding { channel_id: string; funding_tx_hash: string }
export interface PaymentView {
  id: string;
  mintKey: string;
  amount: number;
  inbound: boolean;
  hash: string;
  expires: number;
  fee: string;
  prepared: string | null;
  signedUpdates: number;
  status: "Preparing" | "Review" | "Dispatched" | "Created" | "Inflight" | "Success" |
    "Open" | "Received" | "Paid" | "Failed";
  released: boolean;
  balanced: boolean;
  onchain?: "Transferred" | "Returned" | "Recovered";
  melt?: { state: "reserved" } | { state: "submitted"; at: number } | null;
  finished: boolean;
}

export interface CloseReview {
  fee_rate: number;
  local_fee: number;
  remote_fee: number;
  transaction: FundingTransaction;
}

export interface PayoutReview {
  request_id: string;
  wallet_input?: Cell;
  replay?: boolean;
  expires_at_ms: number;
  fee_rate: number;
  fee: number;
  transaction: FundingTransaction;
}

export interface PaymentQuote {
  mint: string; unit: string; id: string; invoice: string; amount: number; expires: number;
}

interface Offer { invoice: string | null; quote: PaymentQuote | null }
interface Instruction { signature?: unknown; settle?: unknown; until?: number }
export interface Checkpoint {
  version: 1;
  profile: string;
  operation: string;
  revision: number;
  tenant: string;
  stage: Stage;
  binding?: Binding;
  problem?: { status: "Recoverable"; reason: Reason }
    | { status: "Failed"; reason: "UserDeclined" | "OpeningRejected" | "FundingAborted" };
}

export interface ChannelConfig {
  rpc: string;
  monitor?: string;
  policy: {
    peer: Script;
    funding_lock: Script;
    commitment_lock: Script;
    wallet_deps: FundingTransaction["cell_deps"];
    funding_deps: FundingTransaction["cell_deps"];
    commitment_cell_deps: number;
    epoch_duration_ms: number;
    minimum_shutdown_fee: number;
    commitment_delay_epoch: number;
    commitment_fee_rate: number;
    funding_fee_rate: number;
    max_fee: number;
    max_reserve: number;
    max_close_fee: number;
    max_close_fee_rate: number;
    confirmations: number;
  };
}

export interface FundingReview {
  intent: OpeningIntent;
  binding: Binding;
  review_started: boolean;
  commitments_signed: boolean;
  inputs: Cell[];
  transaction: FundingTransaction;
  /** Decimal integers. RUSD quantities use base units and CKB costs use shannons. */
  costs: {
    rusd: string; change_rusd: string; debit: string; change: string;
    reserve: string; wallet_fee: string; funding_fee: string; service_fee: "0";
  };
}

export interface WalletRequest {
  continuation: string;
  inputs: Cell[];
  proposal: { channel_id: string; unsigned_funding_tx: FundingTransaction };
}

// Only an independent protection monitor may provide this evidence. A successful
// status poll or an idle watchtower cannot establish current protection.
export type ProtectionMonitor = (point: Checkpoint, signal: AbortSignal) => Promise<{
  operation: string; binding: Binding; protected_until: number;
} | null>;

interface NodeStatus extends OpeningStatus {
  online?: boolean;
  protection?: Awaited<ReturnType<ProtectionMonitor>>;
}

type PaymentStatus = Awaited<ReturnType<Transport["paymentStatus"]>>;

interface Owner {
  profile: HostedProfile;
  approval: Approval;
  vault: Vault;
  rpc: Transport;
  session(): symbol;
  run<T>(operation: (signal: AbortSignal) => Promise<T>, access?: "session" | "local"): Promise<T>;
  identity(): PublicIdentity;
  update(identity: PublicIdentity): void;
  check(signal: AbortSignal): Promise<void>;
}

function reason(error: SignerError): Reason {
  switch (error.reason) {
    case "AuthExpired": case "ReapprovalRequired": return "AuthExpired";
    case "InsufficientRUSD": case "InsufficientCapacity": case "InsufficientRecovery": case "RouteCapacity": return "ScopeMismatch";
    case "Unavailable": case "RecoveryRequired": return "UnknownOutcome";
    case "SelectAccount": case "ChallengeExpired": case "SlowDown": case "Busy": case "SignedOut": return "SignerUnavailable";
    default: return error.reason;
  }
}

// Both reads have finished. A network retry must not hide a conflicting
// chain observation or bypass a rate limit from the other service.
function gatewayResult<T>(gateway: PromiseSettledResult<T>, chain: PromiseSettledResult<unknown>): T {
  if (gateway.status === "fulfilled") return gateway.value;
  const error = gateway.reason;
  if (error instanceof SignerError && ["Unavailable", "SlowDown"].includes(error.reason) &&
      chain.status === "rejected" && chain.reason instanceof SignerError && chain.reason.reason !== "Unavailable") {
    throw chain.reason;
  }
  throw error;
}

export class HostedChannel {
  readonly #owner: Owner;
  readonly #scans = new WeakMap<object, {
    payment: string; hash: string; prepared: string; revision: number; session: symbol;
    signal: AbortSignal; reader: ChainReader; status: PaymentStatus; at: number;
  }>();
  constructor(owner: Owner) { this.#owner = owner; }

  /** Local identity for reviews that must expire on logout or credential renewal. */
  get session() { return this.#owner.session(); }

  get profile(): HostedProfile {
    return structuredClone(this.#owner.profile);
  }

  get checkpoint(): Checkpoint | null {
    return structuredClone(this.#owner.identity().checkpoint ?? null);
  }

  get intent(): OpeningIntent | null {
    return structuredClone(this.#owner.identity().channelIntent ?? null);
  }

  get openingAttempted() { return this.#owner.identity().openingAttempted === true; }
  get renewalPending() { return this.#owner.identity().renewalPending === true; }
  get payment() { return structuredClone(this.#owner.identity().payment ?? null); }
  get closing() { return structuredClone(this.#owner.identity().closing ?? null); }
  get balances() { return structuredClone(this.#owner.identity().balances ?? null); }

  /** Explicit approval after expiry. Never changes an opening or dispatches funding. */
  renewOpening(expected: Checkpoint, expires: number) {
    return this.#run(expected, async signal => {
      const renewal = await this.#step({ kind: "renew", expires });
      if (renewal) {
        const result = await this.#owner.rpc.send("renew_opening", renewal, signal);
        check(result === "null", "UnknownData");
        await this.#step({ kind: "renewal_accepted", expires });
      }
      return this.checkpoint!;
    });
  }

  get #config() {
    const config = this.#owner.profile.funding;
    check(config, "ScopeMismatch");
    return config;
  }

  async #step<T = unknown>(action: object): Promise<T> {
    const expected = this.checkpoint;
    const { identity, value } = await this.#owner.vault.step<{ identity: PublicIdentity; value: T }>(
      { type: "channel", expected, action }, { checkedAt: null });
    this.#owner.update(identity);
    return value;
  }

  #run<T>(expected: Checkpoint | null, operation: (signal: AbortSignal) => Promise<T>, local = false) {
    check(this.#config && JSON.stringify(expected) === JSON.stringify(this.checkpoint), "SignerConflict");
    const point = this.checkpoint;
    check(!point || (point.profile === "0x" + this.#owner.approval.profile &&
      point.tenant === this.#owner.approval.tenant), "SignerConflict");
    return this.#owner.run(async signal => {
      try {
        return await operation(signal);
      } catch (e) {
        const error = e instanceof SignerError ? e : new SignerError("UnknownData");
        const current = this.checkpoint;
        // A fresh observation can invalidate an approval. Recording the stale
        // approval as a new fault would invalidate the next review too.
        const stale = error.reason === "SignerConflict" && current?.revision !== point?.revision;
        if (!stale && !signal.aborted && current && current.stage !== "Closed" && current.problem?.status !== "Failed" &&
            error.reason !== "StorageFailure") {
          await this.#step({ kind: "problem", reason: reason(error) });
        }
        throw error;
      }
    }, local ? "local" : "session");
  }

  begin(expected: Checkpoint | null, amount: string, expires: number) {
    const { wallet, shutdown } = this.#owner.profile;
    const policy = { ...this.#config.policy, wallet: script(wallet), shutdown: script(shutdown) };
    return this.#run(expected, async () => {
      await this.#step({ kind: "start", profile: "0x" + this.#owner.approval.profile, amount, expires, policy });
      return this.checkpoint!;
    }, true);
  }

  prepare(expected: Checkpoint) {
    return this.#run(expected, async signal => {
      if (expected.stage === "FundingReview" && !expected.problem) return this.checkpoint!;
      await this.#owner.check(signal);
      await this.#step({ kind: "prepare" });
      return this.checkpoint!;
    });
  }

  decline(expected: Checkpoint) {
    const attempted = this.openingAttempted;
    return this.#run(expected, async signal => {
      if (attempted) {
        const { intent, request, supersedes } = await this.#step<{ intent: unknown; request: unknown; supersedes: unknown }>({ kind: "open" });
        const result = JSON.parse(await this.#owner.rpc.send("retire_unbound_opening", { intent, request, supersedes }, signal));
        check(result?.stopped && Array.isArray(result.all?.channels) && Array.isArray(result.pending?.channels) &&
          Object.keys(result).length === 3, "UnknownData");
        await this.#step({ kind: "retire_unbound", stopped: result.stopped,
          all: JSON.stringify(result.all), pending: JSON.stringify(result.pending) });
      } else await this.#step({ kind: "decline" });
      return this.checkpoint!;
    }, !attempted);
  }

  open(expected: Checkpoint) {
    return this.#run(expected, async signal => {
      const params = await this.#step({ kind: "open" });
      const proposal = await this.#owner.rpc.send("open_channel_with_external_funding", params, signal);
      const tx = JSON.parse(proposal)?.unsigned_funding_tx;
      const cells = await new ChainReader(this.#config, signal).inputs(tx);
      signal.throwIfAborted();
      await this.#step({ kind: "bind", proposal, ...cells });
      return this.checkpoint!;
    });
  }

  reviewFunding(expected: Checkpoint) {
    return this.#run(expected, () => this.#step<FundingReview>({ kind: "review_funding" }), true);
  }

  watch(expected: Checkpoint) {
    const { operation } = expected;
    return this.#run(expected, async signal => {
      const request = await this.#step({ kind: "watch" });
      const result = await this.#owner.rpc.send("create_watch_channel", { operation, request }, signal);
      check(result === "null", "UnknownData");
      return this.checkpoint!;
    });
  }

  async #node(signal: AbortSignal, monitor?: ProtectionMonitor, observing = false): Promise<NodeStatus> {
    const { rpc } = this.#owner;
    const point = this.checkpoint!;
    check(point?.binding, "SignerConflict");
    const { channel_id } = point.binding;
    const beforeWatch = observing && point.stage === "ProposalVerified";
    const opening = point.stage === "ProposalVerified" || point.stage === "AwaitingWalletSignature" ||
      point.stage === "FundingDispatchRecorded"
      ? await rpc.openingStatus(point.operation, channel_id, !beforeWatch, signal) : undefined;
    const all = opening?.all ?? await rpc.send("list_channels", { include_closed: true }, signal);
    const pending = opening?.pending ?? await rpc.send("list_channels", { only_pending: true }, signal);
    const row = JSON.parse(all)?.channels?.find((c: { channel_id: string }) => c.channel_id === channel_id);
    if (observing && opening && !row && !opening.unsubmitted && JSON.parse(pending).channels.some(
      (c: { channel_id: string; state?: { state_flags?: string } }) =>
        c.channel_id === channel_id && c.state?.state_flags === "FUNDING_ABORTED")) {
      return await rpc.confirmUnfunded(point.operation, point.binding, signal) ?? opening;
    }
    if (opening && point.stage !== "FundingDispatchRecorded") return opening;
    if (!row || row.state?.state_name === "Closed") return { all, pending };
    const signing = opening?.signing ?? await rpc.send("get_channel_signing_status", { channel_id }, signal);
    const tower = opening?.tower ?? await rpc.send("get_watchtower_signing_status", { channel_id }, signal);
    const online = row.state?.state_name === "ChannelReady" &&
      await rpc.send("channel_online", { channel_id }, signal) === "true";
    const protection = monitor ? await monitor(point, signal) : null;
    signal.throwIfAborted();
    return { all, pending, signing, tower, online, protection };
  }

  async #evidence(signal: AbortSignal, monitor: ProtectionMonitor, payment?: PaymentView,
    reader = new ChainReader(this.#config, signal), received?: PaymentStatus) {
    const point = this.checkpoint;
    check(point?.binding && point.stage === "ChannelReady", "SignerConflict");
    const { operation, binding } = point;
    const { rpc } = this.#owner;
    const snapshot = async () => {
      const params = payment && this.#params(payment);
      if (received) return received;
      const status = await rpc.paymentStatus(operation, binding.channel_id, signal, payment);
      if (status) return status;
      const node = await this.#node(signal);
      const result = payment && await rpc.send(payment.inbound ? "get_invoice" : "get_payment", params, signal);
      return { node, result };
    };
    // These sources are independent. Even on a chain or monitor outage, let
    // the signed request finish updating the durable cursor before recovery.
    const [status, coverage, funding] = await Promise.allSettled([
      snapshot(), Promise.resolve().then(() => monitor(point, signal)), reader.payment(binding),
    ]);
    signal.throwIfAborted();
    // A spent input requires a full chain scan even if the provider returned a
    // status. An inconclusive payment update must not mask a peer close.
    if (funding.status === "rejected" && funding.reason instanceof MissingFundingCell) throw funding.reason;
    const { node, result } = gatewayResult(status, funding);
    const protection = coverage.status === "fulfilled" && coverage.value;
    if (funding.status === "fulfilled" && protection && node.signing && node.online &&
        protection.protected_until > Date.now()) {
      return { evidence: { node: { ...node, protection }, ...funding.value }, result };
    }
    const error = funding.status === "rejected" ? funding.reason : coverage.status === "rejected" ? coverage.reason :
      new SignerError("ProtectionUnavailable");
    // Keep the authenticated status even when independent checks fail. A
    // status-only poll cannot sign or release a held invoice.
    if (payment && result && error instanceof SignerError &&
        ["ProtectionUnavailable", "ChainConflict", "Unavailable", "SlowDown"].includes(error.reason)) {
      await this.#transfer<null>({ kind: "poll", id: payment.id, prepared: payment.prepared, result });
    }
    throw error;
  }

  #transfer<T>(command: object) {
    return this.#step<T>({ kind: "payment", command });
  }

  #params(payment: PaymentView, request: unknown = { payment_hash: payment.hash }) {
    const point = this.checkpoint;
    check(point?.binding && this.payment?.id === payment.id && !this.payment?.finished, "SignerConflict");
    return { operation: point.operation, channel_id: point.binding.channel_id,
      payment: payment.id, payment_hash: payment.hash, request };
  }

  preparePayment(expected: Checkpoint, mintKey: string, amount: number, monitor: ProtectionMonitor, quote?: PaymentQuote) {
    return this.#run(expected, async signal => {
      const { evidence } = await this.#evidence(signal, monitor);
      const request = await this.#transfer({ kind: "start", amount, mint_key: mintKey, quote, evidence });
      const payment = this.payment!;
      const result = await this.#owner.rpc.send(payment.inbound ? "new_invoice" : "send_payment",
        this.#params(payment, request), signal, Math.min(evidence.node.protection.protected_until, payment.expires));
      return this.#transfer<Offer>({ kind: "prepared", id: payment.id, lookup: false, result });
    });
  }

  resumeOffer(expected: Checkpoint, payment: PaymentView) {
    return this.#run(expected, async signal => {
      const { id } = payment;
      if (payment.status === "Preparing" && payment.inbound) {
        const result = await this.#owner.rpc.send("get_invoice", this.#params(payment), signal);
        return this.#transfer<Offer>({ kind: "prepared", id, lookup: true, result });
      }
      return this.#transfer<Offer>({ kind: "review", id });
    });
  }

  discardOffer(expected: Checkpoint, id: string, release: () => void) {
    return this.#run(expected, async signal => {
      // Fence a rolled-back vault before releasing an interrupted reservation.
      await this.#owner.rpc.send("list_channels", { include_closed: true }, signal);
      const current = this.payment;
      check(current?.id === id && !current.prepared && !current.finished &&
        (current.status === "Preparing" || current.status === "Review"), "SignerConflict");
      release();
      return this.#transfer<null>({ kind: "discard", id });
    });
  }

  dispatchPayment(expected: Checkpoint, payment: PaymentView, quote: PaymentQuote, prepared: string,
    monitor: ProtectionMonitor, reserve: () => boolean) {
    return this.#run(expected, async signal => {
      const { evidence } = await this.#evidence(signal, monitor);
      const until = Math.min(evidence.node.protection.protected_until, payment.expires, quote.expires);
      // A suspended tab may have consumed the review window during the evidence read.
      // Commit the wallet reservation before the signer records a dispatch.
      if (!reserve()) return null;
      const request = await this.#transfer({ kind: "dispatch", id: payment.id, quote, fee: payment.fee, prepared, evidence });
      if (payment.inbound) {
        check(request === null && until > Date.now(), "RecoveryRequired");
        signal.throwIfAborted();
        await this.#transfer({ kind: "handoff_melt", id: payment.id, prepared });
        signal.throwIfAborted();
      } else {
        check(request, "SignerConflict");
        // Even a successful RPC response is only a hint. Reconcile the original hash.
        await this.#owner.rpc.send("send_payment", this.#params(payment, request), signal, until);
      }
      return until;
    });
  }

  cancelUnpaidInvoice(expected: Checkpoint, payment: PaymentView) {
    return this.#run(expected, async signal => {
      check(payment.inbound && payment.prepared && !payment.released && !payment.signedUpdates &&
        ["Dispatched", "Open"].includes(payment.status), "SignerConflict");
      const result = await this.#owner.rpc.send("cancel_invoice", this.#params(payment), signal);
      await this.#transfer({ kind: "poll", id: payment.id, prepared: payment.prepared, result });
      check(this.payment?.status === "Failed", "RecoveryRequired");
    });
  }

  // A closed actor has no signing queue. Its status is still useful, and
  // must never trigger another send, signature or preimage release.
  closingPayment(expected: Checkpoint, payment: PaymentView) {
    return this.#run(expected, async signal => {
      check(expected.stage === "Closing" || expected.stage === "Closed", "SignerConflict");
      check(payment.prepared && !payment.balanced, "SignerConflict");
      const result = await this.#owner.rpc.send(payment.inbound ? "get_invoice" : "get_payment",
        this.#params(payment), signal);
      await this.#transfer({ kind: "poll", id: payment.id, prepared: payment.prepared, result });
    });
  }

  advancePayment(expected: Checkpoint, payment: PaymentView, prepared: string, monitor: ProtectionMonitor, series: object = {}) {
    return this.#run(expected, async signal => {
      const rpc = this.#owner.rpc;
      const saved = this.#scans.get(series);
      this.#scans.delete(series);
      // A receipt may supply the next provider observation once, within
      // this uninterrupted signing loop. Chain and monitor reads stay fresh.
      const next = saved?.signal === signal && saved.session === this.session && saved.payment === payment.id &&
        saved.hash === payment.hash && saved.prepared === prepared && saved.revision === expected.revision &&
        freshPaymentScan(saved.at) ? saved : undefined;
      const reader = next?.reader ?? new ChainReader(this.#config, signal);
      check(payment.prepared === prepared, "SignerConflict");
      const scan = await this.#evidence(signal, monitor, payment, reader, next?.status).catch(async error => {
        // Look for a confirmed spend before interpreting a dead funding
        // cell or missing signing queue as a connectivity problem.
        if (error instanceof MissingFundingCell) {
          const { live } = await this.#observe(signal, false, monitor);
          if (!live && (this.checkpoint?.stage === "Closing" || this.checkpoint?.stage === "Closed")) return null;
        }
        throw error;
      });
      if (!scan) return { advanced: false, protectedUntil: undefined };
      const { evidence, result } = scan;
      check(result, "UnknownData");
      const action = await this.#transfer<Instruction | null>({ kind: "poll", id: payment.id, prepared, result, evidence });
      const until = evidence.node.protection.protected_until;
      if (action?.signature) {
        const { channel_id } = this.#params(payment);
        const [current, next] = await Promise.allSettled([
          rpc.send("get_channel_signing_status", { channel_id }, signal), reader.nextPayment(expected.binding!, signal),
        ]);
        signal.throwIfAborted();
        check(gatewayResult(current, next) === evidence.node.signing, "SignerConflict");
        if (next.status === "rejected") throw next.reason;
        const at = Date.now();
        const status = await rpc.submitPaymentSignature(this.#params(payment, action.signature), payment, signal, until);
        this.#scans.set(series, { payment: payment.id, hash: payment.hash, prepared, revision: this.checkpoint!.revision,
          session: this.session, signal, reader: next.value, status, at });
      } else if (action?.settle) {
        check(action.until && payment.inbound, "SignerConflict");
        const receipt = await rpc.send("settle_invoice", this.#params(payment, action.settle), signal,
          Math.min(until, action.until));
        check(receipt === "{}", "UnknownData");
      }
      // Only a poll with a live funding cell, an online peer, a current
      // protection lease and fully signed balances can make this transition.
      const current = this.payment;
      const balanced = !action && current?.id === payment.id && current.balanced;
      return { advanced: !!action, protectedUntil: balanced ? until : undefined };
    });
  }

  finishPayment(expected: Checkpoint, id: string, prepared: string) {
    return this.#run(expected, () => this.#transfer<null>({ kind: "finish", id, prepared }));
  }

  walletRequest(expected: Checkpoint, fresh = false) {
    return this.#run(expected, async signal => {
      const node = await this.#node(signal);
      const chain = await this.#chain(signal);
      signal.throwIfAborted();
      return this.#step<WalletRequest>({ kind: "wallet", node, chain, fresh });
    });
  }

  pendingWallet(expected: Checkpoint) {
    return this.#run(expected, () => this.#step<WalletRequest>({ kind: "pending_wallet" }), true);
  }

  recordFunding(expected: Checkpoint, continuation: string, transaction: FundingTransaction) {
    let signed: string;
    try { signed = JSON.stringify(structuredClone(transaction)); }
    catch { throw new SignerError("UnknownData"); }
    return this.#run(expected, async () => {
      await this.#step({ kind: "record", continuation, signed });
      return this.checkpoint!;
    }, true);
  }

  async #chain(signal: AbortSignal) {
    const binding = this.checkpoint?.binding;
    check(binding, "SignerConflict");
    const { inputs } = await this.#step<{ inputs: Cell[] }>({ kind: "observe" });
    return new ChainReader(this.#config, signal).scan(binding, inputs);
  }

  async #observe(signal: AbortSignal, dispatch: boolean, monitor?: ProtectionMonitor) {
    const chain = await this.#chain(signal);
    // The chain can establish a spend even when the tenant cannot be reached.
    let node = null;
    let failure;
    const identity = this.#owner.identity();
    if (identity.expires && !identity.registering) {
      try {
        await this.#owner.rpc.recover(signal);
        node = await this.#node(signal, monitor, true);
      } catch (error) { failure = error; }
    }
    signal.throwIfAborted();
    const result = await this.#step<{ can_submit: true } | { channel_id: string; signed_funding_tx: FundingTransaction } | null>(
      { kind: "reconcile", chain, node, dispatch: dispatch && !!node });
    if (failure && dispatch && this.checkpoint?.stage === "FundingDispatchRecorded") throw failure;
    if (failure instanceof SignerError && ["ReapprovalRequired", "AuthExpired"].includes(failure.reason)) throw failure;
    const request = dispatch && node && result && "signed_funding_tx" in result ? result : null;
    const canSubmit = !dispatch && !!result && "can_submit" in result && result.can_submit === true;
    const nodeError = failure instanceof SignerError ? failure : undefined;
    return { request, canSubmit, node, nodeError, live: chain.observation.type === "confirmed" && !!chain.observation.live };
  }

  observe(expected: Checkpoint, monitor?: ProtectionMonitor) {
    return this.#run(expected, async signal => {
      const { canSubmit, node, nodeError, live } = await this.#observe(signal, false, monitor);
      const closing = live && this.checkpoint?.stage === "Closing" && node?.signing
        ? JSON.parse(node.signing)?.status : undefined;
      const needsCloseSignature = !this.closing?.force && closing?.type === "SignatureRequired" && closing.transition === "SendClosingSigned";
      const opening = node && (expected.stage === "ProposalVerified" || expected.stage === "AwaitingWalletSignature")
        ? JSON.parse(node.all).channels.find((row: { channel_id: string }) => row.channel_id === expected.binding?.channel_id)
        : undefined;
      return { checkpoint: this.checkpoint!, canSubmit, needsCloseSignature, nodeObserved: !!node, nodeError,
        openedAt: opening ? Number(opening.created_at) : undefined, stopped: !!node?.stopped };
    }, true);
  }

  async reconcile(expected: Checkpoint, monitor?: ProtectionMonitor) {
    return (await this.observe(expected, monitor)).checkpoint;
  }

  submitFunding(expected: Checkpoint, monitor: ProtectionMonitor) {
    const { operation } = expected;
    const funding_tx_hash = expected.binding?.funding_tx_hash;
    return this.#run(expected, async signal => {
      check(this.checkpoint?.stage === "FundingDispatchRecorded", "SignerConflict");
      const { request, node } = await this.#observe(signal, true, monitor);
      if (request) {
        const receipt = await this.#owner.rpc.send("submit_signed_funding_tx", { operation, request, funding_tx_hash }, signal,
          node?.protection?.protected_until);
        await this.#step({ kind: "submitted", receipt });
      }
      return this.checkpoint!;
    });
  }

  reviewClose(expected: Checkpoint, feeRate: number, cellDeps: FundingTransaction["cell_deps"], monitor?: ProtectionMonitor) {
    const cell_deps = structuredClone(cellDeps);
    if (expected.problem?.reason === "PeerClosing") {
      return this.#run(expected, async signal => this.#step<CloseReview>({
        kind: "review_peer_close", cell_deps, node: await this.#node(signal, monitor),
      }));
    }
    return this.#run(expected, () => this.#step<CloseReview>({ kind: "review_close", fee_rate: feeRate, cell_deps }), true);
  }

  reviewPayout(expected: Checkpoint, feeRate: number, cellDeps: FundingTransaction["cell_deps"]) {
    const intent = { kind: "review", fee_rate: feeRate, cell_deps: structuredClone(cellDeps) };
    return this.#run(expected, async signal => {
      const evidence = await this.#payoutEvidence(signal);
      return this.#step<PayoutReview>({ kind: "payout", ...evidence, intent });
    });
  }

  submitPayout(expected: Checkpoint, approval: PayoutReview, sign?: (commitment: Cell) => Promise<string>) {
    const { replay, ...review } = structuredClone(approval);
    return this.#run(expected, async signal => {
      const point = this.checkpoint;
      check(point?.binding, "SignerConflict");
      const { channel_id } = point.binding;
      let evidence = await this.#payoutEvidence(signal, review);
      let witness: string | undefined;
      if (review.wallet_input && !replay) {
        check(sign, "SignerConflict");
        // Rebuild the request from the current commitment and the exact
        // reserve shown on screen before opening a transaction prompt.
        const deps = JSON.parse(evidence.tower).status.content?.transaction?.cell_deps;
        check(Array.isArray(deps) && deps.length <= review.transaction.cell_deps.length, "SignerConflict");
        const cell_deps = review.transaction.cell_deps.slice(0, deps.length);
        const latest = await this.#step<PayoutReview>({ kind: "payout", ...evidence,
          intent: { kind: "review", fee_rate: review.fee_rate, cell_deps } });
        check(JSON.stringify(latest) === JSON.stringify(review), "SignerConflict");
        witness = await sign(evidence.chain.live);
        evidence = await this.#payoutEvidence(signal, review);
      }
      const request = await this.#step({ kind: "payout", ...evidence, intent: { kind: "approve", review, witness } });
      const rpc = this.#owner.rpc;
      check(await rpc.send("get_watchtower_signing_status", { channel_id }, signal) === evidence.tower, "SignerConflict");
      const receipt = await rpc.send("submit_watchtower_signature", { operation: point.operation, request },
        signal, review.expires_at_ms);
      check(receipt === '{"type":"Applied"}' || receipt === '{"type":"AlreadyApplied"}', "UnknownData");
      return this.checkpoint!;
    });
  }

  async #payoutEvidence(signal: AbortSignal, review?: PayoutReview) {
    const point = this.checkpoint;
    check(point?.stage === "Closing" && point.binding, "SignerConflict");
    const { channel_id } = point.binding;
    const tower = await this.#owner.rpc.send("get_watchtower_signing_status", { channel_id }, signal);
    const status = JSON.parse(tower)?.status;
    check(status?.type === "ExternalFundingRequired" && Number(status.expires_at_ms) > Date.now(), "RecoveryRequired");
    const tlc = status.content?.key_purpose?.type === "Tlc";
    if (review) check(tlc === !!review.wallet_input && status.request_id === review.request_id, "SignerConflict");
    const chain = await new ChainReader(this.#config, signal).payout(point.binding,
      tlc ? { wallet: script(this.profile.wallet), point: review?.wallet_input?.out_point } : undefined);
    signal.throwIfAborted();
    return { tower, chain };
  }

  close(expected: Checkpoint, approval: { force: true } | { force: false; review: CloseReview }, monitor?: ProtectionMonitor) {
    const { operation } = expected;
    const intent = { kind: "close", force: approval.force, fee_rate: approval.force ? 0 : approval.review.fee_rate,
      approval: approval.force ? null : structuredClone(approval.review) };
    return this.#run(expected, async signal => {
      const { node, live } = await this.#observe(signal, false, monitor);
      check(node && live, "RecoveryRequired");
      // #run fenced the approved revision. This observation alone may
      // change the problem and revision. Rust rechecks both payouts and fees.
      const point = this.checkpoint;
      check(point?.operation === operation && point.tenant === expected.tenant && point.profile === expected.profile &&
        point.stage === expected.stage && point.binding && point.binding.channel_id === expected.binding?.channel_id &&
        point.binding.funding_tx_hash === expected.binding.funding_tx_hash, "SignerConflict");
      const request = await this.#step({ ...intent, node });
      if (request !== null) {
        const result = await this.#owner.rpc.send("shutdown_channel", { operation, request }, signal,
          intent.force ? undefined : node.protection?.protected_until);
        check(result === "null", "UnknownData");
        await this.#step({ kind: "close_accepted" });
      }
      if (!intent.force && monitor) await this.#signClose(signal, monitor);
      return this.checkpoint!;
    });
  }

  continueClose(expected: Checkpoint, monitor: ProtectionMonitor) {
    return this.#run(expected, async signal => {
      await this.#signClose(signal, monitor);
      return this.checkpoint!;
    });
  }

  async #signClose(signal: AbortSignal, monitor: ProtectionMonitor) {
    // A shutdown acknowledgement can precede the peer's signing request.
    // Retry observations only. Never dispatch another shutdown on this path.
    const deadline = Date.now() + 20_000;
    for (let pause = 0; Date.now() < deadline; pause = Math.min(1_000, 200 + pause * 2)) {
      if (pause) await new Promise(resolve => setTimeout(resolve, pause));
      signal.throwIfAborted();
      if (await this.#closingTurn(signal, monitor)) return;
    }
    throw new SignerError("RecoveryRequired");
  }

  async #closingTurn(signal: AbortSignal, monitor: ProtectionMonitor) {
    const point = this.checkpoint;
    check(point?.stage === "Closing" && point.binding, "SignerConflict");
    const { channel_id } = point.binding;
    // RC2 starts a short peer deadline at shutdown. Read the independent
    // chain concurrently, but always finish the device cursor write.
    const [status, funding] = await Promise.allSettled([
      this.#node(signal, monitor), new ChainReader(this.#config, signal).payment(point.binding),
    ]);
    if (status.status === "rejected") throw status.reason;
    const node = status.value;
    const row = JSON.parse(node.all).channels.find((c: { channel_id: string }) => c.channel_id === channel_id);
    if (row?.state?.state_name === "Closed") return true;
    check(node.signing, "RecoveryRequired");
    if (JSON.parse(node.signing)?.status?.type === "NoSignatureRequired") return false;
    if (funding.status === "rejected") throw funding.reason;
    check(node.protection && node.protection.protected_until > Date.now(), "ProtectionUnavailable");
    const request = await this.#step({ kind: "sign_close", node, chain: funding.value.chain });
    check(await this.#owner.rpc.send("get_channel_signing_status", { channel_id }, signal) === node.signing, "SignerConflict");
    const receipt = await this.#owner.rpc.send("submit_channel_signature", { operation: point.operation, request },
      signal, node.protection.protected_until);
    check(receipt === '{"type":"Applied"}' || receipt === '{"type":"AlreadyApplied"}', "UnknownData");
    return true;
  }
}
