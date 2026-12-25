import { useEffect, useRef, useState } from "react";
import { AmountInput, Button, Notice } from "../../components/Primitives";
import { usePendingAction } from "../../components/usePendingAction";
import { isChangePending, operationNeedsAttention, type WalletOperation } from "../../domain/operations";
import { fmt, parseAmount, sumProofs } from "../../lib/wallet";
import { WalletChanged } from "../../lib/storage";
import type { PaymentView } from "../channel";
import { SignerError } from "../profile";
import { addCashPlan, ADD_REVIEW_MARGIN_MS, CashOutShortfall, completed, MIN_ADD_BUDGET, reviewDeadline,
  type Account, type PaymentReview, type Settlement } from "../settlement";
import type { ChannelSetup } from "./controller";
import { problems } from "./guidance";
import { checkDelay, retryFor, retryMessage, scheduleCheck, type Retry } from "./payment-recovery";
import { exact, needsAccess, parsePrincipal, type PaymentAction, type Progress } from "./progress";

function fiberProgress(p: PaymentView) {
  if (p.onchain) return "Channel closed";
  switch (p.status) {
    case "Success": return "Preimage verified";
    case "Paid": return "Invoice paid";
    case "Received": return p.released ? "Release authorized · checking payment" : "Held · checking protection";
    case "Failed": return p.balanced ? "Cancelled" : "Cancelled · checking balances";
    case "Open": return "Waiting for payment";
    case "Dispatched": return "Checking submission";
    case "Created": return "Finding a route";
    case "Inflight": return "Completing channel signatures";
    default: return "Checking payment";
  }
}

function mintProgress(op?: WalletOperation) {
  if (op?.kind === "cashout") {
    if (op.state === "paid") return "Change stored";
    if (op.state === "failed") return "Reserved value recovered";
    if (isChangePending(op)) return "Paid · checking change";
    if (op.quote.state === "PAID") return "Mint reports paid · checking channel";
    return "Inputs reserved";
  }
  if (op?.kind === "add") {
    if (op.state === "settled") return "Ecash stored";
    if (op.state === "failed") return "Unpaid";
    if (op.state !== "awaiting_payment") return "Paid · checking issuance";
  }
  return "Checking quote";
}

function AddCashAmount({ local, busy, reviewing, disabled, refreshing, review }: {
  local: string; busy: boolean; reviewing: boolean; disabled: boolean; refreshing: boolean; review: (budget: bigint) => void;
}) {
  const [input, setInput] = useState("");
  const balance = BigInt(local);
  const budget = BigInt(parsePrincipal(input) ?? 0);
  const plan = budget <= balance ? addCashPlan(budget) : null;
  const minimum = `Adding 0.01 RUSD needs at least ${exact(MIN_ADD_BUDGET)} RUSD including routing.`;
  const error = balance < MIN_ADD_BUDGET ? minimum : !input.trim() ? undefined :
    !budget ? "Enter a positive amount with up to eight decimal places." :
    budget > balance ? "Enter an amount within your channel balance." :
    budget < MIN_ADD_BUDGET ? minimum : !plan ? "Enter a smaller amount." : undefined;
  return <>
    <AmountInput id="transfer-amount" unit="RUSD" label="Amount to spend" value={input} onChange={setInput}
      hint="Includes routing. You receive whole cents and keep the remainder in your channel."
      error={error} disabled={busy || balance < MIN_ADD_BUDGET} />
    {balance >= MIN_ADD_BUDGET && <Button variant="ghost" disabled={busy} onClick={() => setInput(exact(balance))}>
      Use full balance
    </Button>}
    <div aria-live="polite" aria-atomic="true">
      {plan && <dl className="detail-list">
        <div><dt>Routing fee (max)</dt><dd>{exact(plan.maxFee)} RUSD</dd></div>
        <div><dt>Maximum debit</dt><dd>{exact(plan.maxDebit)} RUSD</dd></div>
        <div><dt>Left in channel</dt><dd>At least {exact(balance - plan.maxDebit)} RUSD</dd></div>
        <div className="detail-list__total"><dt>You receive</dt><dd><strong>{fmt(plan.amount)} RUSD</strong></dd></div>
      </dl>}
    </div>
    <Button busy={reviewing} locked={refreshing && !!plan} disabled={disabled || !plan}
      onClick={() => review(budget)}>Review transfer</Button>
  </>;
}

