import { useEffect, useRef, useState } from "react";
import { AmountInput, Button, Notice } from "../../components/Primitives";
import { isChangePending, operationNeedsAttention, type WalletOperation } from "../../domain/operations";
import { fmt, parseAmount, sumProofs } from "../../lib/wallet";
import { WalletChanged } from "../../lib/storage";
import type { PaymentView } from "../channel";
import { SignerError } from "../profile";
import type { Account, PaymentReview, Settlement } from "../settlement";
import type { ChannelSetup } from "./controller";
import { problems } from "./guidance";
import { exact, needsAccess, type Progress } from "./progress";

function fiberProgress(p: PaymentView) {
  switch (p.status) {
    case "Success": return "Preimage verified";
    case "Paid": return "Invoice paid";
    case "Received": return p.released ? "Release authorized · checking payment" : "Held · checking protection";
    case "Failed": return "Stopped · checking balances";
    case "Open": return "Waiting for payment";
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

function Terms({ view, op }: { view: Progress; op: PaymentReview["operation"] }) {
  const { profile } = view.config!;
  const cashout = op.kind === "cashout";
  const p = view.payment;
  if (!p || p.id !== op.id || p.amount !== op.amount || p.inbound !== cashout || op.hosted.routeFee !== p.fee ||
      (op.hosted.settledFee !== undefined && (!cashout || !Number.isSafeInteger(op.hosted.settledFee) ||
        op.hosted.settledFee < 0 || op.hosted.settledFee > op.quote.feeReserve))) {
    return <Notice tone="recoverable">{problems.SignerConflict}</Notice>;
  }
  const route = cashout ? fmt(op.hosted.settledFee ?? op.quote.feeReserve) : exact(op.hosted.routeFee);
  const debit = cashout ? fmt(op.amount + (op.cashuFee ?? 0) + (op.hosted.settledFee ?? op.quote.feeReserve)) :
    exact(BigInt(op.amount) * 1_000_000n + BigInt(op.hosted.routeFee));
  return (
    <dl className="detail-list">
      <div><dt>RUSD mint</dt><dd>{profile.mint}</dd></div>
      <div><dt>Hosted by</dt><dd>{profile.origin}</dd></div>
      <div><dt>Destination</dt><dd>{cashout ? "Your Fiber channel" : "Browser ecash"} · Pudge testnet</dd></div>
      <div><dt>Mint input fee</dt><dd>{cashout ? fmt(op.cashuFee ?? 0) : "0.00"} RUSD</dd></div>
      <div><dt>LSP service fee</dt><dd>0.00 RUSD</dd></div>
      <div><dt>{cashout ? op.hosted.settledFee === undefined ? "Fiber fee reserve" : "Fiber fee charged by mint" : "Fiber routing fee"}</dt>
        <dd>{route} RUSD</dd></div>
      {view.review && <div><dt>Opening fee paid</dt><dd>{exact(view.review.costs.wallet_fee)} CKB</dd></div>}
      <div className="detail-list__total"><dt>{cashout ? op.hosted.settledFee === undefined ? "Maximum ecash debit" :
        "Ecash debit" : "Channel debit"}</dt><dd>{debit} RUSD</dd></div>
    </dl>
  );
}

export function Payments({ setup, view, account, ready, online }: {
  setup: ChannelSetup; view: Progress; account: Account; ready: boolean; online: boolean;
}) {
  const [inbound, choose] = useState<boolean | null>(null);
  const [amount, setAmount] = useState("");
  const [review, setReview] = useState<PaymentReview>();
  const [, refresh] = useState(0);
  const [error, setError] = useState("");
  const [watching, watch] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const p = view.payment;
  const active = p && !p.finished;
  const submitted = active && p.prepared;
  const closing = view.point?.stage === "Closing" || view.point?.stage === "Closed";
  const unresolved = closing && submitted && !p.balanced;
  const { operations } = account.snapshot();
  const op = operations.find(o => o.id === p?.id && "hosted" in o && o.hosted?.profile === view.point?.profile);
  const otherPending = !active && !closing && operations.some(o =>
    "hosted" in o && o.hosted && o.hosted.profile !== view.point?.profile && operationNeedsAttention(o));
  const completed = p?.finished && p.balanced;
  const busy = view.paying || !!view.busy;
  const disabled = busy || !online || needsAccess(view, Date.now());
  const units = parseAmount(amount);
  const mode = active ? p.inbound : inbound;
  const label = mode ? "Cash out" : "Add cash";
  const problem = view.point?.problem;
  const warning = error || (active && !busy && !needsAccess(view, Date.now()) && problem?.status === "Recoverable"
    ? problems[problem.reason] : "");
  const idleTitle = mode === null ? "Your balances" : label;
  const reviewTitle = closing ? "Cancel review" : review ? "Review transfer" : label;
  const title = submitted ? "Check settlement" : active ? reviewTitle : closing ? "Last transfer" : idleTitle;

  useEffect(() => { if (active || mode !== null) heading.current?.focus(); }, [title, active, mode]);

  async function run(action: (s: Settlement) => Promise<PaymentReview | void>) {
    setError("");
    try {
      const next = await setup.payment(view, action);
      watch(true);
      setReview(next || undefined);
      choose(null);
      setAmount("");
    } catch (e) {
      watch(false);
      setReview(undefined);
      setError(e instanceof WalletChanged ? e.message : e instanceof SignerError ? e.reason === "InsufficientRUSD"
        ? "Check your available ecash and both sides of the channel. Leave room for fees." : problems[e.reason]
        : "The mint could not confirm this step. Check the amount and connection, then check the saved transfer.");
    }
  }

  const start = (direction: boolean) => { choose(direction); setAmount(""); setError(""); };
  const resume = () => run(s => s.reconcile(account));
  // Keep a delayed handoff moving while the user is here. A reload or
  // interruption needs an explicit check of the existing transfer.
  const waitingForMint = p?.balanced && account.wallet && (op?.kind === "add" && op.state === "awaiting_payment" ||
    op?.kind === "cashout" && op.state === "pending" && !isChangePending(op));
  const polling = watching && submitted && !closing && (!p.balanced || waitingForMint) && !disabled;
  useEffect(() => {
    if (!polling) return;
    const timer = window.setTimeout(() => {
      if (!document.hidden) void resume();
      else watch(false);
    }, 4_000);
    return () => window.clearTimeout(timer);
  }, [polling, view, account]);
  const draft = review?.operation ?? op;
  const expiry = draft?.kind === "cashout" ? draft.quote.expiry : draft?.kind === "add" ? draft.expiry : undefined;
  const deadline = active && !submitted ? Math.min(p.expires, expiry ? expiry * 1000 : Infinity) : Infinity;
  const expired = Date.now() >= deadline;
  useEffect(() => {
    if (!Number.isFinite(deadline) || expired) return;
    const timer = window.setTimeout(() => refresh(n => n + 1), deadline - Date.now() + 1);
    return () => window.clearTimeout(timer);
  }, [deadline, expired]);
  return (
    <section className="review-receipt channel-terms channel-payment" aria-label="Channel payments">
      <h3 ref={heading} tabIndex={-1}>{title}</h3>
      {view.balances && (!review || submitted) && <dl className="detail-list">
        <div><dt>Your channel balance</dt><dd>{exact(view.balances.local)} RUSD</dd></div>
        <div><dt>Peer balance</dt><dd>{exact(view.balances.remote)} RUSD</dd></div>
        <div><dt>Browser ecash</dt><dd>{fmt(sumProofs(account.snapshot().proofs))} RUSD</dd></div>
      </dl>}
      {active && <div className="review-receipt__amount">
        <strong>{fmt(p.amount)}</strong><span>RUSD · {label}</span>
      </div>}
      {review && !submitted && !closing && <Terms view={view} op={review.operation} />}
      {submitted && <>
        <dl className="detail-list" aria-live="polite">
          <div><dt>Fiber</dt><dd>{fiberProgress(p)}</dd></div>
          <div><dt>Signed balances</dt><dd>{p.balanced ? "Confirmed" : "Waiting for both sides"}</dd></div>
          <div><dt>Mint</dt><dd>{mintProgress(op)}</dd></div>
        </dl>
        {unresolved ? <Notice tone="recoverable">
          The channel closed before both balances were confirmed. Keep this browser data and contact the operator.
          Do not pay again.
        </Notice> : <p>{polling && "Checking automatically. "}{p.balanced
          ? "Signing is complete. You can leave and return here to finish checking the mint."
          : "Keep this tab open while signing. If interrupted, check this transfer here."} Do not pay again.</p>}
      </>}
      {completed && mode === null && <Notice tone={p.status === "Failed" ? "failed" : "settled"}
        title={p.status === "Failed" ? "Payment stopped" : p.inbound ? "Cash out complete" : "Cash added"}>
        {fmt(p.amount)} RUSD · {mintProgress(op)}. Both channel balances are confirmed.
      </Notice>}
      {op && "hosted" in op && op.hosted && (submitted || (completed && mode === null)) &&
        <details><summary>Transfer costs</summary><Terms view={view} op={op as PaymentReview["operation"]} /></details>}
      {!account.wallet && <p>Waiting for the RUSD mint. Saved channel requests can still be checked.</p>}
      {warning && <Notice tone="recoverable" title="Check before continuing">{warning}</Notice>}
      {view.paying && <Notice tone="processing">Checking the saved terms and current status. Keep this tab open.</Notice>}
      {otherPending ? <Notice tone="recoverable" title="A transfer on another channel needs attention">
        Open Activity and select that transfer to finish it before starting another.
      </Notice> : (!closing || active) && <div className="channel-actions">
        {submitted ? !unresolved && <Button disabled={disabled} onClick={() => void resume()}>Check transfer</Button> : active ? <>
          {closing || op?.state === "failed" ? <p>No payment was sent. Finish cancelling this review.</p>
            : expired ? <p>This payment approval expired. No new payment can be sent.</p> : review ? <>
            <p>Confirming allows this browser to sign the channel updates for this amount and fee only.</p>
            <Button disabled={disabled || !account.wallet} onClick={() => void run(s => s.confirm(account, review))}>
              {mode ? "Confirm cash out" : "Confirm add cash"}
            </Button>
          </> : <Button disabled={disabled || !account.wallet || (p.status === "Preparing" && !p.inbound)}
            onClick={() => void run(s => s.review(account))}>Resume review</Button>}
          <Button variant="secondary" disabled={disabled || (op?.kind === "cashout" && !account.wallet)}
            onClick={() => void run(s => s.discard(account))}>
            Cancel review
          </Button>
        </> : mode === null ? <>
          <Button disabled={disabled || !ready || !account.wallet} onClick={() => start(false)}>Add cash from channel</Button>
          <Button variant="secondary" disabled={disabled || !ready || !account.wallet} onClick={() => start(true)}>
            Cash out to channel
          </Button>
        </> : <>
          <AmountInput id="transfer-amount" unit="RUSD" label="Transfer amount" value={amount} onChange={setAmount}
            hint="Use up to two decimal places." disabled={busy} />
          <Button disabled={disabled || !account.wallet || !ready || !units}
            onClick={() => void run(s => s.review(account, { inbound: mode, amount: units! }))}>Review transfer</Button>
          <Button variant="secondary" disabled={busy} onClick={() => { choose(null); setError(""); }}>Cancel</Button>
        </>}
      </div>}
    </section>
  );
}
