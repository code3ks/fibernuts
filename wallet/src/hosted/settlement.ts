import { Amount, type Proof } from "@cashu/cashu-ts";
import type { Liquidity } from "./liquidity";
import { isChangePending, operationNeedsAttention, recordPaidInvoice, type AddCashOperation, type CashOutOperation,
  type ChannelPayment, type WalletOperation } from "../domain/operations";
import type { SettlementContext } from "../domain/settlement-context";
import { checkWalletSnapshot, type WalletSnapshot } from "../lib/storage";
import { asMeltQuote, MeltInputShortfall, storeMeltQuote, sumProofs, units, type FibernutsWallet,
  type MeltExecution, type MintQuote } from "../lib/wallet";
import type { HostedChannel, PaymentQuote, PaymentView, ProtectionMonitor } from "./channel";
import { check, sha256, SignerError } from "./profile";
import { supportsSetup } from "./setup/config";

// The RC2 trampoline probe needs the full fee cap on the first hop.
// Match channel/payment/invoice.rs and round down only in whole mint units.
const CENT = 1_000_000n;
const FEE_PER_CENT = CENT * 5n / 1000n;
export const MIN_ADD_BUDGET = CENT + FEE_PER_CENT;
// Leave room for both peers to sign even if a round trip needs recovery.
export const ADD_REVIEW_MARGIN_MS = 90_000;

export function addCashPlan(budget: bigint) {
  const cents = budget / MIN_ADD_BUDGET;
  if (cents < 1n || cents > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return { amount: Number(cents), maxFee: cents * FEE_PER_CENT, maxDebit: cents * MIN_ADD_BUDGET };
}

export interface Account {
  wallet: FibernutsWallet | null;
  context: SettlementContext;
  snapshot(): WalletSnapshot;
  save(operation: WalletOperation, proofs?: Proof[]): void;
}

type Transfer = (AddCashOperation | CashOutOperation) & { hosted: ChannelPayment };
type Receipt = Omit<ChannelPayment, "prepared" | "settledFee">;

export interface PaymentReview {
  session: symbol;
  operation: Transfer;
  source: Proof[];
  keep?: Proof[];
  reserved: boolean;
  renewed?: boolean;
}

export class CashOutShortfall extends Error {
  constructor(readonly id: string, readonly available: number, readonly reserve: number, readonly required: number) {
    super("Insufficient ecash for the quoted reserve");
  }

  get suggested() { return Math.max(0, this.available - this.reserve); }
}

export function reviewDeadline(payment: PaymentView, op?: WalletOperation) {
  const expiry = op?.kind === "add" ? op.expiry : op?.kind === "cashout" ? op.quote.expiry : undefined;
  return Math.min(payment.expires, expiry == null ? Infinity : expiry * 1000);
}

function quoteOf(op: Transfer): PaymentQuote {
  const add = op.kind === "add";
  return {
    id: add ? op.quoteId : op.quote.quote, amount: op.amount, invoice: op.invoice, mint: op.mintUrl,
    unit: op.unit, expires: ((add ? op.expiry : op.quote.expiry) ?? 0) * 1000,
  };
}

function mintQuote(op: AddCashOperation): MintQuote {
  return { quote: op.quoteId, amount: Amount.from(op.amount), unit: op.unit, expiry: op.expiry, request: op.invoice };
}

// One fixed-value invoice. CDK custom quotes can omit the legacy state entirely.
function mintState(quote: MintQuote) {
  const amount = units(quote.amount);
  const paid = quote.amount_paid === undefined ? undefined : units(quote.amount_paid);
  const issued = quote.amount_issued === undefined ? undefined : units(quote.amount_issued);
  const state = quote.state ?? (paid === 0 ? "UNPAID" : issued === amount ? "ISSUED" : "PAID");
  check((quote.state !== undefined || paid !== undefined) && ["UNPAID", "PAID", "ISSUED"].includes(state) &&
    (paid === undefined || paid === (state === "UNPAID" ? 0 : amount)) &&
    (issued === undefined || issued === (state === "ISSUED" ? amount : 0)), "UnknownData");
  return state;
}

function receipt(channel: HostedChannel, payment: PaymentView): Receipt {
  const point = channel.checkpoint;
  const { origin, node, chain } = channel.profile;
  if (!payment.inbound) {
    check(/^(0|[1-9]\d*)$/.test(payment.fee) && BigInt(payment.fee) <= BigInt(payment.amount) * FEE_PER_CENT,
      "SignerConflict");
  }
  const closing = point?.stage === "Closing" || point?.stage === "Closed";
  check(point?.binding && (point.stage === "ChannelReady" || closing),
    "SignerConflict");
  return { profile: point.profile, tenant: point.tenant, origin, node, channel: point.binding.channel_id,
    chain, mintKey: payment.mintKey, routeFee: payment.fee };
}

// Bind the separately committed Cashu reservation to the encrypted signer.
// Only the digest crosses this boundary. Proof amounts rehydrate as Amount objects.
async function commitment(op: Transfer, scope: Receipt) {
  const inputs = op.kind === "cashout" ? op.reservedProofs?.map(p => [p.id, units(p.amount), p.secret, p.C]) : null;
  const fees = op.kind === "cashout" ? [op.cashuFee, op.quote.feeReserve] : [op.legacySignature, op.payloadSignature];
  return sha256(JSON.stringify([scope, op.id, op.kind, quoteOf(op), inputs, fees, op.keysetId, op.outputData]));
}

function requireAccount(account: Account, channel: HostedChannel) {
  const { wallet, context } = account;
  const current = account.snapshot();
  const { mint, unit } = channel.profile;
  checkWalletSnapshot(mint, current);
  check(supportsSetup(mint, context) && current.unit === unit &&
    (!wallet || (wallet.mintUrl === mint && wallet.unit === unit && wallet.recognizesProofKeysets(current.proofs))));
  return current;
}

function connected(account: Account) {
  check(account.wallet, "Unavailable");
  return account.wallet.withoutAutomaticRetries();
}

// The CDK status read can wait on the original melt, which itself needs this
// browser to finish signing. Late replies have no access to the wallet snapshot.
async function whileSigning<T>(request: Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([request, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), ms); })]);
  } finally { clearTimeout(timer); }
}