function Terms({ view, op }: { view: Progress; op: PaymentReview["operation"] }) {
  const { profile } = view.config!;
  const cashout = op.kind === "cashout";
  const p = view.payment;
  if (!p || p.id !== op.id || p.amount !== op.amount || p.inbound !== cashout || op.hosted.routeFee !== p.fee ||
      (op.hosted.settledFee !== undefined && (!cashout || !Number.isSafeInteger(op.hosted.settledFee) ||
        op.hosted.settledFee < 0 || op.hosted.settledFee > op.quote.feeReserve))) {
    return <Notice tone="recoverable">{problems.SignerConflict}</Notice>;
  }
  const returned = !cashout && op.state === "failed" && (p.balanced || p.onchain === "Returned");
  const quoted = !cashout && p.onchain === "Recovered";
  const route = cashout ? fmt(op.hosted.settledFee ?? op.quote.feeReserve) : exact(returned ? 0n : op.hosted.routeFee);
  const channelDebit = returned ? 0n : BigInt(op.amount) * 1_000_000n + BigInt(op.hosted.routeFee);
  const debit = cashout ? fmt(op.amount + (op.cashuFee ?? 0) + (op.hosted.settledFee ?? op.quote.feeReserve)) :
    exact(channelDebit);
  const change = cashout && !p.prepared && !p.finished && op.reservedProofs
    ? sumProofs(op.reservedProofs) - op.amount - (op.cashuFee ?? 0) : undefined;
  return (
    <dl className="detail-list">
      <div><dt>RUSD mint</dt><dd>{profile.mint}</dd></div>
      <div><dt>Hosted by</dt><dd>{profile.origin}</dd></div>
      <div><dt>Destination</dt><dd>{cashout ? "Your Fiber channel" : "Browser ecash"} · Pudge testnet</dd></div>
      <div><dt>Mint input fee</dt><dd>{cashout ? fmt(op.cashuFee ?? 0) : "0.00"} RUSD</dd></div>
      <div><dt>LSP service fee</dt><dd>0.00 RUSD</dd></div>
      <div><dt>{cashout ? op.hosted.settledFee === undefined ? "Fiber fee reserve" : "Fiber fee charged by mint" :
        quoted ? "Quoted Fiber routing fee" : "Fiber routing fee"}</dt>
        <dd>{route} RUSD</dd></div>
      {view.review && <div><dt>Opening fee paid</dt><dd>{exact(view.review.costs.wallet_fee)} CKB</dd></div>}
      {cashout && change !== undefined && change >= op.quote.feeReserve &&
        <div><dt>Possible change</dt><dd>{op.quote.feeReserve > 0 && fmt(change - op.quote.feeReserve) + "–"}{fmt(change)} RUSD</dd></div>}
      <div className="detail-list__total"><dt>{cashout ? op.hosted.settledFee === undefined ? "Maximum ecash debit" :
        "Ecash debit" : quoted ? "Quoted channel debit" : "Channel debit"}</dt><dd>{debit} RUSD</dd></div>
      {!cashout && !p.prepared && !p.finished && view.balances && BigInt(view.balances.local) >= channelDebit &&
        <div><dt>Left in channel</dt><dd>{exact(BigInt(view.balances.local) - channelDebit)} RUSD</dd></div>}
    </dl>
  );
}

