import { ChainReader, script, type Cell, type FundingTransaction, type Script } from "./chain";
import { check, SignerError, type Approval, type HostedProfile, type OpeningIntent, type PublicIdentity } from "./profile";
import type { Transport } from "./transport";
import type { Vault } from "./vault";

type Stage = "Unregistered" | "CredentialIssued" | "SignerRestored" | "FundingReview" | "ProposalVerified"
  | "AwaitingWalletSignature" | "FundingDispatchRecorded" | "FundingSubmitted" | "ChannelPending"
  | "ChannelReady" | "Closing" | "Closed";
type Reason = "AuthExpired" | "ScopeMismatch" | "UnknownData" | "SignerUnavailable" | "SignerConflict"
  | "StorageFailure" | "UnknownOutcome" | "ChainConflict" | "ProtectionUnavailable";

export interface Binding { channel_id: string; funding_tx_hash: string }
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
    case "InsufficientRUSD": case "InsufficientCapacity": return "ScopeMismatch";
    case "Unavailable": case "RecoveryRequired": return "UnknownOutcome";
    case "Busy": case "SignedOut": return "SignerUnavailable";
    default: return error.reason;
  }
}

export class HostedChannel {
  readonly #owner: Owner;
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
    return this.#run(expected, async () => {
      await this.#step({ kind: "decline" });
      return this.checkpoint!;
    }, true);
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

  async #node(signal: AbortSignal, monitor?: ProtectionMonitor) {
    const { rpc } = this.#owner;
    const point = this.checkpoint!;
    check(point?.binding, "SignerConflict");
    const { channel_id } = point.binding;
    const all = await rpc.send("list_channels", { include_closed: true }, signal);
    const pending = await rpc.send("list_channels", { only_pending: true }, signal);
    const row = JSON.parse(all)?.channels?.find((c: { channel_id: string }) => c.channel_id === channel_id);
    if (!row || (row.state?.state_name === "Closed" && point.stage !== "ProposalVerified")) return { all, pending };
    const signing = await rpc.send("get_channel_signing_status", { channel_id }, signal);
    const tower = await rpc.send("get_watchtower_signing_status", { channel_id }, signal);
    const online = row.state?.state_name === "ChannelReady" &&
      await rpc.send("channel_online", { channel_id }, signal) === "true";
    const protection = monitor ? await monitor(point, signal) : null;
    signal.throwIfAborted();
    return { all, pending, signing, tower, online, protection };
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
        node = await this.#node(signal, monitor);
      } catch (error) { failure = error; }
    }
    signal.throwIfAborted();
    const result = await this.#step<{ can_submit: true } | { channel_id: string; signed_funding_tx: FundingTransaction } | null>(
      { kind: "reconcile", chain, node, dispatch: dispatch && !!node });
    if (failure && dispatch && this.checkpoint?.stage === "FundingDispatchRecorded") throw failure;
    if (failure instanceof SignerError && ["ReapprovalRequired", "AuthExpired"].includes(failure.reason)) throw failure;
    const request = dispatch && node && result && "signed_funding_tx" in result ? result : null;
    const canSubmit = !dispatch && !!result && "can_submit" in result && result.can_submit === true;
    return { request, canSubmit, node, live: chain.observation.type === "confirmed" && !!chain.observation.live };
  }

  observe(expected: Checkpoint, monitor?: ProtectionMonitor) {
    return this.#run(expected, async signal => {
      const { canSubmit } = await this.#observe(signal, false, monitor);
      return { checkpoint: this.checkpoint!, canSubmit };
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

  close(expected: Checkpoint, approval: { force: true } | { force: false; feeRate: number }, monitor?: ProtectionMonitor) {
    const { operation } = expected;
    const intent = { kind: "close", force: approval.force, fee_rate: approval.force ? 0 : approval.feeRate };
    return this.#run(expected, async signal => {
      const { node, live } = await this.#observe(signal, false, monitor);
      check(node && live, "RecoveryRequired");
      check(JSON.stringify(this.checkpoint) === JSON.stringify(expected), "SignerConflict");
      const request = await this.#step({ ...intent, node });
      const result = await this.#owner.rpc.send("shutdown_channel", { operation, request }, signal,
        intent.force ? undefined : node.protection?.protected_until);
      check(result === "null", "UnknownData");
      await this.#step({ kind: "close_accepted" });
      return this.checkpoint!;
    });
  }
}
