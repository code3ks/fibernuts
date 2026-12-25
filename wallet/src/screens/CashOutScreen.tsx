import { ArrowRight, CheckCircle2, Landmark, RefreshCw } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";

import { MintProgress } from "../components/MintProgress";
import { Button, FormTextarea, Notice, ProgressSteps, StatusBadge } from "../components/Primitives";
import { QrScanner } from "../components/QrScanner";
import { usePendingAction } from "../components/usePendingAction";
import { isChangePending, type CashOutOperation, type WalletOperation } from "../domain/operations";
import type { SettlementContext } from "../domain/settlement-context";
import { explainMeltError, fmt, units, type MeltQuote, type PreparedMelt } from "../lib/wallet";
import { SettlementFacts } from "../components/SettlementFacts";
import { safeErrorMessage } from "../domain/errors";

type CashOutView = "invoice" | "review" | "dispatching" | "status";

export interface CashOutPreparation {
  quote: MeltQuote;
  prepared: PreparedMelt;
  balance: number;
  maximumDebit: number;
  proofFingerprint: string;
}

export function CashOutScreen({
  balance,
  ticker,
  mintName,
  mintUrl,
  context,
  online,
  operations,
  checking,
  onQuote,
  onPrepare,
  onConfirm,
  onRefresh,
  onDone,
}: {
  balance: number;
  ticker: string;
  mintName: string;
  mintUrl: string;
  context: SettlementContext;
  online: boolean;
  operations: WalletOperation[];
  checking: ReadonlySet<string>;
  onQuote: (invoice: string) => Promise<MeltQuote>;
  onPrepare: (quote: MeltQuote) => Promise<CashOutPreparation>;
  onConfirm: (preparation: CashOutPreparation, onReserved: (id: string) => void) => Promise<void>;
  onRefresh: (operation: CashOutOperation) => Promise<void>;
  onDone: () => void;
}) {
  const [view, setView] = useState<CashOutView>("invoice");
  const [invoice, setInvoice] = useState("");
  const [quote, setQuote] = useState<MeltQuote | null>(null);
  const [preparation, setPreparation] = useState<CashOutPreparation | null>(null);
  const [operationId, setOperationId] = useState<string | null>(null);
  const [action, run] = usePendingAction<"quote" | "refresh">();
  const busy = !!action;
  const [error, setError] = useState<string | null>(null);
  const confirmingRef = useRef(false);
  const operation = useMemo(
    () => operations.find((item): item is CashOutOperation => item.kind === "cashout" && item.id === operationId),
    [operationId, operations],
  );
  useEffect(() => {
    if (operation && !operation.error) setError(null);
  }, [operation]);

  const price = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !online) return;
    if (!invoice.trim()) {
      setError("Paste a Fiber invoice first.");
      return;
    }
    setError(null);
    try {
      await run("quote", async () => {
        const result = await onQuote(invoice.trim());
        const nextPreparation = await onPrepare(result);
        setQuote(result);
        setPreparation(nextPreparation);
        setView("review");
      });
    } catch (reason) {
      setError(explainMeltError(safeErrorMessage(reason, "The invoice could not be quoted.")));
    }
  };

  const confirm = async () => {
    if (!quote || !preparation || !online || confirmingRef.current) return;
    confirmingRef.current = true;
    let reserved = false;
    setView("dispatching");
    setError(null);
    try {
      const current = await onPrepare(quote);
      if (
        current.balance !== preparation.balance ||
        current.maximumDebit !== preparation.maximumDebit
      ) {
        setPreparation(current);
        setError("Your spendable balance changed. Review the updated maximum debit before confirming again.");
        setView("review");
        return;
      }
      await onConfirm(current, id => {
        reserved = true;
        setOperationId(id);
        setView("status");
      });
    } catch (reason) {
      setError(safeErrorMessage(reason, reserved ? "Check this payment in Activity." : "The payment could not be prepared."));
      if (!reserved) setView("review");
    } finally {
      confirmingRef.current = false;
    }
  };

  const refresh = async () => {
    if (!operation || busy || !online || checking.has(operation.id)) return;
    setError(null);
    try {
      await run("refresh", () => onRefresh(operation));
    } catch (reason) {
      setError(safeErrorMessage(reason, "The payment status could not be checked."));
    }
  };

  if (view === "dispatching") {
    return (
      <div className="processing-state" role="status" aria-live="polite">
        <span className="processing-state__spinner" aria-hidden="true" />
        <h2>Preparing the cash-out</h2>
        <p>The selected proofs and recovery data are stored before {mintName} is asked to pay.</p>
      </div>
    );
  }

  if (view === "status" && operation) {
    const paid = operation.state === "paid";
    const failed = operation.state === "failed";
    const dispatching = operation.state === "dispatching";
    const awaitingReply = dispatching || operation.state === "unknown";
    const changePending = isChangePending(operation);
    return (
      <div className="flow-column flow-enter">
        <section className="result-receipt">
          <StatusBadge tone={paid ? "settled" : failed ? "failed" : operation.state === "unknown" ? "recoverable" : "pending"}>
            {paid || changePending ? "Invoice paid" : failed ? "Payment failed" : operation.state === "unknown" ? "Status unknown" : "Payment pending"}
          </StatusBadge>
          <div className="result-receipt__amount"><strong>{fmt(operation.amount)}</strong><span>{ticker}</span></div>
          <h2>{paid ? "Cash-out complete" : changePending ? "Change pending" : failed ? "Proofs recovered" :
            dispatching ? "Waiting for the mint" : "Waiting for a definitive result"}</h2>
        </section>
        {paid ? (
          <Notice tone="settled">The mint reported the invoice paid. Any returned change was added to your balance.</Notice>
        ) : failed ? (
          <Notice tone="failed">The mint reported no payment and the reserved value was recovered into fresh proofs.</Notice>
        ) : (
          <MintProgress operation={operation} online={online}>
            {changePending ? "Your invoice was paid. Waiting for the mint to return your change."
              : "The operation and reserved proofs remain stored until the mint confirms the result."}
            {" "}Do not pay again. You can return from Activity.
          </MintProgress>
        )}
        {error && !paid && !failed && !changePending ? <Notice tone="recoverable">{error}</Notice> : null}
        <div className="split-actions">
          {!paid && !failed ? <Button variant="secondary" icon={RefreshCw} busy={action === "refresh"} locked={online && checking.has(operation.id)}
            disabled={!online} onClick={() => void refresh()}>Check status</Button> : <span />}
          <Button icon={paid ? CheckCircle2 : undefined} onClick={onDone}>{paid || failed ? "Done" : "Return to wallet"}</Button>
        </div>
        <ProgressSteps
          steps={[
            { label: "Proofs reserved", detail: "Inputs and change recovery data were stored together.", state: "done" },
            {
              label: "Mint request",
              detail: dispatching ? "Your cash-out is saved. Waiting for the first reply." : operation.state === "unknown"
                ? "The wallet cannot tell whether the mint accepted the request."
                : "The mint returned an authoritative state for this request.",
              state: awaitingReply ? "active" : "done",
            },
            {
              label: "Final result",
              detail: paid ? "The invoice is paid and change is stored." : changePending ? "Waiting for the mint to return your change."
                : failed ? "The mint confirmed failure and value was recovered." : "The mint has not returned a final state.",
              state: paid ? "done" : failed ? "failed" : awaitingReply ? "todo" : "active",
            },
          ]}
        />
      </div>
    );
  }

  if (view === "review" && quote && preparation) {
    const amount = units(quote.amount);
    const fee = units(quote.fee_reserve);
    const cashuFee = preparation.prepared.inputFee;
    const total = preparation.maximumDebit;
    const insufficient = total > balance;
    return (
      <div className="flow-column flow-enter">
        <section className="review-receipt">
          <span className="eyebrow">Cash-out review</span>
          <div className="review-receipt__amount"><strong>{fmt(amount)}</strong><span>{ticker}</span></div>
          <dl className="detail-list">
            <div><dt>Invoice amount</dt><dd className="mono">{fmt(amount)} {ticker}</dd></div>
            <div><dt>Maximum fee reserve</dt><dd className="mono">{fmt(fee)} {ticker}</dd></div>
            <div><dt>Cashu proof fee</dt><dd className="mono">{fmt(cashuFee)} {ticker}</dd></div>
            <div><dt>Maximum debit</dt><dd className="mono">{fmt(total)} {ticker}</dd></div>
            <div className="detail-list__total"><dt>Balance after maximum</dt><dd className="mono">{fmt(preparation.balance - total)} {ticker}</dd></div>
          </dl>
          <SettlementFacts context={context} mintUrl={mintUrl} unit={ticker} title="Cash-out settlement" />
        </section>
        <Notice tone="recoverable">The fee reserve is a ceiling. Unused change is recovered only after the mint returns a final response.</Notice>
        {insufficient ? <Notice tone="failed">The maximum debit is larger than your spendable balance.</Notice> : null}
        {!online && <Notice tone="recoverable">Reconnect to the mint before confirming this cash-out.</Notice>}
        {error ? <Notice tone="failed">{error}</Notice> : null}
        <div className="split-actions split-actions--confirm">
          <Button variant="secondary" onClick={() => { setView("invoice"); setQuote(null); setPreparation(null); }}>Cancel</Button>
          <Button icon={ArrowRight} onClick={() => void confirm()} disabled={insufficient || !online}>Confirm cash-out</Button>
        </div>
      </div>
    );
  }

  return (
    <form className="flow-column" onSubmit={(event) => void price(event)} noValidate>
      <div className="intro-copy">
        <Landmark size={29} aria-hidden="true" />
        <h2>Pay an external Fiber invoice</h2>
        <p>Use an invoice for {ticker} from the receiving Fiber wallet. This mint cannot pay its own invoices. Leave room in your balance for the fee reserve.</p>
      </div>
      {!online && <Notice tone="recoverable">Reconnect to the mint to get a quote.</Notice>}
      <QrScanner label="Scan an external Fiber invoice" disabled={busy} onResult={(value) => { setInvoice(value); setError(null); }} />
      <div className="or-divider"><span>or paste</span></div>
      <FormTextarea id="cashout-invoice" label="External Fiber invoice" disabled={busy} value={invoice} placeholder="fibt1... or fibd1..." rows={5} onChange={(value) => { setInvoice(value); setError(null); }} error={error ?? undefined} hint="Getting a quote does not reserve or spend proofs." />
      <Button type="submit" icon={ArrowRight} busy={action === "quote"} disabled={!online}>Review quote</Button>
    </form>
  );
}