async function mintStatus<T>(request: Promise<T>, signing: boolean) {
  // Keep signing responsive while an issuer waits for the last commitment.
  // Once the actor closes, a slow issuer must still have time to answer.
  const result = await whileSigning(request, signing ? 1500 : 30_000);
  if (result === null && !signing) throw new SignerError("Unavailable", "mint");
  return result;
}

function validate(op: Transfer, channel: HostedChannel, payment: PaymentView) {
  const scope = receipt(channel, payment);
  const { mint, unit } = channel.profile;
  check(op?.hosted && Object.entries(scope).every(([key, value]) => op.hosted[key as keyof Receipt] === value) &&
    op.id === payment.id && op.amount === payment.amount && op.mintUrl === mint && op.unit === unit &&
    op.context && supportsSetup(mint, op.context) && (op.kind === "cashout") === payment.inbound &&
    (op.kind === "add" || (op.quote.amount === op.amount && op.quote.unit === unit && op.quote.request === op.invoice)));
  check(!payment.prepared || payment.prepared === op.hosted.prepared, "SignerConflict");
  return scope;
}

function stored(account: Account, channel: HostedChannel, payment: PaymentView): Transfer | undefined {
  const snapshot = requireAccount(account, channel);
  const matches = snapshot.operations.filter(op => op.id === payment.id);
  if (!matches.length) return;
  check(matches.length === 1 && "hosted" in matches[0] && matches[0].hosted, "SignerConflict");
  const op = matches[0] as Transfer;
  validate(op, channel, payment);
  if (op.kind === "cashout" && operationNeedsAttention(op)) {
    const reserved = op.reservedProofs;
    check(reserved?.length && (!account.wallet || account.wallet.recognizesProofKeysets(reserved)), "SignerConflict");
    const all = [...snapshot.proofs, ...reserved];
    check(new Set(all.map(p => p.secret)).size === all.length, "SignerConflict");
  }
  return op;
}

