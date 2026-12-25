import { Amount, NetworkError, type Proof } from "@cashu/cashu-ts";
import { describe, expect, it, vi } from "vitest";
import { presentOperation, type CashOutOperation } from "../domain/operations";
import { createSettlementContext, type FiberAssetIdentity } from "../domain/settlement-context";
import { PUBLIC_RUSD_MINT, SUSD_TESTNET_SCRIPT } from "../lib/mint-profiles";
import { emptyWalletSnapshot } from "../lib/storage";
import { sumProofs, type FibernutsWallet } from "../lib/wallet";
import type { HostedChannel, PaymentQuote, PaymentView } from "./channel";
import { PUDGE, RUSD, SignerError } from "./profile";
import { ADD_REVIEW_MARGIN_MS, addCashPlan, Settlement, type Account } from "./settlement";

const mint = PUBLIC_RUSD_MINT;
const proof = (amount: number, secret: string): Proof => ({
  amount: Amount.from(amount), secret, C: "synthetic", id: "synthetic",
});

function start(inbound: boolean) {
  return inbound ? { inbound, amount: 2 } as const : { inbound, budget: 2_010_000n } as const;
}

function interruptAfterReservation(...args: Parameters<HostedChannel["dispatchPayment"]>): never {
  expect(args[5]()).toBe(true);
  throw new Error("synthetic interruption");
}

function fixture(inbound = true) {
  const expires = Math.floor(Date.now() / 1000) * 1000 + (inbound ? 60_000 : 1_800_000);
  const request = "synthetic-invoice";
  const quote = { quote: "synthetic", amount: Amount.from(2), unit: "rusd", request, expiry: expires / 1000 };
  const melt = { ...quote, state: "UNPAID", fee_reserve: Amount.from(1) };
  const reserve = proof(4, "synthetic-reserve");
  const outputs = { keysetId: "synthetic", outputData: [{ data: "synthetic-blinded" }] };
  const wallet = {
    mintUrl: mint, unit: "rusd", recognizesProofKeysets: (_proofs: Proof[]) => true,
    withoutAutomaticRetries() { return this; },
    requestMint: vi.fn(async () => ({ ...quote, state: "UNPAID" })),
    prepareMint: vi.fn(async () => outputs),
    checkMintQuote: vi.fn(async () => ({ ...quote, state: "PAID" })),
    completeMint: vi.fn(async () => [proof(2, "synthetic-issued")]),
    requestMelt: vi.fn(async () => melt),
    prepareMelt: vi.fn(async () => ({ ...outputs, inputFee: 1, reservedProofs: [reserve], keep: [] })),
    executeMelt: vi.fn(async () => { throw new Error("synthetic disconnect"); }),
    checkMeltQuote: vi.fn(async () => ({ ...melt, state: "PENDING" })),
    recoverMeltChange: vi.fn(async (): Promise<Proof[] | null> => [proof(1, "synthetic-change")]),
    checkProofsState: vi.fn(async () => "unspent"),
    encodeProofs: vi.fn(() => "synthetic"),
    prepareReceive: vi.fn(async () => ({ amount: 4, inputs: [reserve], fees: 0 })),
    completePreparedReceive: vi.fn(async () => [proof(4, "synthetic-refund")]),
  };
  let snapshot = { ...emptyWalletSnapshot(), unit: "rusd", proofs: inbound ? [reserve] : [] };
  const account: Account = {
    wallet: wallet as unknown as FibernutsWallet,
    context: createSettlementContext({ mintUrl: mint, unit: "rusd",
      operatorDeclaration: { mintUrl: mint, network: "CKB Testnet / Fiber", assetTypeScript: RUSD } }),
    snapshot: () => snapshot,
    save(op, proofs = snapshot.proofs) {
      snapshot = { ...snapshot, proofs, operations: [op, ...snapshot.operations.filter(item => item.id !== op.id)] };
    },
  };
  const payment: PaymentView = { id: "transfer", mintKey: "mint-key", amount: 2, hash: "hash", fee: inbound ? "0" : "47",
    status: "Review", expires, inbound, prepared: null, signedUpdates: 0, released: false, balanced: false, finished: false };
  const channel = {
    session: Symbol(), balances: { local: "3000000", remote: "3000000" },
    checkpoint: { stage: "ChannelReady", tenant: "tenant", profile: "profile", binding: { channel_id: "channel" } },
    profile: { mint, unit: "rusd", chain: PUDGE, origin: "https://lsp.invalid", node: "node", asset: RUSD },
    payment: null as PaymentView | null,
    preparePayment: vi.fn(async () => {
      channel.payment = payment;
      return { invoice: request, quote: { id: quote.quote, invoice: request, expires } };
    }),
    dispatchPayment: vi.fn(async (_point: Parameters<HostedChannel["dispatchPayment"]>[0], _payment: PaymentView,
      _quote: PaymentQuote, digest: string, _monitor: Parameters<HostedChannel["dispatchPayment"]>[4], reserve: () => boolean) => {
      if (!reserve()) return null;
      expect(snapshot.operations).toHaveLength(1);
      expect(snapshot.proofs).toHaveLength(0);
      payment.prepared = digest;
      payment.status = "Dispatched";
      if (payment.inbound) payment.melt = { state: "submitted", at: Date.now() };
      return expires;
    }),
    discardOffer: vi.fn(async (_point: unknown, _id: string, release: () => void) => { release(); payment.finished = true; }),
    cancelUnpaidInvoice: vi.fn(async () => { payment.status = "Failed"; }),
    advancePayment: vi.fn<HostedChannel["advancePayment"]>(async () => { throw new Error("synthetic interruption"); }),
    closingPayment: vi.fn(async () => {}),
    finishPayment: vi.fn(async () => { payment.finished = true; }),
  };
  const service = () => new Settlement(channel as unknown as HostedChannel, payment.mintKey, async () => null);
  const review = () => service().review(account, start(inbound));
  const interrupt = async () => {
    const terms = await review();
    await expect(service().confirm(account, terms)).rejects.toThrow("synthetic interruption");
    return terms;
  };
  return { account, wallet, service, channel, review, payment, interrupt, melt, quote };
}

