import { prepareSignIn } from "./sign-in";
import type { Checkpoint, ProtectionMonitor } from "../channel";
import { HostedSigner } from "../client";
import { returnPage, WalletError, type FundingWallet } from "../funding-wallet";
import { takeJoyIdReturn } from "../joyid";
import { routeLiquidity } from "../liquidity";
import { closeDeps, payoutDeps, provider, publicProfile } from "../provider";
import { check, sha256, SignerError, type HostedProfile } from "../profile";
import { Settlement } from "../settlement";
import { Vault } from "../vault";
import { walletOptions, type SetupConfig, type WalletId } from "./config";
import { needsAccess, parsePrincipal, permitted, terminal, type Action, type PaymentAction, type Progress, type SetupFault } from "./progress";

export interface WalletAccount {
  selection: symbol;
  provider?: WalletId;
  name: string;
  address: string;
  wallet?: FundingWallet;
  disconnect(): void;
}

const approvalWindow = 10 * 60_000;
// RC2's shorter external funding window is a hint to read status only.
const fundingWindow = 5 * 60_000;
const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const beforeFunding = (point: Checkpoint) =>
  point.stage === "ProposalVerified" || point.stage === "AwaitingWalletSignature";
const joyIdProfile = "fibernuts.joyid-return-profile";

function options(lock: HostedProfile["wallet"]) {
  return walletOptions({ profile: publicProfile(lock), mintNode: provider.mintNode, preview: false });
}

function fault(error: unknown): SetupFault {
  return error instanceof WalletError || error instanceof SignerError ? error.reason : "UnknownData";
}

/** One active signer. Switching releases its writer lock and all transient
 * reviews, never its durable channel state or registration. */
