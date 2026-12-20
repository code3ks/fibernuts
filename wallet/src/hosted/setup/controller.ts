import type { Checkpoint, ProtectionMonitor } from "../channel";
import { HostedSigner } from "../client";
import { WalletError, type FundingWallet } from "../funding-wallet";
import { takeJoyIdReturn } from "../joyid";
import { check, SignerError } from "../profile";
import { Settlement } from "../settlement";
import { loadSetup, type SetupConfig, type WalletId } from "./config";
import { parsePrincipal, permitted, terminal, type Action, type Progress, type SetupFault } from "./progress";

export interface WalletAccount {
  provider: WalletId;
  address: string;
  wallet?: FundingWallet;
  disconnect(): void;
}

const approvalWindow = 10 * 60_000;

function fault(error: unknown): SetupFault {
  return error instanceof WalletError || error instanceof SignerError ? error.reason : "UnknownData";
}

/** One private wallet instance. Only the signer owns durable channel state.
 * Approval tickets and protection checks do not survive navigation. */
export class ChannelSetup {
  #client?: HostedSigner;
  #account?: WalletAccount;
  #config?: SetupConfig;
  #choices: SetupConfig[] = [];
  #ticket?: string;
  #return?: ReturnType<typeof takeJoyIdReturn>;
  #returnError?: SetupFault;
  #state: Progress = { connected: false };
  #listeners = new Set<() => void>();
  #generation = 0;

  constructor() {
    try { this.#return = takeJoyIdReturn(); }
    catch (error) { this.#returnError = fault(error); }
  }

  get returning() { return !!(this.#return || this.#returnError); }
  get snapshot() { return this.#state; }
  read = () => this.#state;
  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };

  get #wallet() {
    const account = this.#account;
    if (account && this.#config?.provider === account.provider && this.#config.address === account.address &&
        account.wallet?.address === account.address) return account.wallet;
  }

  #publish(change: Partial<Progress>) {
    const client = this.#client;
    this.#state = {
      ...this.#state, ...change, connected: !!this.#wallet, phase: client?.status.phase,
      account: this.#account && { provider: this.#account.provider, address: this.#account.address,
        supportsFunding: !!this.#account.wallet },
      expiry: client?.status.expires, point: client?.channel.checkpoint, intent: client?.channel.intent,
      attempted: client?.channel.openingAttempted,
      payment: client?.channel.payment, balances: client?.channel.balances,
      renewalPending: client?.channel.renewalPending, enrollment: !!client && !client.status.invoice,
    };
    // A replacement event can arrive while discovery or review is awaiting a reply.
    if (!this.#wallet) {
      this.#ticket = undefined;
      this.#state.estimate = undefined;
      this.#state.approval = undefined;
    }
    this.#listeners.forEach(listener => listener());
  }

  leave() {
    this.#generation++;
    this.#ticket = undefined;
    this.#publish({ approval: undefined, checked: false, readyUntil: undefined });
  }

  setAccount = (account?: WalletAccount) => {
    if (this.#account === account) return;
    this.#ticket = undefined;
    this.#account?.wallet?.invalidate();
    this.#account = account;
    const matching = this.#approvedAccount();
    if (this.#config && matching && !this.#state.busy) this.#select(matching);
    else this.#publish({ approval: undefined, estimate: undefined });
  };

  #approvedAccount() {
    const account = this.#account;
    return account && this.#choices.find(c => c.provider === account.provider && c.address === account.address);
  }

  #select(config: SetupConfig) {
    this.#config = config;
    const { profile, address, preview, mintNode, provider } = config;
    this.#publish({ config: { profile, address, preview, mintNode, provider },
      choices: this.#choices.map(c => c.provider), estimate: undefined, approval: undefined,
      fault: this.#state.fault === "ProviderDisconnected" ? undefined : this.#state.fault });
  }

  #bindDevice(client: HostedSigner) {
    this.#client = client;
    const bound = JSON.stringify(client.channel.profile);
    this.#choices = this.#choices.filter(c => JSON.stringify(c.profile) === bound);
    check(this.#choices.length, "SignerConflict");
  }

  #disconnect() {
    const account = this.#account;
    this.setAccount();
    account?.disconnect();
  }