function unused(snapshot: WalletSnapshot, op: Transfer) {
  check(!snapshot.operations.some(other => other.id === op.id ||
    (other.kind === "add" || other.kind === "cashout") && (other.invoice === op.invoice ||
      (other.kind === "add" ? other.quoteId : other.quote.quote) === quoteOf(op).id)), "SignerConflict");
}

function credit(account: Account, op: Transfer, next: WalletOperation, proofs: Proof[]) {
  const current = account.snapshot();
  check(current.operations.find(item => item.id === op.id) === op, "SignerConflict");
  const combined = [...current.proofs, ...proofs];
  check(account.wallet?.recognizesProofKeysets(proofs) &&
    new Set(combined.map(p => p.secret)).size === combined.length, "SignerConflict");
  account.save(next, combined);
}

function mintCompleted(op: Transfer) {
  return op.kind === "add" ? op.state === "settled" : op.state === "paid" && op.quote.state === "PAID";
}

function canResolveUnpaid(payment: PaymentView) {
  if (payment.released) return false;
  // A penalty or older commitment can settle a different wallet amount.
  // The payout closes the channel. Only the original Fiber failure can
  // resolve an unpaid quote in that case.
  if (payment.balanced || payment.onchain === "Recovered") return payment.status === "Failed";
  return payment.onchain === "Returned" && payment.status !== "Success" && payment.status !== "Paid";
}

export function completed(op: Transfer, payment: PaymentView) {
  if (payment.onchain) return mintCompleted(op) || (op.state === "failed" && canResolveUnpaid(payment));
  return payment.balanced && (payment.status === "Failed" ? op.state === "failed" && !payment.released :
    op.kind === "add" ? payment.status === "Success" && op.state === "settled" :
      payment.status === "Paid" && payment.released && op.state === "paid");
}

function checkSelection(proofs: Proof[], reserved: Proof[], keep: Proof[]) {
  const available = new Map(proofs.map(p => [p.secret, p]));
  check(available.size === proofs.length && reserved.length > 0, "SignerConflict");
  for (const p of [...reserved, ...keep]) {
    const original = available.get(p.secret);
    check(original && original.id === p.id && original.C === p.C && units(original.amount) === units(p.amount),
      "SignerConflict");
    available.delete(p.secret);
  }
  check(available.size === 0, "SignerConflict");
}

type Start = { inbound: true; amount: number } | { inbound: false; budget: bigint };

// Signer calls serialize individually. Keep the same channel exclusive across
// mint requests and the wallet commit, including calls from another view.
const inFlight = new WeakSet<HostedChannel>();

export class Settlement {
  constructor(readonly channel: HostedChannel, readonly mintKey: string, private readonly monitor: ProtectionMonitor,
    private readonly progress?: (protectedUntil?: number) => void, private readonly liquidity?: () => Promise<Liquidity>) {}