describe("channel budgets include routing fees", () => {
  it("leaves sub-cent change in the channel and never rounds up", () => {
    expect(addCashPlan(100_000_000n)).toEqual({ amount: 99, maxFee: 495_000n, maxDebit: 99_495_000n });
    expect(addCashPlan(100_499_999n)?.amount).toBe(99);
    expect(addCashPlan(100_500_000n)?.amount).toBe(100);
    expect(addCashPlan(1_005_000n)).toEqual({ amount: 1, maxFee: 5_000n, maxDebit: 1_005_000n });
    for (const invalid of [-1n, 0n, 1_004_999n, 1n << 128n]) expect(addCashPlan(invalid)).toBeNull();
  });

  it("requests only the net mint amount and uses the lower actual fee", async () => {
    const { service, channel, wallet, account } = fixture(false);
    channel.balances.local = "3000000";
    const { operation } = await service().review(account, { inbound: false, budget: 3_000_000n });
    expect(wallet.requestMint).toHaveBeenCalledWith(2);
    expect(operation).toMatchObject({ kind: "add", amount: 2, hosted: { routeFee: "47" } });
    expect(account.snapshot().operations).toHaveLength(0);
    expect(channel.dispatchPayment).not.toHaveBeenCalled();
  });

  it("rejects under-minimum or over-balance budgets before requesting an invoice", async () => {
    const { service, channel, wallet, account } = fixture(false);
    for (const budget of [1_004_999n, 3_000_001n]) {
      await expect(service().review(account, { inbound: false, budget })).rejects.toThrow("InsufficientRUSD");
    }
    expect(wallet.requestMint).not.toHaveBeenCalled();
    expect(channel.preparePayment).not.toHaveBeenCalled();
  });

  it.each(["10001", "-1", "1.1"])("refuses an out-of-range fee of %s before preparing ecash", async fee => {
    const { review, payment, channel, wallet } = fixture(false);
    payment.fee = fee;
    await expect(review()).rejects.toThrow("SignerConflict");
    expect(wallet.prepareMint).not.toHaveBeenCalled();
    expect(channel.dispatchPayment).not.toHaveBeenCalled();
  });

  it("prevents a changed fee after review from spending any of the remaining budget", async () => {
    const { review, account, service, payment, channel } = fixture(false);
    const terms = await review();
    payment.fee = "48";
    await expect(service().confirm(account, terms)).rejects.toThrow("ScopeMismatch");
    expect(account.snapshot().operations).toHaveLength(0);
    expect(channel.dispatchPayment).not.toHaveBeenCalled();
  });
});