  async payment<T>(view: Progress, run: (service: Settlement) => Promise<T>) {
    const config = this.#config;
    const channel = this.#client?.channel;
    check(view === this.#state && channel && config?.mintNode && !view.busy && !view.paying, "Busy");
    this.#publish({ paying: true, fault: undefined });
    try {
      return await run(new Settlement(channel, config.mintNode, config.monitor, () => this.#publish({})));
    } finally {
      this.#publish({ paying: false });
    }
  }

  // This file is public enrollment material only. Never export the vault or a credential.
  enrollment() {
    const approval = this.#client?.approval;
    check(approval && !this.#client?.status.invoice, "SignerConflict");
    return JSON.stringify(approval);
  }

  async run(view: Progress, action: Exclude<Action, "connect">, amount = "") {
    if (this.#state !== view || !permitted(view, action, Date.now())) return;
    const generation = this.#generation;
    const ticket = this.#ticket;
    this.#ticket = undefined;
    this.#publish({ busy: action, fault: undefined, approval: undefined, checked: false, readyUntil: undefined });
    try {
      await this.#advance(action, view, ticket, amount);
    } catch (error) {
      this.#ticket = undefined;
      const reason = fault(error);
      if (reason === "ProviderDisconnected") this.#disconnect();
      this.#publish({ fault: reason, approval: undefined });
    } finally {
      this.#publish({ busy: undefined });
      if (generation !== this.#generation) this.leave();
    }
  }

  async #load() {
    if (this.#client) await this.#client.close();
    this.#client = undefined;
    this.#config = undefined;
    this.#choices = [];
    this.#state = { busy: "load", connected: false };
    this.#choices = await loadSetup();
    const existing = await HostedSigner.existing(this.#choices.map(c => c.profile));
    if (!this.#choices.length) {
      check(!this.returning, "SignerConflict");
      return this.#publish({ unconfigured: true });
    }
    if (existing) this.#bindDevice(existing);
    this.#select(this.#approvedAccount() ?? this.#choices[0]);
    if (this.#returnError) {
      this.#publish({ fault: this.#returnError });
      this.#returnError = undefined;
    }
    const channel = existing?.channel;
    const point = channel?.checkpoint;
    if (channel && point?.binding && !terminal(point)) {
      this.#publish({ review: await channel.reviewFunding(point) });
    }
    if (this.#return) {
      if (this.#choices[0].provider !== "joyid" || !channel || point?.stage !== "AwaitingWalletSignature") {
        this.#return = null;
        throw new SignerError("SignerConflict");
      }
      await this.#finishReturn();
    }
  }

  async #finishReturn() {
    const finish = this.#return;
    check(finish && this.#client, "SignerConflict");
    try {
      await finish(this.#client.channel);
      this.#publish({ checked: true });
    } catch (error) {
      if (fault(error) === "Unavailable") {
        this.#publish({ pendingReturn: true });
        throw error;
      }
      throw error;
    } finally {
      if (!this.#state.pendingReturn) this.#return = null;
    }
  }

  async #advance(action: Exclude<Action, "connect">, view: Progress, ticket?: string, amount?: string) {
    if (action === "load") return this.#load();
    const config = this.#config;
    check(config);
    if (action === "disconnect") return this.#disconnect();
    if (action === "create") {
      check(!this.#client && this.#wallet && this.#wallet.address === config.address);
      await this.#wallet.verifyProfile(config.profile);
      this.#bindDevice(await HostedSigner.create(config.profile));
      this.#select(config);
      return;
    }
    const client = this.#client;
    check(client, "SignerConflict");
    const channel = client.channel;
    const point = channel.checkpoint;
    if (action === "another") {
      check(terminal(point));
      return this.#publish({ another: true, review: undefined });
    }
    if (action === "register") {
      try { await client.register(); }
      catch (error) {
        // Normal resume reports a pending channel as requiring attention.
        // Only the bound opening flow may handle its outstanding signatures.
        if (fault(error) !== "RecoveryRequired" || !client.status.expires || !point?.binding) throw error;
      }
      return;
    }
    if (action === "retryReturn") {
      this.#publish({ pendingReturn: false });
      return this.#finishReturn();
    }
    if (action === "edit") return this.#publish({ estimate: undefined });
    if (action === "estimate") {
      const principal = parsePrincipal(amount ?? "");
      if (!principal) return this.#publish({ fault: "InvalidAmount" });
      check(this.#wallet && (!point || terminal(point)));
      this.#publish({ estimate: await this.#wallet.discover(channel, principal) });
      return;
    }
    if (action === "propose" || action === "resume") {
      const start = action === "propose"
        ? await channel.begin(point, view.estimate!.amount, Date.now() + approvalWindow) : point!;
      this.#publish({ estimate: undefined, another: false });
      if (start.stage === "Unregistered" || start.stage === "CredentialIssued") await client.resume();
      if (channel.checkpoint?.stage === "SignerRestored") await channel.prepare(channel.checkpoint);
      const current = channel.checkpoint;
      check(current?.stage === "FundingReview", "SignerConflict");
      if (channel.openingAttempted) await channel.open(current);
      else {
        check(this.#wallet);
        await this.#wallet.open(channel, current);
      }
      this.#publish({ review: await channel.reviewFunding(channel.checkpoint!) });
      return;
    }
    check(point && !terminal(point), "SignerConflict");
    switch (action) {
      case "decline": await channel.decline(point); return;
      case "renew": case "sync":
        await channel.renewOpening(point, action === "sync" ? channel.intent!.expires : Date.now() + approvalWindow);
        if (point.binding) this.#publish({ review: await channel.reviewFunding(channel.checkpoint!) });
        return;
      case "exit": case "peer": case "replay":
        check(ticket, "SignerConflict");
        await client.submitOpening(ticket);
        return this.#prepareReview(client);
      case "review": return this.#prepareReview(client);
      case "wallet": case "redirect":
        check(this.#wallet && ticket, "SignerConflict");
        await this.#wallet.sign(ticket, action === "redirect" ? "redirect" : "popup");
        this.#publish({ checked: action === "wallet" });
        return;
      case "check": case "submit": return this.#observe(client, point, action === "submit");
    }
  }

  async #prepareReview(client: HostedSigner) {
    const channel = client.channel;
    const wallet = this.#wallet;
    check(wallet);
    let point = channel.checkpoint!;
    const review = await channel.reviewFunding(point);
    this.#publish({ review });
    if (point.stage === "ProposalVerified") {
      if (!review.review_started) await channel.watch(point);
      point = await channel.reconcile(point);
      check(point.stage === "ProposalVerified" && !terminal(point) && point.binding, "RecoveryRequired");
      check(point.problem?.reason !== "ChainConflict", "ChainConflict");
      try {
        const lane = await client.reviewOpening(point.binding.channel_id);
        check(this.#wallet === wallet, "SignerConflict");
        this.#ticket = lane.ticket;
        this.#publish({ approval: lane.signed ? "replay" :
          lane.transition === "CompleteReceivedCommitment" ? "exit" : "peer" });
        return;
      } catch (error) {
        if (!review.commitments_signed || fault(error) !== "RecoveryRequired") throw error;
      }
      // Even two saved signatures are insufficient. Require the verified local
      // exit and an idle, matching remote opening before wallet approval.
      await channel.walletRequest(point);
      point = channel.checkpoint!;
    }
    check(point.stage === "AwaitingWalletSignature", "SignerConflict");
    const approval = await wallet.review(channel, point);
    check(this.#wallet === wallet, "SignerConflict");
    this.#ticket = approval.ticket;
    this.#publish({ approval: "wallet" });
  }

  async #observe(client: HostedSigner, point: Checkpoint, submit: boolean) {
    const channel = client.channel;
    let readyUntil: number | undefined;
    const monitor: ProtectionMonitor = async (p, signal) => {
      const lease = await this.#config!.monitor(p, signal);
      if (lease) readyUntil = Math.min(Date.now() + 30_000, lease.protected_until);
      return lease;
    };
    const { checkpoint: current, canSubmit } = submit
      ? { checkpoint: await channel.submitFunding(point, monitor), canSubmit: false }
      : await channel.observe(point, monitor);
    if (!terminal(current) && !this.#state.review) {
      this.#publish({ review: await channel.reviewFunding(current) });
    }
    this.#publish({ checked: canSubmit, readyUntil });
  }
}