  async #checkRoute(inbound: boolean, amount: number) {
    if (!this.liquidity) return;
    const route = await this.liquidity();
    check((inbound ? route.inbound : route.outbound) >= BigInt(amount) * CENT, "RouteCapacity");
  }

  #payment() {
    const payment = this.channel.payment;
    check(payment && payment.mintKey === this.mintKey, "SignerConflict");
    return payment;
  }

  async #exclusive<T>(run: () => Promise<T>) {
    check(!inFlight.has(this.channel), "Busy");
    inFlight.add(this.channel);
    try { return await run(); }
    finally { inFlight.delete(this.channel); }
  }

  review(account: Account, start?: Start) {
    return this.#exclusive(async () => {
      const terms = await this.#review(account, start);
      // Keep a short-lived first quote inside this review. A replacement
      // still needs explicit confirmation, even if its fee is unchanged.
      if (!terms.reserved && terms.operation.kind === "add" &&
          reviewDeadline(this.#payment(), terms.operation) <= Date.now() + ADD_REVIEW_MARGIN_MS) {
        return this.#refresh(account, terms);
      }
      return terms;
    });
  }

  discard(account: Account) {
    return this.#exclusive(() => this.#discard(account));
  }

  refresh(account: Account, review: PaymentReview) {
    return this.#exclusive(() => this.#refresh(account, review));
  }

  confirm(account: Account, review: PaymentReview) {
    return this.#exclusive(() => this.#confirm(account, review));
  }

  reconcile(account: Account) {
    return this.#exclusive(() => this.#reconcile(account));
  }

  // Losing provider access must not strand a paid quote. This path uses
  // only the existing signer-bound reservation and its original issuer.
  recoverAtMint(account: Account) {
    return this.#exclusive(async () => {
      const payment = this.#payment();
      const op = stored(account, this.channel, payment);
      const stage = this.channel.checkpoint?.stage;
      const closing = stage === "Closing" || stage === "Closed";
      check(op && operationNeedsAttention(op) && payment.prepared && !payment.finished && (closing || payment.balanced) &&
        await commitment(op, receipt(this.channel, payment)) === payment.prepared, "SignerConflict");
      if (op.kind === "add") await reconcileMint(account, op, payment, closing);
      else await reconcileMelt(account, op, payment, closing);
    });
  }

  async #review(account: Account, start?: Start): Promise<PaymentReview> {
    const { channel } = this;
    const snapshot = requireAccount(account, channel);
    const wallet = connected(account);
    const session = channel.session;
    const point = channel.checkpoint;
    const last = channel.payment && this.#payment();
    check(point?.stage === "ChannelReady" && !snapshot.operations.some(
      o => "hosted" in o && operationNeedsAttention(o) && (last?.finished || o.id !== last?.id)), "SignerConflict");
    if (last?.finished && last.balanced) {
      const previous = stored(account, channel, last);
      check(previous && completed(previous, last), "SignerConflict");
    }
    let offer;
    if (start) {
      const { inbound } = start;
      check(!channel.payment || channel.payment.finished, "Busy");
      const available = channel.balances;
      const amount = inbound ? start.amount : addCashPlan(start.budget)?.amount;
      check(available && amount && Number.isSafeInteger(amount) && amount > 0, "InsufficientRUSD");
      check(inbound ? BigInt(available.remote) >= BigInt(amount) * CENT && sumProofs(snapshot.proofs) >= amount :
        BigInt(available.local) >= start.budget, "InsufficientRUSD");
      await this.#checkRoute(inbound, amount);
      const quote = inbound ? undefined : await wallet.requestMint(amount);
      check(inbound || quote && mintState(quote) === "UNPAID" &&
        !quote.pubkey && quote.unit === wallet.unit &&
        units(quote.amount) === amount && quote.expiry && quote.expiry * 1000 > Date.now());
      offer = await channel.preparePayment(point, this.mintKey, amount, this.monitor, quote && {
        id: quote.quote, invoice: quote.request, amount, mint: wallet.mintUrl, unit: quote.unit, expires: quote.expiry! * 1000,
      });
      const prepared = this.#payment();
      check(prepared.inbound === inbound && prepared.amount === amount, "SignerConflict");
    } else {
      const payment = this.#payment();
      const previous = stored(account, channel, payment);
      if (previous) {
        check(!payment.prepared && payment.status === "Review" && operationNeedsAttention(previous), "SignerConflict");
        return { session, operation: previous, source: snapshot.proofs, reserved: true };
      }
      offer = await channel.resumeOffer(point, payment);
    }
    const payment = this.#payment();
    const { id, amount } = payment;
    const now = Date.now();
    const base = { id, amount, mintUrl: wallet.mintUrl, unit: wallet.unit, context: account.context,
      createdAt: now, updatedAt: now, hosted: { ...receipt(channel, payment), prepared: "" } };
    let operation: Transfer;
    let keep: Proof[] | undefined;
    if (payment.inbound) {
      check(offer.invoice);
      const quote = await wallet.requestMelt(offer.invoice);
      check(quote.unit === wallet.unit && quote.request === offer.invoice && quote.state === "UNPAID" &&
        units(quote.amount) === amount && quote.expiry && quote.expiry * 1000 > Date.now());
      const available = sumProofs(snapshot.proofs);
      const reserve = units(quote.fee_reserve);
      const required = amount + reserve;
      check(Number.isSafeInteger(reserve) && reserve >= 0 && Number.isSafeInteger(required) &&
        Number.isSafeInteger(available), "UnknownData");
      if (required > available) throw new CashOutShortfall(id, available, reserve, required);
      const prepared = await wallet.prepareMelt(quote, snapshot.proofs).catch(error => {
        if (error instanceof MeltInputShortfall && Number.isSafeInteger(required + error.fee) && error.fee > 0) {
          throw new CashOutShortfall(id, available, reserve + error.fee, required + error.fee);
        }
        throw error;
      });
      const { inputFee, keysetId, outputData, reservedProofs } = prepared;
      checkSelection(snapshot.proofs, reservedProofs, prepared.keep);
      const debit = required + inputFee;
      if (inputFee >= 0 && Number.isSafeInteger(debit) && debit > available) {
        throw new CashOutShortfall(id, available, reserve + inputFee, debit);
      }
      check(Number.isSafeInteger(inputFee) && inputFee >= 0 && Number.isSafeInteger(debit) &&
        Number.isSafeInteger(sumProofs(reservedProofs)) && sumProofs(reservedProofs) >= debit &&
        wallet.recognizesProofKeysets(reservedProofs), "InsufficientRUSD");
      keep = prepared.keep;
      operation = { ...base, kind: "cashout", state: "dispatching", invoice: offer.invoice, quote: storeMeltQuote(quote),
        reservedProofs, outputData, cashuFee: inputFee, keysetId };
    } else {
      check(offer.quote);
      const draft: AddCashOperation = { ...base, kind: "add", state: "awaiting_payment", invoice: offer.quote.invoice,
        expiry: offer.quote.expires / 1000, quoteId: offer.quote.id };
      operation = { ...base, ...draft, hosted: base.hosted, ...await wallet.prepareMint(mintQuote(draft)) };
    }
    unused(snapshot, operation);
    operation.hosted.prepared = await commitment(operation, receipt(channel, payment));
    return { session, operation, keep, source: snapshot.proofs, reserved: false };
  }

  async #discard(account: Account, draft?: PaymentReview) {
    const { channel } = this;
    const payment = this.#payment();
    const op = stored(account, channel, payment);
    check(!payment.prepared && !payment.finished && (!draft || (!op && payment.id === draft.operation.id)), "SignerConflict");
    if (op && op.state !== "failed") {
      check(await commitment(op, receipt(channel, payment)) === op.hosted.prepared, "SignerConflict");
      if (op.kind === "cashout") {
        const wallet = connected(account);
        check(op.state === "dispatching" && op.reservedProofs?.length &&
          (await wallet.checkMeltQuote(asMeltQuote(op.quote))).state === "UNPAID" &&
          await wallet.checkProofsState(op.reservedProofs) === "unspent", "RecoveryRequired");
      } else check(op.state === "awaiting_payment", "SignerConflict");
    }
    await channel.discardOffer(channel.checkpoint!, payment.id, () => {
      if (draft) this.#checkReview(account, draft);
      check(stored(account, channel, this.#payment()) === op, "SignerConflict");
      // Save first. A crash before the vault closes this review can only
      // repeat cancellation, never return the reserved value a second time.
      if (!op || op.state === "failed") return;
      if (op.kind === "cashout") {
        credit(account, op, { ...op, state: "failed", updatedAt: Date.now(), reservedProofs: undefined,
          outputData: undefined, keysetId: undefined }, op.reservedProofs!);
      } else account.save({ ...op, state: "failed", updatedAt: Date.now(), outputData: undefined,
        keysetId: undefined, legacySignature: undefined, payloadSignature: undefined });
    });
  }

  #checkReview(account: Account, review: PaymentReview) {
    const { channel } = this;
    const payment = this.#payment();
    const op = review.operation;
    validate(op, channel, payment);
    check(channel.checkpoint?.stage === "ChannelReady" && channel.session === review.session &&
      !payment.prepared && !payment.finished && payment.status === "Review", "SignerConflict");
    const current = requireAccount(account, channel);
    if (op.kind === "cashout") check(current.proofs === review.source, "SignerConflict");
    if (review.reserved) {
      check(stored(account, channel, payment) === op && operationNeedsAttention(op), "SignerConflict");
    } else {
      unused(current, op);
      if (op.kind === "cashout") checkSelection(current.proofs, op.reservedProofs!, review.keep!);
    }
    return payment;
  }

  async #refresh(account: Account, review: PaymentReview) {
    const op = review.operation;
    const payment = this.#checkReview(account, review);
    check(op.kind === "add" && !review.reserved && account.wallet &&
      reviewDeadline(payment, op) <= Date.now() + ADD_REVIEW_MARGIN_MS &&
      await commitment(op, receipt(this.channel, payment)) === op.hosted.prepared, "SignerConflict");
    // A saved reservation or a dispatch must always keep its original quote.
    await this.#discard(account, review);
    const next = await this.#review(account, { inbound: false, budget: BigInt(op.amount) * MIN_ADD_BUDGET });
    return { ...next, renewed: true };
  }

  async #confirm(account: Account, review: PaymentReview) {
    const { channel } = this;
    const wallet = connected(account);
    const op = review.operation;
    const payment = this.#checkReview(account, review);
    const digest = await commitment(op, receipt(channel, payment));
    check(digest === op.hosted.prepared, "SignerConflict");
    const quote = quoteOf(op);
    const deadline = reviewDeadline(payment, op);
    const tooLate = () => !payment.inbound && deadline <= Date.now() + ADD_REVIEW_MARGIN_MS;
    if (tooLate()) return this.#refresh(account, review);
    check(deadline > Date.now(), "SignerConflict");
    await this.#checkRoute(payment.inbound, payment.amount);
    if (tooLate()) return this.#refresh(account, review);
    // The durable dispatch marker is written once. Neither the recovery loop
    // nor a repeated confirmation can call send_payment or executeMelt again.
    const until = await channel.dispatchPayment(channel.checkpoint!, payment, quote, digest, this.monitor, () => {
      this.#checkReview(account, review);
      if (tooLate()) return false;
      check(deadline > Date.now(), "SignerConflict");
      if (!review.reserved) account.save(op, review.keep);
      return true;
    });
    if (until === null) return this.#refresh(account, review);
    this.progress?.();
    let direct: Promise<MeltExecution | "interrupted"> | undefined;
    if (op.kind === "cashout") {
      check(until > Date.now() && op.reservedProofs && op.outputData && op.keysetId && op.cashuFee !== undefined &&
        stored(account, channel, this.#payment()) === op, "RecoveryRequired");
      check(this.#payment().melt?.state === "submitted", "RecoveryRequired");
      direct = wallet.executeMelt(asMeltQuote(op.quote), {
        inputFee: op.cashuFee, keysetId: op.keysetId, outputData: op.outputData, reservedProofs: op.reservedProofs,
      }).catch(() => "interrupted" as const);
    }
    return this.#reconcile(account, direct);
  }

  async #reconcile(account: Account, direct?: Promise<MeltExecution | "interrupted">) {
    const { channel } = this;
    let payment = this.#payment();
    const op = stored(account, channel, payment);
    check(op && payment.prepared && !payment.finished, "SignerConflict");
    const digest = payment.prepared;
    const closing = () => channel.checkpoint?.stage === "Closing" || channel.checkpoint?.stage === "Closed";
    check(operationNeedsAttention(op) ? await commitment(op, receipt(channel, payment)) === digest :
      completed(op, payment) || (closing() && mintCompleted(op)), "SignerConflict");
    if (!closing() && op.kind === "cashout" && payment.melt?.state === "reserved" && !payment.balanced &&
        payment.status !== "Failed" && !payment.onchain) {
      const wallet = connected(account);
      check(op.reservedProofs?.length && (await wallet.checkMeltQuote(asMeltQuote(op.quote))).state === "UNPAID" &&
        await wallet.checkProofsState(op.reservedProofs) === "unspent", "RecoveryRequired");
      await channel.cancelUnpaidInvoice(channel.checkpoint!, payment);
      payment = this.#payment();
    }
    let error;
    // Bound each check. A stalled peer, offline mint or suspended browser
    // leaves the operation available for the same status-only recovery.
    try {
      const series = {};
      for (let i = 0, idle = 0; i < 16 && !payment.balanced && !closing() && idle < 2; i++) {
        const { advanced, protectedUntil } = await channel.advancePayment(channel.checkpoint!, payment, digest, this.monitor, series);
        payment = this.#payment();
        this.progress?.(protectedUntil);
        if (advanced) idle = 0;
        else if (!closing() && !payment.balanced && ++idle < 2) await new Promise(resolve => setTimeout(resolve, 400));
      }
      const needStatus = !payment.onchain || (payment.onchain === "Recovered" && operationNeedsAttention(op));
      if (closing() && !payment.balanced && needStatus && !["Success", "Paid", "Failed"].includes(payment.status)) {
        await channel.closingPayment(channel.checkpoint!, payment);
      }
    } catch (e) {
      // A mint outage must not turn a conflicting channel observation or a
      // rate limit into a normal network retry.
      if (!closing() && e instanceof SignerError &&
          !["Unavailable", "RecoveryRequired", "ProtectionUnavailable"].includes(e.reason)) throw e;
      error = e;
    }
    payment = this.#payment();
    check(stored(account, channel, payment) === op && payment.prepared === digest, "SignerConflict");
    if (!account.wallet && operationNeedsAttention(op) && (payment.balanced || closing()) && !error) {
      throw new SignerError("Unavailable", "mint");
    }
    if (account.wallet && operationNeedsAttention(op)) {
      if (op.kind === "add") await reconcileMint(account, op, payment, closing());
      else {
        const result = direct && await whileSigning(direct, 400);
        await reconcileMelt(account, op, payment, closing(), result === "interrupted" ? null : result);
        // A reload may lose the original rejection. Only cancel an invoice
        // still open after an entire handoff window, with fresh UNPAID and
        // unspent checks. A possibly submitted melt still requires a swap.
        const stalled = !direct && payment.melt?.state === "submitted" && Date.now() - payment.melt.at >= 30_000;
        if ((result === "interrupted" || stalled) && !closing() &&
            !payment.balanced && !payment.signedUpdates && !payment.released &&
            payment.status === "Open" && op.reservedProofs) {
          const current = stored(account, channel, payment);
          if (current?.kind === "cashout" && current !== op && current.quote.state === "UNPAID" &&
              await connected(account).checkProofsState(op.reservedProofs) === "unspent") {
            await channel.cancelUnpaidInvoice(channel.checkpoint!, payment);
          }
        }
      }
    }
    if (error) throw error;
    const latest = stored(account, channel, payment);
    if (latest && (payment.balanced || payment.onchain) && !operationNeedsAttention(latest)) {
      check(completed(latest, payment), "SignerConflict");
      await channel.finishPayment(channel.checkpoint!, payment.id, digest);
    }
  }
}