export function Payments({ setup, view, account, ready, refreshing, online }: {
  setup: ChannelSetup; view: Progress; account: Account; ready: boolean; refreshing: boolean; online: boolean;
}) {
  const [inbound, choose] = useState<boolean | null>(null);
  const [amount, setAmount] = useState("");
  const [offer, setReview] = useState<PaymentReview>();
  const [, refresh] = useState(0);
  const [error, setError] = useState<string | SignerError | CashOutShortfall>("");
  const [failure, setFailure] = useState<{ retry?: Retry; count: number }>();
  const [pending, perform] = usePendingAction<PaymentAction>();
  const mintChecks = useRef({ id: "", count: 0 });
  const heading = useRef<HTMLHeadingElement>(null);
  const p = view.payment;
  // The signer publishes the replacement before React receives its review.
  const review = p && !p.finished && p.id === offer?.operation.id ? offer : undefined;
  // Keep the original form through the signer checkpoint and the React review handoff.
  const running = view.paying ?? pending;
  const active = !!p && !p.finished && running !== "review";
  const submitted = active && p.prepared;
  const interruptedProbe = active && !submitted && !p.inbound && p.status === "Preparing";
  const shortOnFees = interruptedProbe && view.balances && BigInt(view.balances.local) < BigInt(p.amount) * MIN_ADD_BUDGET;
  const closing = view.point?.stage === "Closing" || view.point?.stage === "Closed";
  const unresolved = closing && submitted && !p.balanced && !p.onchain;
  const { operations } = account.snapshot();
  const op = operations.find((o): o is PaymentReview["operation"] =>
    o.id === p?.id && "hosted" in o && !!o.hosted && o.hosted.profile === view.point?.profile);
  const matches = p && op && op.hosted.prepared === p.prepared && op.amount === p.amount &&
    (op.kind === "cashout") === p.inbound && op.hosted.routeFee === p.fee;
  const shortfall = error instanceof CashOutShortfall && active && p.id === error.id && p.inbound &&
    !submitted && !op && !closing && p.status === "Review" ? error : undefined;
  const otherPending = !active && !closing && operations.some(o =>
    "hosted" in o && o.hosted && o.hosted.profile !== view.point?.profile && operationNeedsAttention(o));
  const finished = p?.finished && (p.balanced || !!p.onchain);
  const settled = finished && matches && completed(op, p);
  const busy = !!running || !!view.busy;
  // A background readiness check can block submission without interrupting typing.
  const lockDraft = !!running || (!!view.busy && view.busy !== "check");
  const accessNeeded = needsAccess(view, Date.now());
  const mintOnly = accessNeeded && submitted && matches && (p.balanced || closing) && operationNeedsAttention(op);
  const disabled = busy || !online || (accessNeeded && !mintOnly) || (!!finished && !settled);
  const waitingForChannel = refreshing && !!account.wallet && !accessNeeded && !(finished && !settled);
  const units = parseAmount(amount);
  const mode = active ? p.inbound : inbound;
  const label = mode ? "Cash out" : "Add cash";
  const problem = view.point?.problem;
  const reason = error instanceof SignerError ? error.reason :
    active && !busy && !needsAccess(view, Date.now()) && problem?.status === "Recoverable" &&
      problem.reason !== "UnknownOutcome" ? problem.reason : undefined;
  const warning = submitted && failure?.retry && failure.retry !== "protection" ? undefined :
    typeof error === "string" && error || (reason === "InsufficientRUSD"
    ? "Check your available ecash and both sides of the channel." : reason && problems[reason]);
  const idleTitle = mode === null ? "Your balances" : label;
  const reviewTitle = closing ? "Cancel review" : review ? "Review transfer" : label;
  const title = submitted ? "Check settlement" : active ? reviewTitle : closing ? "Last transfer" : idleTitle;

  useEffect(() => { if (active || mode !== null) heading.current?.focus(); }, [title, active, mode]);

  async function run(command: PaymentAction, action: (s: Settlement) => Promise<PaymentReview | void>, editAmount?: number) {
    if (disabled || view !== setup.snapshot) return;
    await perform(command, async () => {
      try {
        const next = await setup.payment(view, command, action);
        setError("");
        setFailure(undefined);
        setReview(next || undefined);
        choose(editAmount ? true : null);
        setAmount(editAmount ? fmt(editAmount) : "");
      } catch (e) {
        setFailure(previous => ({ retry: retryFor(e), count: (previous?.count ?? 0) + 1 }));
        setReview(undefined);
        setError(e instanceof WalletChanged ? e.message : e instanceof SignerError || e instanceof CashOutShortfall ? e
          : "The mint could not confirm this step. Check the amount and connection, then check the saved transfer.");
      }
    });
  }

  const start = (direction: boolean) => { choose(direction); setAmount(""); setError(""); };
  const resume = (command: "auto" | "check") => run(command,
    s => mintOnly ? s.recoverAtMint(account) : s.reconcile(account));
  // Only the original committed transfer may resume. Never replay confirmation.
  const bound = submitted && matches;
  // A scheduled retry and its in-flight request are one continuous wait.
  // Only the timer has to stop while the controller holds the operation lock.
  const mintOffline = bound && !account.wallet && (p.balanced || closing) && operationNeedsAttention(op);
  const tracking = bound && online && (!accessNeeded || mintOnly) && !mintOffline &&
    (!unresolved || operationNeedsAttention(op)) && (!failure || !!failure.retry);
  const polling = tracking && !busy;
  useEffect(() => {
    if (!polling) return;
    const checks = mintChecks.current.id === p.id ? mintChecks.current.count : 0;
    const waitingForMint = p.balanced || closing;
    return scheduleCheck(checkDelay(failure?.retry, failure?.count ?? checks, waitingForMint), () => {
      if (view !== setup.snapshot || (!mintOnly && needsAccess(view, Date.now()))) return;
      if (waitingForMint) mintChecks.current = { id: p.id, count: checks + 1 };
      void resume("auto");
    });
  }, [polling, view, account.wallet, failure, op, closing]);
  const draft = review?.operation ?? op;
  const deadline = active ? reviewDeadline(p, draft) : Infinity;
  const cutoff = deadline - (active && !p.inbound && !submitted ? ADD_REVIEW_MARGIN_MS : 0);
  const expiring = Date.now() >= cutoff;
  const renew = review && !review.reserved && active && !submitted && !op && !p.inbound &&
    p.status === "Review" && !closing && expiring;
  const refreshReview = () => review && run("refresh", s => s.refresh(account, review));
  useEffect(() => {
    if (!Number.isFinite(cutoff) || expiring) return;
    return scheduleCheck(Math.max(0, cutoff - Date.now() + 1), () => refresh(n => n + 1));
  }, [cutoff, expiring]);
  useEffect(() => {
    if (!renew || !review || review.renewed || disabled || !account.wallet) return;
    return scheduleCheck(0, () => {
      if (view === setup.snapshot && !needsAccess(view, Date.now())) void refreshReview();
    });
  }, [renew, review, disabled, account.wallet, view]);
  return (
    <section className="review-receipt channel-terms channel-payment" aria-label="Channel payments">
      <h3 ref={heading} tabIndex={-1}>{title}</h3>
      {view.balances && (!review || submitted) && <dl className="detail-list">
        {(active || mode !== true) && <div><dt>Your channel balance</dt><dd>{exact(view.balances.local)} RUSD</dd></div>}
        {(active || mode !== false) && <>
          <div><dt>Peer balance</dt><dd>{exact(view.balances.remote)} RUSD</dd></div>
          <div><dt>Browser ecash</dt><dd>{fmt(sumProofs(account.snapshot().proofs))} RUSD</dd></div>
        </>}
      </dl>}
      {active && <div className="review-receipt__amount">
        <strong>{fmt(p.amount)}</strong><span>RUSD · {!mode && review && !submitted ? "You receive" : label}</span>
      </div>}
      {review && !submitted && !closing && <>
        <Terms view={view} op={review.operation} />
        {!expiring && <p>{review.renewed && "Invoice refreshed. Check the new fee and total. "}
          Confirm by {new Date(cutoff).toLocaleTimeString()}.</p>}
      </>}
      {submitted && <>
        {unresolved ? <Notice tone="recoverable">
          The channel is closing. {bound && !operationNeedsAttention(op) ? "The mint result is saved." :
            "You can still check the original mint quote."} Check the wallet payout separately. Do not pay again.
        </Notice> : !bound ? <Notice tone="recoverable">{problems.SignerConflict}</Notice> :
          <Notice tone={tracking || (online && running === "check") ? "processing" : "recoverable"}
            title={!online ? "Checks will resume when you reconnect." : mintOnly ? "Checking the original mint quote."
              : accessNeeded ? "Reconnect your channel to resume."
              : tracking ? retryMessage(failure?.retry) : running === "check" ? "Checking the saved transfer" : "Transfer pending"}>
          {!online ? "Your transfer is saved here. Return to Activity on this device to check it."
            : p.onchain === "Recovered" ? "Your wallet payout is confirmed. Checking the original payment and mint quote."
            : p.onchain ? "Your wallet payout is confirmed. Checking the mint separately." : p.status === "Failed"
            ? p.balanced ? "Channel funds are back. Checking the mint." : "Waiting for both sides to confirm the returned funds."
            : p.balanced ? "Signing is complete. You can return here to finish checking the mint."
            : expiring && !p.inbound && p.status !== "Success"
              ? "The approval window ended. Checking whether the original payment settled or was cancelled."
              : "Keep this tab open while your browser signs the channel updates."} Do not pay again.
          </Notice>}
        {mintOffline && <p role="status">Waiting for the RUSD mint to reconnect. The saved transfer will be checked automatically.</p>}
        {(!unresolved || (bound && operationNeedsAttention(op))) && <Button busy={running === "check"} locked={online && running === "auto"}
          disabled={disabled || !bound || !!mintOffline}
          onClick={() => void resume("check")}>Check transfer</Button>}
        <dl className="detail-list" aria-live="polite">
          <div><dt>Fiber</dt><dd>{fiberProgress(p)}</dd></div>
          <div><dt>Updates signed here</dt><dd>{p.signedUpdates}</dd></div>
          <div><dt>{closing && !p.balanced ? "Wallet payout" : "Signed balances"}</dt>
            <dd>{p.balanced || p.onchain ? "Confirmed" : closing ? "Checking on chain" : "Waiting for both sides"}</dd></div>
          <div><dt>Mint</dt><dd>{mintProgress(op)}</dd></div>
        </dl>
      </>}
      {finished && !settled && <Notice tone="recoverable">{problems.SignerConflict}</Notice>}
      {settled && mode === null && <Notice tone={op.state === "failed" ? "failed" : "settled"}
        title={op.state === "failed" ? "Payment stopped" : p.onchain && p.inbound ? "Mint payment recorded" :
          p.inbound ? "Cash out complete" : "Cash added"}>
        {p.onchain ? <>{mintProgress(op)}. Your wallet payout was confirmed on chain.</> :
          op.state === "failed" && !p.inbound
          ? "Your channel balance is unchanged. No ecash was issued."
          : <>{fmt(p.amount)} RUSD · {mintProgress(op)}. Both channel balances are confirmed.</>}
      </Notice>}
      {op && (bound || (settled && mode === null)) &&
        <details><summary>Transfer costs</summary><Terms view={view} op={op} /></details>}
      {!account.wallet && <p>Waiting for the RUSD mint. Saved channel requests can still be checked.</p>}
      {shortfall && <Notice tone="recoverable" title="Not enough ecash for the fee reserve">
        You need at least {fmt(shortfall.required)} RUSD, including a {fmt(shortfall.reserve)} RUSD fee reserve.
        You have {fmt(shortfall.available)} RUSD. No ecash was spent.
      </Notice>}
      {warning && !(shortOnFees && reason === "ScopeMismatch") &&
        <Notice tone="recoverable" title="Check before continuing">{warning}</Notice>}
      {otherPending ? <Notice tone="recoverable" title="A transfer on another channel needs attention">
        Open Activity and select that transfer to finish it before starting another.
      </Notice> : !submitted && (!closing || active) && <div className="channel-actions">
        {active ? <>
          {closing || op?.state === "failed" ? <p>No payment was sent. Finish cancelling this review.</p>
            : interruptedProbe ? !busy && <Notice tone="recoverable" title="No payment was sent">
              {shortOnFees ? "The amount plus routing exceeded your balance. Cancel this review and try again with fees included."
                : "The routing fee check was interrupted. Cancel this review to try again."}
            </Notice>
            : shortfall ? shortfall.suggested > 0 && <Button busy={running === "change"} disabled={disabled || !account.wallet}
              onClick={() => void run("change", s => s.discard(account), shortfall.suggested)}>
              Change to {fmt(shortfall.suggested)} RUSD
            </Button>
            : renew ? <Button busy={running === "refresh"} disabled={disabled || !account.wallet} onClick={() => void refreshReview()}>Refresh review</Button>
            : expiring && (p.inbound || op) ? <p>There’s too little time to pay. Cancel this review and try again.</p> : review ? <>
            <p>Confirming allows this browser to sign the channel updates for this amount and fee only.</p>
            <Button busy={running === "confirm"} disabled={disabled || !account.wallet} onClick={() => void run("confirm", s => s.confirm(account, review))}>
              {mode ? "Confirm cash out" : "Confirm add cash"}
            </Button>
          </> : <Button busy={running === "resume"} disabled={disabled || !account.wallet}
            onClick={() => void run("resume", s => s.review(account))}>Resume review</Button>}
          <Button variant="secondary" busy={running === "cancel"} disabled={disabled || (op?.kind === "cashout" && !account.wallet)}
            onClick={() => void run("cancel", s => s.discard(account))}>
            Cancel review
          </Button>
        </> : mode === null ? <>
          <Button locked={waitingForChannel} disabled={disabled || !ready || !account.wallet}
            onClick={() => start(false)}>Add cash from channel</Button>
          <Button variant="secondary" locked={waitingForChannel} disabled={disabled || !ready || !account.wallet} onClick={() => start(true)}>
            Cash out to channel
          </Button>
        </> : <>
          {mode ? <>
            <AmountInput id="transfer-amount" unit="RUSD" label="Transfer amount" value={amount} onChange={setAmount}
              hint="Use up to two decimal places." disabled={lockDraft} />
            <Button busy={running === "review"} locked={waitingForChannel && !!units} disabled={disabled || !account.wallet || !ready || !units}
              onClick={() => void run("review", s => s.review(account, { inbound: true, amount: units! }))}>Review transfer</Button>
          </> : view.balances ? <AddCashAmount local={view.balances.local} busy={lockDraft} reviewing={running === "review"}
            refreshing={waitingForChannel} disabled={disabled || !account.wallet || !ready}
            review={budget => void run("review", s => s.review(account, { inbound: false, budget }))} />
            : <p>Check the channel balance before adding cash.</p>}
          <Button variant="secondary" disabled={lockDraft} onClick={() => { choose(null); setError(""); }}>Cancel</Button>
        </>}
      </div>}
      {running && !submitted && (!finished || running === "review") && <p role="status">
        {running === "refresh" ? "Refreshing the invoice. No payment was sent."
          : running === "confirm" ? "Submitting this transfer. Keep this tab open."
          : running === "cancel" || running === "change" ? "Cancelling the saved review."
          : "Checking the amount, route and fees. No payment has been sent."}
      </p>}
    </section>
  );
}