export class ChannelSetup {
  #client?: HostedSigner;
  #closing?: Promise<void>;
  #requested?: string;
  #choose = false;
  #switchPending = false;
  #challenge?: Awaited<ReturnType<typeof prepareSignIn>>;
  #account?: WalletAccount;
  #handledSelection?: symbol;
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
    if (this.returning) {
      try {
        this.#requested = sessionStorage.getItem(joyIdProfile) ?? undefined;
        sessionStorage.removeItem(joyIdProfile);
      } catch {
        this.#return = null;
        this.#returnError = "StorageFailure";
      }
    }
  }

  get returning() { return !!(this.#return || this.#returnError); }
  get snapshot() { return this.#state; }
  read = () => this.#state;
  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };

  get #wallet() {
    if (this.#switchPending) return;
    const account = this.#account;
    if (account && this.#config && this.#config.provider === account.provider && this.#config.address === account.address &&
        account.wallet?.address === account.address) return account.wallet;
  }

  #publish(change: Partial<Progress>) {
    const client = this.#client;
    this.#state = {
      ...this.#state, ...change, connected: !!this.#wallet, phase: client?.status.phase,
      signInOnConnect: !!this.#wallet && this.#account?.selection !== this.#handledSelection,
      account: this.#switchPending ? undefined : this.#account && { provider: this.#account.provider, name: this.#account.name, address: this.#account.address,
        supportsFunding: !!this.#account.wallet },
      expiry: client?.status.expires, point: client?.channel.checkpoint, intent: client?.channel.intent,
      attempted: client?.channel.openingAttempted,
      payment: client?.channel.payment, balances: client?.channel.balances, closing: client?.channel.closing,
      renewalPending: client?.channel.renewalPending, signInUntil: this.#challenge?.expires,
      signingUp: !!client && !client.status.invoice && client.status.phase !== "RegistrationPending" && this.#challenge !== null,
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
    if (this.#account) this.#handledSelection = this.#account.selection;
    this.#ticket = undefined;
    this.#publish({ approval: undefined, checked: false, readyUntil: undefined, exit: undefined, forceReview: false });
  }

  release() {
    this.leave();
    this.#requested = undefined;
    this.#choose = false;
    this.#switchPending = false;
    this.#release();
    this.#publish({});
  }

  // The external wallet authorizes funding. A transfer already committed
  // by the browser signer must keep using that signer across wallet events.
  #settling() {
    const payment = this.#client?.channel.payment;
    return payment?.prepared && !payment.finished && !payment.balanced &&
      this.#client?.channel.checkpoint?.stage === "ChannelReady";
  }

  setAccount = (account?: WalletAccount) => {
    if (this.#account === account) return;
    this.#generation++;
    this.#ticket = undefined;
    this.#account?.wallet?.invalidate();
    this.#account = account;
    if (!account && (this.#state.paying || this.#settling())) {
      this.#switchPending = false;
      return this.#publish({ approval: undefined, estimate: undefined, exit: undefined, forceReview: false });
    }
    if (this.#state.busy || this.#state.paying || this.#settling()) {
      // A provider can change accounts while a network reply is in flight.
      // Let the original signer finish recording the result before releasing it.
      this.#switchPending = true;
      return this.#publish({ approval: undefined, estimate: undefined, exit: undefined, forceReview: false });
    }
    this.#applyAccount();
  };

  #applyAccount() {
    const interrupted = this.#switchPending;
    this.#switchPending = false;
    this.#requested = undefined;
    this.#choose = !this.#account;
    const matching = this.#approvedAccount();
    if (!interrupted && this.#config && matching) return this.#select(matching);
    this.#release();
    this.#publish({ selecting: !!this.#account && !this.#account.wallet });
  }

  openSaved(profile?: string) {
    if (this.#state.busy || this.#state.paying || this.returning) return;
    if (profile && this.#client && "0x" + this.#client.approval.profile === profile) return;
    if (this.#account) this.#disconnect();
    this.#requested = profile;
    this.#choose = !profile;
    this.#release();
    this.#publish({});
  }

  #approvedAccount() {
    const account = this.#account;
    if (!account?.wallet || account.address !== account.wallet.address) return;
    return this.#choices.find(c => c.provider === account.provider && c.address === account.address);
  }

  #release() {
    if (this.#client) this.#closing = this.#client.close();
    this.#client = undefined;
    this.#ticket = undefined;
    this.#config = undefined;
    this.#choices = [];
    this.#challenge = undefined;
    this.#state = { connected: false };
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

  async payment<T>(view: Progress, action: PaymentAction, run: (service: Settlement) => Promise<T>) {
    const config = this.#config;
    const channel = this.#client?.channel;
    check(view === this.#state && channel && config?.mintNode && !view.busy && !view.paying && !view.exit && !view.forceReview, "Busy");
    const generation = this.#generation;
    this.#publish({ paying: action, fault: undefined });
    try {
      return await run(new Settlement(channel, config.mintNode, config.monitor, protectedUntil => {
        // The last signed balance check also verifies readiness. Its lease
        // never survives logout, leaving this view, or an account change.
        const fresh = protectedUntil && generation === this.#generation && channel === this.#client?.channel &&
          channel.checkpoint?.operation === view.point?.operation && channel.checkpoint?.stage === "ChannelReady" &&
          channel.payment?.balanced && navigator.onLine;
        this.#publish(fresh ? { readyUntil: Math.min(Date.now() + 30_000, protectedUntil) } : {});
      }, () => routeLiquidity(config.profile.funding!.monitor!)));
    } finally {
      if (this.#switchPending && !this.#settling()) this.#applyAccount();
      else this.#publish({ paying: undefined });
    }
  }

  async run(view: Progress, action: Exclude<Action, "connect">, amount = "", automatic = false) {
    if (this.#state !== view || !permitted(view, action, Date.now())) return;
    const background = automatic && action === "check" && view.point?.stage === "ChannelReady" &&
      !view.point.problem && !view.fault;
    const owner = this.#client;
    if (action === "signIn") this.#handledSelection = this.#account?.selection;
    if (action === "load" && view.signingUp && view.connected) this.#handledSelection = undefined;
    const generation = this.#generation;
    const ticket = this.#ticket;
    this.#ticket = undefined;
    this.#publish({ busy: action, background, fault: undefined, approval: undefined, checked: false,
      readyUntil: undefined, exit: undefined, forceReview: false });
    try {
      await this.#advance(action, view, ticket, amount);
    } catch (error) {
      if (background && this.#client !== owner) return;
      this.#ticket = undefined;
      const client = this.#client;
      const saved = client?.channel.checkpoint;
      // The actor can expire between the last review and the wallet click.
      // Reconcile the original opening without repeating the wallet prompt.
      if (client && saved && saved.operation === view.point?.operation && beforeFunding(saved) &&
          generation === this.#generation && !this.#switchPending && ["review", "wallet", "redirect"].includes(action) &&
          ["RecoveryRequired", "SignerConflict"].includes(fault(error))) {
        try {
          if (terminal(await this.#checkProposal(client, saved))) return;
        } catch (observed) { error = observed; }
      }
      const reason = fault(error);
      if (reason === "ProviderDisconnected" && !this.#switchPending) this.#disconnect();
      if (action === "load" && !["Busy", "Unavailable", "SlowDown"].includes(reason) && !this.#state.pendingReturn) {
        this.#return = null;
        this.#returnError = undefined;
      }
      this.#publish({ fault: reason, approval: undefined,
        unavailableService: error instanceof SignerError ? error.service : undefined });
    } finally {
      if (this.#switchPending && !this.#settling()) this.#applyAccount();
      else if (!background || this.#client === owner) {
        this.#publish({ busy: undefined, background: false });
        if (generation !== this.#generation) this.leave();
      }
    }
  }

  async #savedAccount() {
    const devices = await Vault.savedWallets();
    const requested = this.#requested;
    const selected = requested ? devices.find(d => "0x" + d.id === requested)
      : !this.#choose && !this.returning && devices.length === 1 ? devices[0] : undefined;
    if (selected) {
      try {
        this.#choices = await options(selected.wallet);
        const restored = await HostedSigner.restore(this.#choices[0].profile, selected.id);
        this.#requested = undefined;
        return restored;
      } catch (error) {
        // Retain an exact JoyID return target while another tab holds the
        // lock. A stale selection must never default to another device.
        if (fault(error) !== "Busy") {
          this.#requested = undefined;
          this.#choose = true;
        }
        throw error;
      }
    }
    this.#requested = undefined;
    const lostSelection = !!requested || this.returning;
    if (lostSelection) {
      this.#return = null;
      this.#returnError = undefined;
      this.#choose = true;
    }
    const hints = await Promise.allSettled(devices.map(async device => {
      const [choice] = await options(device.wallet);
      check(await sha256(JSON.stringify(choice.profile)) === device.context, "SignerConflict");
      return { profile: "0x" + device.id, address: choice.address };
    }));
    // A stale deployment hint cannot authorize a restore, but unrelated
    // accounts with independently matching profiles remain selectable.
    const saved = hints.flatMap(item => item.status === "fulfilled" ? [item.value] : []);
    this.#publish({ selecting: true, saved, fault: hints.length !== saved.length ? "SignerConflict" :
      lostSelection ? "SelectAccount" : undefined });
  }

  async #load() {
    this.#release();
    this.#publish({ busy: "load" });
    await this.#closing;
    if (this.#switchPending) return;
    check(window.top === window);
    returnPage();
    let client: HostedSigner | undefined;
    if (this.#account?.wallet) {
      this.#choices = await options(this.#account.wallet.lock);
      check(this.#approvedAccount(), "ScopeMismatch");
      client = await HostedSigner.existing(this.#choices.map(c => c.profile))
        ?? await HostedSigner.prepare(this.#choices[0].profile);
    } else if (!this.#account) {
      client = await this.#savedAccount();
      if (!client) return;
    } else return this.#publish({ selecting: true });
    this.#bindDevice(client);
    if (this.#switchPending) return;
    this.#select(this.#approvedAccount() ?? this.#choices[0]);
    if (!client.status.invoice && client.status.phase !== "RegistrationPending" && !this.returning) {
      this.#challenge = await prepareSignIn(client);
    }
    if (this.#returnError) {
      this.#publish({ fault: this.#returnError });
      this.#returnError = undefined;
    }
    const channel = client.channel;
    const point = channel.checkpoint;
    if (point?.binding && !terminal(point)) {
      this.#publish({ review: await channel.reviewFunding(point) });
      if (beforeFunding(point) && !this.#return && !needsAccess(this.#state, Date.now())) {
        await this.#checkProposal(client, point);
      }
    }
    if (this.#return) {
      if (this.#choices[0].provider !== "joyid" || point?.stage !== "AwaitingWalletSignature") {
        this.#return = null;
        throw new SignerError("SignerConflict");
      }
      await this.#finishReturn();
    }
  }

  async #finishReturn() {
    const finish = this.#return;
    const client = this.#client;
    check(finish && client, "SignerConflict");
    try {
      await finish(client.channel);
    } catch (error) {
      if (["Unavailable", "SlowDown"].includes(fault(error))) this.#publish({ pendingReturn: true });
      throw error;
    } finally {
      if (!this.#state.pendingReturn) this.#return = null;
    }
    // Consume the one-use return before doing any further network work.
    // A late redirect can arrive after Fiber has already cancelled.
    await this.#observe(client, client.channel.checkpoint!, false);
  }

  async #advance(action: Exclude<Action, "connect">, view: Progress, ticket?: string, amount?: string) {
    if (action === "load") return this.#load();
    const config = this.#config;
    check(config);
    if (action === "disconnect") return this.#disconnect();
    const client = this.#client;
    check(client, "SignerConflict");
    const channel = client.channel;
    const point = channel.checkpoint;
    if (action === "another") {
      check(terminal(point));
      return this.#publish({ another: true, review: undefined, stopped: false, fundingCheckAt: undefined });
    }
    if (action === "signIn" || action === "register") {
      if (action === "signIn") {
        const wallet = this.#wallet;
        const generation = this.#generation;
        check(wallet && this.#challenge, "SignerConflict");
        const current = () => this.#wallet === wallet && this.#client === client && generation === this.#generation;
        await this.#challenge.sign(wallet, current);
        this.#challenge = null;
        check(current(), "SignerConflict");
      }
      try { await client.register(); }
      catch (error) {
        if (!client.status.expires || !point?.binding) throw error;
        const reason = fault(error);
        // Normal inventory validation requires a live actor. Only the bound
        // signer can establish a rejection after actor cleanup.
        if (reason === "SignerConflict" || reason === "RecoveryRequired") {
          if (beforeFunding(point) && terminal(await this.#checkProposal(client, channel.checkpoint!))) return;
          if (point.stage === "FundingDispatchRecorded") {
            await this.#observe(client, channel.checkpoint!, false);
            if (terminal(channel.checkpoint)) return;
          }
        }
        if (reason !== "RecoveryRequired") throw error;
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
      await this.#requestProposal(client, current);
      this.#publish({ review: await channel.reviewFunding(channel.checkpoint!),
        fundingCheckAt: action === "propose" ? Date.now() + fundingWindow : undefined });
      return;
    }
    check(point && !terminal(point), "SignerConflict");
    switch (action) {
      case "reviewClose": return this.#publish({ exit: await channel.reviewClose(point, 2000, closeDeps, config.monitor) });
      case "reviewForce": return this.#publish({ forceReview: true });
      case "confirmForce": {
        check(view.forceReview, "SignerConflict");
        await channel.close(point, { force: true }, config.monitor);
        return;
      }
      case "reviewPayout": return this.#publish({ exit: await channel.reviewPayout(point, 2000, payoutDeps) });
      case "cancelExit": return;
      case "confirmClose": {
        check(view.exit && "local_fee" in view.exit, "SignerConflict");
        await channel.close(point, { force: false, review: view.exit }, config.monitor);
        return;
      }
      case "confirmPayout": {
        check(view.exit && "request_id" in view.exit, "SignerConflict");
        if (view.exit.wallet_input && !view.exit.replay) {
          const wallet = this.#wallet;
          if (!wallet) throw new WalletError("ProviderDisconnected");
          await wallet.signPayout(channel, point, view.exit);
        } else await channel.submitPayout(point, view.exit);
        return;
      }
      case "decline": await channel.decline(point); return;
      case "renew": case "sync": {
        const current = beforeFunding(point) ? await this.#checkProposal(client, point) : point;
        if (terminal(current)) return;
        await channel.renewOpening(current, action === "sync" ? channel.intent!.expires : Date.now() + approvalWindow);
        if (current.binding) this.#publish({ review: await channel.reviewFunding(channel.checkpoint!) });
        return;
      }
      case "review": return this.#prepareReview(client, view);
      case "wallet": case "redirect": {
        const wallet = this.#wallet;
        const generation = this.#generation;
        check(wallet && ticket, "SignerConflict");
        // The return URL never chooses a device. Restore the initiating tab's
        // profile, then verify the signed continuation against its own channel.
        if (action === "redirect") {
          try { sessionStorage.setItem(joyIdProfile, point.profile); }
          catch { throw new SignerError("StorageFailure"); }
          try { await wallet.sign(ticket, "redirect"); }
          catch (error) { sessionStorage.removeItem(joyIdProfile); throw error; }
          return;
        }
        await wallet.sign(ticket);
        const signed = channel.checkpoint;
        check(signed?.stage === "FundingDispatchRecorded" && signed.operation === point.operation &&
          generation === this.#generation && this.#wallet === wallet, "SignerConflict");
        this.#publish({ busy: "submit" });
        return this.#observe(client, signed, true);
      }
      case "check":
        if (beforeFunding(point)) {
          await this.#checkProposal(client, point);
          return;
        }
        return this.#observe(client, point, false);
      case "submit": return this.#observe(client, point, true);
    }
  }

  async #requestProposal(client: HostedSigner, start: Checkpoint) {
    const { channel } = client;
    const wallet = this.#wallet;
    const generation = this.#generation;
    const intent = channel.intent;
    check(intent?.operation === start.operation && !this.#switchPending, "SignerConflict");
    // Discovery can take several seconds before Fiber starts its first
    // 24-second proposal attempt. Leave room to recover two lost replies.
    const deadline = Math.min(intent.expires, Date.now() + 75_000);
    const current = () => generation === this.#generation && this.#client === client && this.#wallet === wallet &&
      navigator.onLine && channel.openingAttempted && Date.now() < deadline;
    let point = start;
    for (const delay of [600, 1800, 4000, 0]) {
      try {
        if (channel.openingAttempted) return await channel.open(point);
        check(wallet);
        return await wallet.open(channel, point);
      } catch (error) {
        // Fiber can retain the request across several 503s. Only resume the
        // original journal entry. Discovery alone cannot authorize a retry.
        // RC2 keeps a failed negotiation until its own timeout. A rapid
        // retry cannot restart that actor and only holds the review open.
        if (!delay || !["Unavailable", "SlowDown"].includes(fault(error)) || !current() ||
            (error instanceof SignerError && error.service === "proposal")) throw error;
        await wait(delay);
        const saved = channel.checkpoint;
        if (!current() || saved?.stage !== "FundingReview" || saved.operation !== start.operation) throw error;
        point = saved;
      }
    }
  }

  async #checkProposal(client: HostedSigner, point: Checkpoint) {
    const { checkpoint: current, nodeObserved, nodeError, openedAt } = await client.channel.observe(point);
    if (terminal(current)) this.#publish({ review: undefined, approval: undefined, fundingCheckAt: undefined });
    else {
      check(beforeFunding(current) && current.binding, "RecoveryRequired");
      check(current.problem?.reason !== "ChainConflict", "ChainConflict");
      if (!nodeObserved) throw nodeError ?? new SignerError("Unavailable", "lsp");
      const now = Date.now();
      this.#publish({ fundingCheckAt: openedAt && openedAt <= now && openedAt + fundingWindow > now
        ? openedAt + fundingWindow : undefined });
    }
    return current;
  }

  async #prepareReview(client: HostedSigner, view: Progress) {
    const channel = client.channel;
    const wallet = this.#wallet;
    const generation = this.#generation;
    const reviewed = view.review;
    check(wallet && reviewed && view.point?.binding, "SignerConflict");
    const current = () => {
      check(generation === this.#generation && this.#wallet === wallet && client === this.#client &&
        channel.checkpoint?.binding?.channel_id === reviewed.binding.channel_id &&
        channel.checkpoint.binding.funding_tx_hash === reviewed.binding.funding_tx_hash, "SignerConflict");
      check(reviewed.intent.expires > Date.now(), "ReapprovalRequired");
    };
    // A receipt may precede the next signer request or the final commitment
    // snapshot. Recheck only those observations, never a submission.
    const waitForCommitment = async <T>(read: () => Promise<T>) => {
      const until = Date.now() + 10_000;
      for (const delay of [350, 1000, 2000]) {
        try { return await read(); }
        catch (error) {
          if (fault(error) !== "RecoveryRequired" || !navigator.onLine || Date.now() + delay >= until) throw error;
          await wait(delay);
          current();
          if (!navigator.onLine || Date.now() >= until) throw error;
        }
      }
      return read();
    };
    let point = channel.checkpoint!;
    if (point.stage === "AwaitingWalletSignature") {
      point = await this.#checkProposal(client, point);
      if (terminal(point)) return;
      current();
    }
    // One user decision covers the two device commitments for this exact
    // proposal. Never repeat a signature submission after a lost reply.
    let retriedWatch = false;
    const lanes = new Set<string>();
    while (point.stage === "ProposalVerified") {
      current();
      const review = await channel.reviewFunding(point);
      check(JSON.stringify(review.costs) === JSON.stringify(reviewed.costs) &&
        JSON.stringify(review.intent) === JSON.stringify(reviewed.intent), "SignerConflict");
      this.#publish({ review });
      point = await this.#checkProposal(client, point);
      if (terminal(point)) return;
      current();
      if (!review.review_started) {
        try { await channel.watch(point); }
        catch (error) {
          // The gateway deduplicates the exact watch registration. Recheck
          // the proposal and its inputs before retrying it once, pre-signing.
          if (retriedWatch || lanes.size || fault(error) !== "Unavailable" || !navigator.onLine) throw error;
          retriedWatch = true;
          await wait(500);
          current();
          const saved = channel.checkpoint;
          if (!navigator.onLine || saved?.stage !== "ProposalVerified" || saved.operation !== point.operation) throw error;
          point = saved;
          continue;
        }
      }
      current();
      const lane = await waitForCommitment(() => client.reviewOpening(reviewed.binding.channel_id).catch(error => {
        if (review.commitments_signed && fault(error) === "RecoveryRequired") return null;
        throw error;
      }));
      current();
      if (lane) {
        check(lanes.size < 2 && !lanes.has(lane.transition), "RecoveryRequired");
        lanes.add(lane.transition);
        await client.submitOpening(lane.ticket);
        current();
        point = channel.checkpoint!;
      }
      // After the second receipt, walletRequest itself checks the verified
      // exit, the two empty signing queues and the live funding inputs.
      if (!lane || lane.transition === "SendCommitmentSigned") {
        await waitForCommitment(() => channel.walletRequest(channel.checkpoint!));
        point = channel.checkpoint!;
        break;
      }
    }
    current();
    check(point.stage === "AwaitingWalletSignature", "SignerConflict");
    const approval = await wallet.review(channel, point);
    current();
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
    const { checkpoint, canSubmit, needsCloseSignature, stopped } = submit
      ? { checkpoint: await channel.submitFunding(point, monitor), canSubmit: false, needsCloseSignature: false, stopped: false }
      : await channel.observe(point, monitor);
    // After a reload only the signer's persisted, exact close approval
    // can answer a waiting peer. Never send a second shutdown here.
    const current = needsCloseSignature ? await channel.continueClose(checkpoint, monitor) : checkpoint;
    if (client !== this.#client) return;
    if (!terminal(current) && !this.#state.review) {
      const review = await channel.reviewFunding(current);
      if (client !== this.#client) return;
      this.#publish({ review });
    }
    this.#publish({ checked: canSubmit, readyUntil, stopped, fundingCheckAt: undefined,
      ...(terminal(current) && current.stage === "FundingDispatchRecorded" ? { review: undefined } : {}) });
  }
}