async function reconcileMint(account: Account, op: Transfer & AddCashOperation, payment: PaymentView, closing: boolean) {
  const wallet = connected(account);
  const request = wallet.checkMintQuote(mintQuote(op));
  const checked = await mintStatus(request, !closing && !payment.balanced);
  if (!checked) return;
  if (mintState(checked) === "UNPAID") {
    check(op.state === "awaiting_payment", "UnknownData");
    // A deadline or an unpaid quote alone cannot resolve a channel transfer.
    if (canResolveUnpaid(payment)) {
      account.save({ ...op, state: "failed", updatedAt: Date.now() });
    }
    return;
  }
  check(payment.status !== "Failed" || closing, "UnknownData");
  // A confirmed peer close can interrupt the last acknowledgement. A
  // matched paid quote still belongs to this browser's original outputs.
  if (!closing && (payment.status !== "Success" || !payment.balanced)) {
    account.save({ ...op, state: "payment_observed", updatedAt: Date.now() });
    return;
  }
  check(op.outputData?.length && op.keysetId, "SignerConflict");
  const issuing = { ...op, state: "issuing" as const, updatedAt: Date.now() };
  account.save(issuing);
  const proofs = await wallet.completeMint(checked, { keysetId: op.keysetId, outputData: op.outputData,
    legacySignature: op.legacySignature, payloadSignature: op.payloadSignature });
  check(sumProofs(proofs) === op.amount, "UnknownData");
  credit(account, issuing, { ...issuing, state: "settled", updatedAt: Date.now(),
    outputData: undefined, keysetId: undefined, legacySignature: undefined, payloadSignature: undefined }, proofs);
}