describe("hosted settlement", () => {
  it("replaces a short first invoice once within the review and never confirms either quote", async () => {
    const { review, account, wallet, payment, channel, quote } = fixture(false);
    payment.expires = Date.now() + 45_000;
    channel.preparePayment.mockImplementation(async () => {
      channel.payment = { ...payment, id: "review-" + wallet.requestMint.mock.calls.length, finished: false };
      return { invoice: quote.request, quote: { id: quote.quote, invoice: quote.request, expires: quote.expiry * 1000 } };
    });
    channel.discardOffer.mockImplementationOnce(async (_point, _id, release) => {
      release();
      channel.payment!.finished = true;
    });
    expect(await review()).toMatchObject({ renewed: true, reserved: false, operation: { id: "review-2" } });
    expect(wallet.requestMint).toHaveBeenCalledTimes(2);
    expect(channel.discardOffer).toHaveBeenCalledOnce();
    expect(channel.dispatchPayment).not.toHaveBeenCalled();
    expect(account.snapshot().operations).toHaveLength(0);
  });

  it.each(["review", "confirmation", "evidence"])("refreshes a stale add during %s without spending", async stage => {
    const { account, review, service, channel, payment, wallet } = fixture(false);
    const terms = await review();
    const original = account.snapshot();
    const now = Date.now();
    const newExpiry = now + 1_800_000;
    const fresh = { id: "new-quote", invoice: "new-invoice", expires: newExpiry };
    channel.preparePayment.mockImplementationOnce(async () => {
      channel.payment = { ...payment, id: "new-payment", hash: "new-hash", finished: false,
        expires: newExpiry, fee: "48" };
      return { invoice: fresh.invoice, quote: fresh };
    });
    wallet.requestMint.mockResolvedValueOnce({ quote: fresh.id, request: fresh.invoice, amount: Amount.from(2),
      unit: "rusd", state: "UNPAID", expiry: newExpiry / 1000 });
    if (stage === "evidence") {
      channel.dispatchPayment.mockImplementationOnce(async (...args) => {
        vi.spyOn(Date, "now").mockReturnValue(payment.expires - ADD_REVIEW_MARGIN_MS);
        expect(args[5]()).toBe(false);
        return null;
      });
    } else payment.expires = now + (stage === "review" ? ADD_REVIEW_MARGIN_MS : -1);
    try {
      const next = await (stage === "review" ? service().refresh(account, terms) : service().confirm(account, terms));
      expect(next).toMatchObject({ renewed: true, reserved: false, operation: { id: "new-payment",
        amount: 2, quoteId: "new-quote", hosted: { routeFee: "48" } } });
      expect(account.snapshot()).toBe(original);
      expect(wallet.requestMint.mock.calls).toEqual([[2], [2]]);
      expect(channel.discardOffer).toHaveBeenCalledOnce();
      expect(channel.dispatchPayment).toHaveBeenCalledTimes(stage === "evidence" ? 1 : 0);
      await expect(service().confirm(account, terms)).rejects.toThrow();
      expect(channel.advancePayment).not.toHaveBeenCalled();
    } finally { vi.restoreAllMocks(); }
  });

  it("never replaces a current, modified, reserved or submitted review", async () => {
    const { account, channel, review, service, payment, wallet } = fixture(false);
    const terms = await review();
    await expect(service().refresh(account, terms)).rejects.toThrow();
    const original = payment.expires;
    payment.expires = Date.now();
    await expect(service().refresh(account, { ...terms, session: Symbol() })).rejects.toThrow();
    await expect(service().refresh(account, { ...terms, operation: { ...terms.operation, invoice: "other" } }))
      .rejects.toThrow();
    payment.expires = original;
    channel.dispatchPayment.mockImplementationOnce(interruptAfterReservation);
    await expect(service().confirm(account, terms)).rejects.toThrow("synthetic interruption");
    payment.expires = Date.now();
    await expect(service().refresh(account, terms)).rejects.toThrow();
    const saved = await service().review(account);
    await expect(service().refresh(account, saved)).rejects.toThrow();
    payment.prepared = saved.operation.hosted.prepared;
    await expect(service().refresh(account, terms)).rejects.toThrow();
    expect(channel.discardOffer).not.toHaveBeenCalled();
    expect(wallet.requestMint).toHaveBeenCalledOnce();
  });

  it("unblocks an unpaid add only after Fiber confirms cancellation and both original balances", async () => {
    const { account, interrupt, service, payment, wallet, channel } = fixture(false);
    wallet.checkMintQuote.mockResolvedValue({ ...await wallet.checkMintQuote(), state: "UNPAID" });
    await interrupt();
    payment.expires = Date.now() - 1;
    await expect(service().reconcile(account)).rejects.toThrow("synthetic interruption");
    payment.status = "Failed";
    await expect(service().reconcile(account)).rejects.toThrow("synthetic interruption");
    expect(account.snapshot().operations[0].state).toBe("awaiting_payment");
    payment.balanced = true;
    wallet.checkMintQuote.mockRejectedValueOnce(new TypeError("offline"));
    await expect(service().reconcile(account)).rejects.toThrow("offline");
    expect(payment.finished).toBe(false);
    await service().reconcile(account);
    expect(account.snapshot().operations[0].state).toBe("failed");
    expect(account.snapshot().proofs).toHaveLength(0);
    expect(channel.dispatchPayment).toHaveBeenCalledOnce();
    expect(channel.finishPayment).toHaveBeenCalledOnce();
    expect(wallet.completeMint).not.toHaveBeenCalled();
  });

  it.each([true, false])("rechecks the mint route before quote and confirmation (inbound=%s)", async inbound => {
    const { channel, wallet, payment, account } = fixture(inbound);
    const route = { inbound: 10_000_000n, outbound: 10_000_000n };
    const side = inbound ? "inbound" : "outbound";
    const service = new Settlement(channel as unknown as HostedChannel, payment.mintKey, async () => null,
      undefined, async () => route);
    const review = () => service.review(account, start(inbound));
    route[side] = 1_999_999n;
    await expect(review()).rejects.toThrow("RouteCapacity");
    expect(wallet.requestMint).not.toHaveBeenCalled();
    expect(wallet.requestMelt).not.toHaveBeenCalled();
    expect(channel.preparePayment).not.toHaveBeenCalled();
    route[side] = 2_000_000n;
    const terms = await review();
    const before = account.snapshot();
    route[side] = 0n;
    await expect(service.confirm(account, terms)).rejects.toThrow("RouteCapacity");
    expect(channel.dispatchPayment).not.toHaveBeenCalled();
    expect(wallet.executeMelt).not.toHaveBeenCalled();
    expect(account.snapshot()).toBe(before);
  });

  it.each([true, false])("checks readiness and directional capacity before any new quote (inbound=%s)", async inbound => {
    const { review, channel, account, wallet } = fixture(inbound);
    const before = account.snapshot();
    channel.checkpoint.stage = "ChannelPending";
    await expect(review()).rejects.toThrow("SignerConflict");
    channel.checkpoint.stage = "ChannelReady";
    channel.balances[inbound ? "remote" : "local"] = "1999999";
    await expect(review()).rejects.toThrow("InsufficientRUSD");
    expect(channel.preparePayment).not.toHaveBeenCalled();
    expect(wallet.requestMint).not.toHaveBeenCalled();
    expect(wallet.requestMelt).not.toHaveBeenCalled();
    expect(account.snapshot()).toBe(before);
  });

  it.each([[3, 1], [4, 0]])("explains an unaffordable cash-out reserve of %i before selecting proofs", async (fee, suggested) => {
    const { account, review, service, wallet, channel, melt } = fixture();
    const before = account.snapshot();
    wallet.requestMelt.mockResolvedValue({ ...melt, fee_reserve: Amount.from(fee) });
    await expect(review()).rejects.toMatchObject({ id: "transfer", required: 2 + fee, reserve: fee, available: 4, suggested });
    expect(wallet.prepareMelt).not.toHaveBeenCalled();
    expect(channel.dispatchPayment).not.toHaveBeenCalled();
    expect(wallet.executeMelt).not.toHaveBeenCalled();
    await service().discard(account);
    expect(account.snapshot()).toBe(before);
  });

  it("keeps a pending RUSD cash-out bound to its issuer, channel, quote and reserved proofs", async () => {
    const { account, interrupt, channel, wallet, service, melt } = fixture();
    await interrupt();
    const operation = account.snapshot().operations[0];
    if (operation.kind !== "cashout" || !operation.hosted) throw new Error("Unexpected fixture");
    const check = () => service().reconcile(account);
    const other = "https://susd.fibernuts.xyz";
    const context = (network: string, assetTypeScript: FiberAssetIdentity = RUSD) => createSettlementContext({
      mintUrl: mint, unit: "rusd", operatorDeclaration: { mintUrl: mint, network, assetTypeScript },
    });
    const cases: [Partial<CashOutOperation>, string][] = [
      [{ mintUrl: other }, "ScopeMismatch"],
      [{ unit: "susd" }, "ScopeMismatch"],
      [{ context: context("CKB Mainnet / Fiber") }, "ScopeMismatch"],
      [{ context: context("CKB Testnet / Fiber", SUSD_TESTNET_SCRIPT) }, "ScopeMismatch"],
      [{ hosted: { ...operation.hosted, channel: "other-channel" } }, "ScopeMismatch"],
      [{ quote: { ...operation.quote, unit: "susd" } }, "ScopeMismatch"],
      [{ quote: { ...operation.quote, quote: "other-quote" } }, "SignerConflict"],
      [{ id: "other-operation" }, "SignerConflict"],
      [{ reservedProofs: [proof(4, "other-proof")] }, "SignerConflict"],
    ];
    for (const [replacement, reason] of cases) {
      const changed = { ...operation, ...replacement };
      account.snapshot().operations[0] = changed;
      await expect(check()).rejects.toThrow(reason);
      expect(account.snapshot().operations[0]).toBe(changed);
      expect(account.snapshot().proofs).toHaveLength(0);
    }
    account.snapshot().operations[0] = operation;
    wallet.mintUrl = other;
    await expect(check()).rejects.toThrow("ScopeMismatch");
    expect(wallet.checkMeltQuote).toHaveBeenCalledOnce();
    expect(channel.advancePayment).toHaveBeenCalledOnce();
    wallet.mintUrl = mint;
    Object.assign(channel.payment!, { status: "Paid", released: true, balanced: true });
    wallet.checkMeltQuote.mockResolvedValue({ ...melt, state: "PAID" });
    await check();
    expect(wallet.executeMelt).toHaveBeenCalledOnce();
    expect(wallet.recoverMeltChange).toHaveBeenCalledOnce();
    expect(sumProofs(account.snapshot().proofs)).toBe(1);
  });

  it("rejects the SUSD wallet and a changed operator script before requesting a quote", async () => {
    const { account, wallet, review, channel } = fixture(false);
    wallet.mintUrl = "https://susd.fibernuts.xyz";
    await expect(review()).rejects.toThrow("ScopeMismatch");
    wallet.mintUrl = mint;
    account.context.assetTypeScript!.value = { ...RUSD, args: "0x01" };
    await expect(review()).rejects.toThrow("ScopeMismatch");
    expect(wallet.requestMint).not.toHaveBeenCalled();
    expect(channel.preparePayment).not.toHaveBeenCalled();
  });

  it("blocks a changed mint node before requesting another invoice on a used channel", async () => {
    const { account, wallet, review, channel, payment } = fixture(false);
    channel.payment = { ...payment, mintKey: "different-key", finished: true };
    await expect(review()).rejects.toThrow("SignerConflict");
    expect(wallet.requestMint).not.toHaveBeenCalled();
    expect(channel.preparePayment).not.toHaveBeenCalled();
    expect(account.snapshot().operations).toHaveLength(0);
  });

  it("rejects paid or inconsistent CDK totals before approving a new add", async () => {
    const { wallet, review, channel, account } = fixture(false);
    const quote = await wallet.requestMint();
    for (const [paid, issued] of [[1, 0], [0, 2], [2, 1], [2, 2]]) {
      const reply = { ...quote, amount_paid: Amount.from(paid), amount_issued: Amount.from(issued) };
      wallet.requestMint.mockResolvedValueOnce(reply);
      await expect(review()).rejects.toThrow("UnknownData");
    }
    expect(channel.preparePayment).not.toHaveBeenCalled();
    expect(account.snapshot().operations).toHaveLength(0);
  });

  it("fences a stale approval, a replaced fee and an expired quote before reservation", async () => {
    const { review, service, account, channel, payment } = fixture();
    const terms = await review();
    const confirm = () => service().confirm(account, terms);
    const session = channel.session;
    channel.session = Symbol();
    await expect(confirm()).rejects.toThrow();
    channel.session = session;
    payment.fee = "1";
    await expect(confirm()).rejects.toThrow();
    payment.fee = "0";
    payment.expires = Date.now();
    await expect(confirm()).rejects.toThrow();
    expect(channel.dispatchPayment).not.toHaveBeenCalled();
    expect(sumProofs(account.snapshot().proofs)).toBe(4);
  });

  it("can cancel an expired interrupted reservation once, only after unspent and unpaid checks", async () => {
    const { account, channel, interrupt, service, payment, wallet, melt } = fixture();
    channel.dispatchPayment.mockImplementationOnce(interruptAfterReservation);
    await interrupt();
    expect((await service().review(account)).reserved).toBe(true);
    payment.expires = Date.now();
    await expect(service().discard(account)).rejects.toThrow("RecoveryRequired");
    wallet.checkMeltQuote.mockResolvedValue(melt);
    wallet.checkProofsState.mockResolvedValueOnce("pending");
    await expect(service().discard(account)).rejects.toThrow("RecoveryRequired");
    expect(account.snapshot().proofs).toHaveLength(0);
    channel.discardOffer.mockImplementationOnce(async (_point, _id, release) => {
      release();
      throw new Error("lost vault write");
    });
    await expect(service().discard(account)).rejects.toThrow("lost vault write");
    await expect(service().review(account)).rejects.toThrow("SignerConflict");
    await service().discard(account);
    expect(sumProofs(account.snapshot().proofs)).toBe(4);
    expect(wallet.executeMelt).not.toHaveBeenCalled();
    expect(payment.finished).toBe(true);
  });

  it("rechecks reserved proof keysets and excludes spendable copies before resuming a cash-out", async () => {
    const { account, channel, interrupt, service, wallet } = fixture();
    channel.dispatchPayment.mockImplementationOnce(interruptAfterReservation);
    const { operation } = await interrupt();
    const terms = await service().review(account);
    wallet.recognizesProofKeysets = proofs => proofs.length === 0;
    await expect(service().confirm(account, terms)).rejects.toThrow("SignerConflict");
    wallet.recognizesProofKeysets = () => true;
    if (operation.kind !== "cashout") throw new Error("Unexpected fixture");
    account.snapshot().proofs.push(...operation.reservedProofs!);
    await expect(service().review(account)).rejects.toThrow("SignerConflict");
    await expect(service().discard(account)).rejects.toThrow("SignerConflict");
    expect(channel.dispatchPayment).toHaveBeenCalledOnce();
    expect(wallet.executeMelt).not.toHaveBeenCalled();
    expect(wallet.checkMeltQuote).not.toHaveBeenCalled();
  });

  it("can resume signing while CDK is still waiting for the same melt to finish", async () => {
    const { wallet, interrupt, account, channel, payment, service, melt } = fixture();
    let respond!: (value: typeof melt) => void;
    const delayed = new Promise<typeof melt>(resolve => { respond = resolve; });
    wallet.checkMeltQuote.mockReturnValueOnce(delayed);
    vi.useFakeTimers();
    try {
      const run = interrupt();
      await vi.waitFor(() => expect(wallet.checkMeltQuote).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(1501);
      await run;
      expect(account.snapshot().proofs).toHaveLength(0);
      expect(payment.finished).toBe(false);
      Object.assign(payment, { status: "Paid", released: true, balanced: true });
      wallet.checkMeltQuote.mockResolvedValue({ ...melt, state: "PAID" });
      await service().reconcile(account);
      respond(melt);
      await delayed;
      expect(account.snapshot().operations[0].state).toBe("paid");
      expect(channel.dispatchPayment).toHaveBeenCalledOnce();
      expect(wallet.executeMelt).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it.each([true, false])("keeps chain conflicts visible even when the mint is offline (inbound %s)", async inbound => {
    const { account, channel, interrupt, service, wallet } = fixture(inbound);
    await interrupt();
    const original = account.snapshot();
    const lookup = inbound ? wallet.checkMeltQuote : wallet.checkMintQuote;
    lookup.mockClear().mockRejectedValue(new NetworkError("synthetic mint outage"));
    channel.advancePayment.mockRejectedValueOnce(new SignerError("ChainConflict"));
    await expect(service().reconcile(account)).rejects.toMatchObject({ reason: "ChainConflict" });
    expect(lookup).not.toHaveBeenCalled();
    expect(account.snapshot()).toBe(original);
    expect(channel.dispatchPayment).toHaveBeenCalledOnce();
    expect(channel.finishPayment).not.toHaveBeenCalled();
  });

  it("checks a held invoice even while the mint is offline, then restores change once without paying again", async () => {
    const { account, channel, interrupt, service, payment, wallet, melt } = fixture();
    const terms = await interrupt();
    await expect(service().confirm(account, terms)).rejects.toThrow();
    await expect(service().discard(account)).rejects.toThrow();
    account.wallet = null;
    await expect(service().reconcile(account)).rejects.toThrow("synthetic interruption");
    expect(channel.advancePayment).toHaveBeenCalledTimes(2);
    account.wallet = wallet as unknown as FibernutsWallet;
    wallet.checkMeltQuote.mockResolvedValue({ ...melt, state: "PAID" });
    payment.status = "Received";
    await expect(service().reconcile(account)).rejects.toThrow("synthetic interruption");
    expect(wallet.recoverMeltChange).not.toHaveBeenCalled();
    expect(presentOperation(account.snapshot().operations[0])).toMatchObject({
      title: "Cash out to channel", stateShort: "Check channel",
    });
    wallet.checkMeltQuote.mockResolvedValueOnce(melt);
    await expect(service().reconcile(account)).rejects.toThrow("UnknownData");
    expect(wallet.checkProofsState).not.toHaveBeenCalled();
    Object.assign(payment, { status: "Paid", released: true, balanced: true });
    wallet.recoverMeltChange.mockResolvedValueOnce(null);
    await service().reconcile(account);
    expect(presentOperation(account.snapshot().operations[0]).stateShort).toBe("Change pending");
    expect(account.snapshot().proofs).toHaveLength(0);
    channel.finishPayment.mockRejectedValueOnce(new Error("interrupted finalization"));
    await expect(service().reconcile(account)).rejects.toThrow("interrupted finalization");
    await service().reconcile(account);
    expect(sumProofs(account.snapshot().proofs)).toBe(1);
    expect(account.snapshot().operations[0]).toMatchObject({ state: "paid", hosted: { settledFee: 0 } });
    expect(wallet.executeMelt).toHaveBeenCalledTimes(1);
    expect(wallet.recoverMeltChange).toHaveBeenCalledTimes(2);
  });

  it("blocks regressing a paid mint quote or replacing an interrupted wallet snapshot after settlement", async () => {
    const { interrupt, account, wallet, payment, service, review } = fixture(false);
    await interrupt();
    const quote = await wallet.checkMintQuote();
    wallet.checkMintQuote.mockResolvedValueOnce({ ...quote, state: "UNPAID" });
    Object.assign(payment, { status: "Success", balanced: true });
    await expect(service().reconcile(account)).rejects.toThrow("UnknownData");
    expect(wallet.completeMint).not.toHaveBeenCalled();
    const pending = account.snapshot().operations[0];
    await service().reconcile(account);
    expect(payment.finished).toBe(true);
    account.snapshot().operations = [pending];
    await expect(review()).rejects.toThrow("SignerConflict");
    account.snapshot().operations = [];
    await expect(review()).rejects.toThrow("SignerConflict");
    expect(wallet.requestMint).toHaveBeenCalledOnce();
  });

  it("waits for the channel after the mint observes payment, then resumes after a missing issuance reply", async () => {
    const { interrupt, service, account, wallet, channel, payment } = fixture(false);
    await interrupt();
    expect(account.snapshot().operations[0].state).toBe("payment_observed");
    expect(wallet.completeMint).not.toHaveBeenCalled();
    Object.assign(payment, { status: "Success", balanced: true });
    wallet.completeMint.mockRejectedValueOnce(new Error("unavailable"));
    await expect(service().reconcile(account)).rejects.toThrow("unavailable");
    expect(sumProofs(account.snapshot().proofs)).toBe(0);
    await service().reconcile(account);
    await expect(service().reconcile(account)).rejects.toThrow();
    expect(sumProofs(account.snapshot().proofs)).toBe(2);
    expect(channel.dispatchPayment).toHaveBeenCalledTimes(1);
    expect(wallet.completeMint.mock.calls[0]).toEqual(wallet.completeMint.mock.calls[1]);
  });

  it("blocks an overlapping check while the mint is still issuing, even from a fresh service", async () => {
    const { interrupt, account, wallet, payment, service } = fixture(false);
    await interrupt();
    Object.assign(payment, { status: "Success", balanced: true });
    let reply!: (value: Proof[]) => void;
    wallet.completeMint.mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
    const pending = service().reconcile(account);
    await vi.waitFor(() => expect(wallet.completeMint).toHaveBeenCalledOnce());
    try {
      await expect(service().reconcile(account)).rejects.toThrow("Busy");
    } finally {
      reply([proof(2, "synthetic-issued")]);
      await pending;
    }
    expect(wallet.completeMint).toHaveBeenCalledOnce();
    expect(sumProofs(account.snapshot().proofs)).toBe(2);
    expect(account.snapshot().operations[0].state).toBe("settled");
  });

  it("returns undispatched proofs unchanged only after invoice cancellation, mint and signed channel agreement", async () => {
    const { account, channel, payment, wallet, service, melt, review } = fixture();
    const original = account.snapshot().proofs;
    channel.dispatchPayment.mockImplementationOnce(async (_, __, ___, digest, ____, reserve) => {
      reserve();
      payment.prepared = digest;
      payment.status = "Dispatched";
      payment.melt = { state: "reserved" };
      throw new Error("interrupted before mint");
    });
    await expect(service().confirm(account, await review())).rejects.toThrow("interrupted before mint");
    await expect(service().reconcile(account)).rejects.toThrow("RecoveryRequired");
    expect(channel.cancelUnpaidInvoice).not.toHaveBeenCalled();
    wallet.checkMeltQuote.mockResolvedValue(melt);
    await expect(service().reconcile(account)).rejects.toThrow("synthetic interruption");
    expect(channel.cancelUnpaidInvoice).toHaveBeenCalledOnce();
    expect(account.snapshot().proofs).toHaveLength(0);
    payment.balanced = true;
    await service().reconcile(account);
    expect(account.snapshot().proofs).toEqual(original);
    expect(wallet.prepareReceive).not.toHaveBeenCalled();
    expect(wallet.executeMelt).not.toHaveBeenCalled();
    expect(channel.finishPayment).toHaveBeenCalledOnce();
  });

  it("checks an interrupted mint handoff on reload and cancels only an idle unpaid invoice", async () => {
    const { account, interrupt, service, payment, channel, wallet, melt } = fixture();
    await interrupt();
    payment.status = "Open";
    channel.advancePayment.mockResolvedValue({ advanced: false, protectedUntil: undefined });
    wallet.checkMeltQuote.mockResolvedValue(melt);
    await service().reconcile(account);
    expect(channel.cancelUnpaidInvoice).not.toHaveBeenCalled();
    payment.melt = { state: "submitted", at: Date.now() - 30_001 };
    wallet.checkProofsState.mockResolvedValueOnce("pending");
    await service().reconcile(account);
    expect(channel.cancelUnpaidInvoice).not.toHaveBeenCalled();
    payment.signedUpdates = 1;
    await service().reconcile(account);
    expect(channel.cancelUnpaidInvoice).not.toHaveBeenCalled();
    payment.signedUpdates = 0;
    await service().reconcile(account);
    expect(channel.cancelUnpaidInvoice).toHaveBeenCalledOnce();
    expect(account.snapshot().proofs).toHaveLength(0);
    payment.balanced = true;
    await service().reconcile(account);
    expect(wallet.prepareReceive).toHaveBeenCalledOnce();
    expect(wallet.executeMelt).toHaveBeenCalledOnce();
    expect(channel.finishPayment).toHaveBeenCalledOnce();
    expect(sumProofs(account.snapshot().proofs)).toBe(4);
  });

  it("reports the input fee in the total shortfall before reserving anything", async () => {
    const { account, review, wallet } = fixture();
    const selected = (await wallet.prepareMelt());
    wallet.prepareMelt.mockResolvedValue({ ...selected, inputFee: 2 });
    await expect(review()).rejects.toMatchObject({ reserve: 3, required: 5, available: 4, suggested: 1 });
    expect(account.snapshot().proofs).toHaveLength(1);
    expect(wallet.executeMelt).not.toHaveBeenCalled();
  });

  it("keeps inputs reserved on cancellation until both balances, the quote and proof states agree", async () => {
    const { account, interrupt, service, payment, wallet, melt } = fixture();
    await interrupt();
    payment.status = "Failed";
    wallet.checkMeltQuote.mockResolvedValue(melt);
    await expect(service().reconcile(account)).rejects.toThrow("synthetic interruption");
    expect(wallet.checkProofsState).not.toHaveBeenCalled();
    payment.balanced = true;
    wallet.checkProofsState.mockResolvedValueOnce("mixed");
    await expect(service().reconcile(account)).rejects.toThrow("RecoveryRequired");
    expect(account.snapshot().proofs).toHaveLength(0);
    wallet.completePreparedReceive.mockRejectedValueOnce(new Error("lost swap reply"));
    await expect(service().reconcile(account)).rejects.toThrow("lost swap reply");
    await service().reconcile(account);
    expect(wallet.prepareReceive).toHaveBeenCalledTimes(1);
    expect(sumProofs(account.snapshot().proofs)).toBe(4);
    expect(account.snapshot().operations[0].state).toBe("failed");
  });

  it("rejects changed scope and prepared outputs before sending any recovery requests", async () => {
    const { interrupt, service, account, channel, wallet } = fixture(false);
    const { operation } = await interrupt();
    channel.checkpoint.tenant = "other";
    await expect(service().reconcile(account)).rejects.toThrow();
    channel.checkpoint.tenant = operation.hosted.tenant;
    operation.outputData!.pop();
    await expect(service().reconcile(account)).rejects.toThrow();
    expect(channel.advancePayment).toHaveBeenCalledTimes(1);
    expect(wallet.checkMintQuote).toHaveBeenCalledTimes(1);
  });

  it.each(["Closing", "Closed"])("can cancel a saved reservation in %s without permitting dispatch", async stage => {
    const { account, channel, service, interrupt, wallet, melt } = fixture();
    channel.dispatchPayment.mockImplementationOnce(interruptAfterReservation);
    await interrupt();
    const review = await service().review(account);
    channel.checkpoint.stage = stage;
    await expect(service().confirm(account, review)).rejects.toThrow();
    await expect(service().review(account)).rejects.toThrow();
    await expect(service().discard(account)).rejects.toThrow("RecoveryRequired");
    wallet.checkMeltQuote.mockResolvedValue(melt);
    await service().discard(account);
    expect(sumProofs(account.snapshot().proofs)).toBe(4);
    expect(channel.dispatchPayment).toHaveBeenCalledOnce();
    expect(wallet.executeMelt).not.toHaveBeenCalled();
  });

  it.each([true,false])("recovers a paid mint result during a peer close before the last poll (inbound %s)", async inbound => {
    const { account, service, interrupt, payment, wallet, channel, melt } = fixture(inbound);
    await interrupt();
    channel.checkpoint.stage = "Closing";
    payment.status = inbound ? "Received" : "Inflight";
    payment.released = inbound;
    wallet.checkMeltQuote.mockResolvedValue({ ...melt, state: "PAID" });
    await service().reconcile(account);
    expect(account.snapshot().operations[0].state).toBe(inbound ? "paid" : "settled");
    expect(sumProofs(account.snapshot().proofs)).toBe(inbound ? 1 : 2);
    expect(channel.finishPayment).not.toHaveBeenCalled();
    expect(channel.closingPayment).toHaveBeenCalledOnce();
    channel.checkpoint.stage = "Closed";
    payment.onchain = "Transferred";
    await service().reconcile(account);
    expect(channel.finishPayment).toHaveBeenCalledOnce();
    expect(channel.dispatchPayment).toHaveBeenCalledOnce();
    expect(channel.advancePayment).toHaveBeenCalledOnce();
    expect(inbound ? wallet.recoverMeltChange : wallet.completeMint).toHaveBeenCalledOnce();
    expect(wallet.executeMelt).toHaveBeenCalledTimes(inbound ? 1 : 0);
  });

  it.each([true, false])("recovers paid mint outputs with an unavailable channel session (cash out %s)", async inbound => {
    const { account, channel, service, payment, interrupt, wallet, melt } = fixture(inbound);
    await interrupt();
    wallet.checkMeltQuote.mockResolvedValue({ ...melt, state: "PAID" });
    await expect(service().recoverAtMint(account)).rejects.toThrow("SignerConflict");
    channel.checkpoint.stage = "Closing";
    const digest = payment.prepared;
    payment.prepared = "changed";
    await expect(service().recoverAtMint(account)).rejects.toThrow("SignerConflict");
    payment.prepared = digest;
    await service().recoverAtMint(account);
    await expect(service().recoverAtMint(account)).rejects.toThrow("SignerConflict");
    expect(account.snapshot().operations[0].state).toBe(inbound ? "paid" : "settled");
    expect(sumProofs(account.snapshot().proofs)).toBe(inbound ? 1 : 2);
    expect(channel.closingPayment).not.toHaveBeenCalled();
    expect(channel.finishPayment).not.toHaveBeenCalled();
    expect(channel.dispatchPayment).toHaveBeenCalledOnce();
    expect(channel.advancePayment).toHaveBeenCalledOnce();
    expect(inbound ? wallet.recoverMeltChange : wallet.completeMint).toHaveBeenCalledOnce();
    expect(wallet.executeMelt).toHaveBeenCalledTimes(inbound ? 1 : 0);
  });

  it("lets a slow mint return change after a peer close without hiding a failed channel lookup", async () => {
    const { account, channel, interrupt, service, wallet, melt } = fixture();
    await interrupt();
    channel.checkpoint.stage = "Closing";
    channel.closingPayment.mockRejectedValue(new SignerError("AuthExpired"));
    vi.useFakeTimers();
    try {
      wallet.checkMeltQuote.mockClear().mockImplementationOnce(() => new Promise(resolve =>
        setTimeout(() => resolve({ ...melt, state: "PAID" }), 3500)));
      const run = expect(service().reconcile(account)).rejects.toThrow("AuthExpired");
      await vi.waitFor(() => expect(wallet.checkMeltQuote).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(3501);
      await run;
      expect(wallet.recoverMeltChange).toHaveBeenCalledOnce();
      expect(account.snapshot().operations[0].state).toBe("paid");
      expect(channel.finishPayment).not.toHaveBeenCalled();
      expect(wallet.executeMelt).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it.each([true, false])("checks a failed payment independently of an older commitment payout (cash out %s)", async inbound => {
    const { account, service, interrupt, payment, wallet, channel, melt, quote } = fixture(inbound);
    wallet.checkMintQuote.mockResolvedValue({ ...quote, state: "UNPAID" });
    await interrupt();
    channel.checkpoint.stage = "Closed";
    payment.status = inbound ? "Open" : "Inflight";
    payment.onchain = "Recovered";
    wallet.checkMeltQuote.mockResolvedValue(melt);
    // A penalty or a different signed revision cannot prove a refund.
    await service().reconcile(account);
    expect(channel.finishPayment).not.toHaveBeenCalled();
    expect(wallet.completePreparedReceive).not.toHaveBeenCalled();
    expect(sumProofs(account.snapshot().proofs)).toBe(0);
    channel.closingPayment.mockImplementationOnce(async () => { payment.status = "Failed"; });
    if (inbound) {
      wallet.checkProofsState.mockResolvedValueOnce("pending");
      await expect(service().reconcile(account)).rejects.toThrow("RecoveryRequired");
      expect(sumProofs(account.snapshot().proofs)).toBe(0);
    }
    await service().reconcile(account);
    expect(channel.finishPayment).toHaveBeenCalledOnce();
    expect(channel.dispatchPayment).toHaveBeenCalledOnce();
    expect(account.snapshot().operations[0].state).toBe("failed");
    expect(wallet.completePreparedReceive).toHaveBeenCalledTimes(inbound ? 1 : 0);
    expect(wallet.executeMelt).toHaveBeenCalledTimes(inbound ? 1 : 0);
    expect(sumProofs(account.snapshot().proofs)).toBe(inbound ? 4 : 0);
  });

  it("does not release an unpaid melt on peer close until independent payout and unspent checks", async () => {
    const { account, service, interrupt, payment, wallet, channel, melt } = fixture();
    await interrupt();
    channel.checkpoint.stage = "Closing";
    wallet.checkMeltQuote.mockResolvedValue(melt);
    payment.status = "Failed";
    await service().reconcile(account);
    expect(wallet.completePreparedReceive).not.toHaveBeenCalled();
    channel.checkpoint.stage = "Closed";
    payment.onchain = "Returned";
    wallet.checkProofsState.mockResolvedValueOnce("pending");
    await expect(service().reconcile(account)).rejects.toThrow("RecoveryRequired");
    expect(sumProofs(account.snapshot().proofs)).toBe(0);
    await service().reconcile(account);
    expect(channel.finishPayment).toHaveBeenCalledOnce();
    expect(wallet.executeMelt).toHaveBeenCalledOnce();
    expect(sumProofs(account.snapshot().proofs)).toBe(4);
  });

  it.each(["Closing", "Closed"])("can restore change for signed balances in %s only once", async stage => {
    const { account, service, interrupt, payment, wallet, channel, melt } = fixture();
    await interrupt();
    Object.assign(payment, { status: "Paid", released: true, balanced: true });
    channel.checkpoint.stage = stage;
    wallet.checkMeltQuote.mockResolvedValue({ ...melt, state: "PAID" });
    await service().reconcile(account);
    await expect(service().reconcile(account)).rejects.toThrow();
    expect(channel.finishPayment).toHaveBeenCalledOnce();
    expect(channel.advancePayment).toHaveBeenCalledOnce();
    expect(wallet.executeMelt).toHaveBeenCalledOnce();
    expect(wallet.recoverMeltChange).toHaveBeenCalledOnce();
    expect(sumProofs(account.snapshot().proofs)).toBe(1);
  });
});