async function reconcileMelt(account: Account, op: Transfer & CashOutOperation, payment: PaymentView,
  closing: boolean, result?: MeltExecution | null) {
  const wallet = connected(account);
  const original = asMeltQuote(op.quote);
  const status = isChangePending(op) ? Promise.resolve(original) : result?.state === "PAID" ?
    Promise.resolve({ ...original, state: "PAID" as const }) : wallet.checkMeltQuote(original);
  const checked = await mintStatus(status, !closing && !payment.balanced);
  if (!checked) return;
  check(original.state !== "PAID" || checked.state === "PAID", "UnknownData");
  if (checked.state === "PAID") {
    if (!closing && (payment.status !== "Paid" || !payment.released || !payment.balanced)) {
      // The mint can finish before the final channel signatures. Only a
      // reconciled channel can advance to the change-only recovery state.
      account.save({ ...op, state: "unknown", quote: { ...op.quote, state: "PAID" }, updatedAt: Date.now() });
      return;
    }
    const change = result?.change ?? await wallet.recoverMeltChange(checked, op);
    const next = recordPaidInvoice(op, change, Date.now());
    if (change === null) return account.save(next);
    const fee = sumProofs(op.reservedProofs!) - sumProofs(change) - op.amount - op.cashuFee!;
    check(Number.isSafeInteger(fee) && fee >= 0 && fee <= op.quote.feeReserve, "UnknownData");
    credit(account, op, { ...next, hosted: { ...op.hosted, settledFee: fee } }, change);
    return;
  }
  if (canResolveUnpaid(payment) && checked.state === "UNPAID") {
    check(op.reservedProofs?.length, "SignerConflict");
    if (payment.melt?.state === "reserved" && !payment.signedUpdates && !op.recoverySwap) {
      check(await wallet.checkProofsState(op.reservedProofs) === "unspent", "RecoveryRequired");
      credit(account, op, { ...op, state: "failed", reservedProofs: undefined, outputData: undefined,
        keysetId: undefined, updatedAt: Date.now() }, op.reservedProofs);
      return;
    }
    let current = op;
    if (!current.recoverySwap) {
      check(await wallet.checkProofsState(op.reservedProofs) === "unspent", "RecoveryRequired");
      const recoverySwap = await wallet.prepareReceive(wallet.encodeProofs(op.reservedProofs));
      current = { ...op, recoverySwap, state: "unknown", updatedAt: Date.now() };
      account.save(current);
    }
    const recovery = current.recoverySwap!;
    checkSelection(op.reservedProofs, recovery.inputs, []);
    const proofs = await wallet.completePreparedReceive(recovery);
    check(sumProofs(proofs) + recovery.fees === sumProofs(op.reservedProofs), "UnknownData");
    credit(account, current, { ...current, state: "failed", reservedProofs: undefined, recoverySwap: undefined,
      outputData: undefined, keysetId: undefined, updatedAt: Date.now() }, proofs);
    return;
  }
  account.save({ ...op, state: checked.state === "PENDING" ? "pending" : "unknown",
    quote: { ...op.quote, state: checked.state }, updatedAt: Date.now() });
}
