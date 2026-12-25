import { CheckCircle2, ExternalLink, Plus, RefreshCw, RotateCcw } from "lucide-react";
import { useEffect, useMemo, useState, type FormEvent } from "react";

import { MintProgress } from "../components/MintProgress";
import { AmountInput, Button, Notice, ProgressSteps, QrPanel, QuickAmounts, StatusBadge } from "../components/Primitives";
import { usePendingAction } from "../components/usePendingAction";
import { safeErrorMessage } from "../domain/errors";
import { addPaymentObserved, type AddCashOperation, type WalletOperation } from "../domain/operations";
import { fmt, parseAmount, type MintProfile } from "../lib/wallet";

export type InvoiceRequest =
  | { state: "creating"; amount: number }
  | { state: "ready"; operationId: string }
  | { state: "failed"; amount: number; message: string };

export function AddCashScreen({
  ticker,
  mintName,
  mintRange,
  testHubUrl,
  online,
  operations,
  checking,
  invoice,
  onClear,
  onRequest,
  onRefresh,
  onDone,
}: {
  ticker: string;
  mintName: string;
  mintRange?: MintProfile["mintRange"];
  testHubUrl?: string;
  online: boolean;
  operations: WalletOperation[];
  checking: ReadonlySet<string>;
  invoice?: InvoiceRequest;
  onClear: () => void;
  onRequest: (amount: number) => Promise<void>;
  onRefresh: (operation: AddCashOperation) => Promise<void>;
  onDone: () => void;
}) {
  const quickAmounts = ticker === "SUSD" ? ["0.50", "1.00", "2.50", "5.00"] : ["5.00", "10.00", "25.00", "50.00"];
  const [amount, setAmount] = useState(() => invoice && invoice.state !== "ready"
    ? fmt(invoice.amount) : testHubUrl ? "2.50" : quickAmounts[1]);
  const operationId = invoice?.state === "ready" ? invoice.operationId : undefined;
  const [action, run] = usePendingAction<"refresh">();
  const creating = invoice?.state === "creating";
  const busy = creating || !!action;
  const [error, setError] = useState<string | null>(null);
  const operation = useMemo(
    () => operations.find((item): item is AddCashOperation => item.kind === "add" && item.id === operationId),
    [operationId, operations],
  );
  useEffect(() => {
    if (operation && !operation.error) setError(null);
  }, [operation]);

  const changeAmount = (value: string) => {
    if (invoice?.state === "failed") onClear();
    setAmount(value);
    setError(null);
  };

  const request = (event: FormEvent) => {
    event.preventDefault();
    if (busy || !online) return;
    const parsed = parseAmount(amount);
    if (parsed === null) {
      setError("Enter an amount with no more than two decimal places.");
      return;
    }
    setError(null);
    void onRequest(parsed);
  };

  const refresh = async () => {
    if (!operation || busy || !online || checking.has(operation.id)) return;
    setError(null);
    try {
      await run("refresh", () => onRefresh(operation));
    } catch (reason) {
      setError(safeErrorMessage(reason, "The quote could not be checked."));
    }
  };

  const restart = () => {
    onClear();
    setError(null);
  };

  if (operation) {
    const settled = operation.state === "settled";
    const failed = operation.state === "failed" || operation.state === "expired";
    const observed = addPaymentObserved(operation);
    const awaiting = operation.state === "awaiting_payment" && !observed;
    const heading = settled ? "Cash added" : operation.state === "expired" ? "Invoice expired" : failed ? "Cash not added"
      : observed ? "Issuing ecash" : awaiting ? "Pay from a Fiber wallet" : "Checking invoice status";
    return (
      <div className="flow-column flow-enter">
        <section className="invoice-ticket">
          <div className="invoice-ticket__heading">
            <div>
              <span className="eyebrow">Fiber invoice</span>
              <h2>{heading}</h2>
            </div>
            <StatusBadge tone={settled ? "settled" : failed ? "failed" : operation.state === "recoverable" ? "recoverable" : "pending"}>
              {settled ? "Settled" : failed ? "Stopped" : operation.state === "recoverable" ? "Recoverable" : observed ? "Processing" : "Waiting"}
            </StatusBadge>
          </div>
          <div className="invoice-ticket__amount"><strong>{fmt(operation.amount)}</strong><span>{ticker}</span></div>
          {awaiting ? <QrPanel value={operation.invoice} label="Fiber invoice" size={196} /> : null}
        </section>
        {testHubUrl && awaiting ? (
          <Notice
            title="Need test SUSD?"
            action={
              <a className="button button--secondary" href={testHubUrl} target="_blank" rel="noopener noreferrer">
                Open Sapa USD hub <ExternalLink size={16} aria-hidden="true" />
              </a>
            }
          >
            Copy the invoice into <strong>Test Receive</strong> on the hub. Choose <strong>Pay test invoice</strong> once,
            then return here to follow the payment.
          </Notice>
        ) : null}
        {settled ? (
          <Notice tone="settled">The balance changed only after the new proofs were issued and stored.</Notice>
        ) : failed ? (
          <Notice tone="failed">No ecash was added. Create a new invoice to try again.</Notice>
        ) : (
          <MintProgress operation={operation} online={online}>
            {observed ? "Payment received. Waiting for ecash. Do not pay again."
              : awaiting ? "Pay this invoice once. You can check the result later in Activity."
              : "The payment status is uncertain. Keep this invoice in Activity and do not pay again."}
          </MintProgress>
        )}
        {error && !settled && !failed ? <Notice tone="recoverable">{error}</Notice> : null}
        <div className="split-actions">
          {settled || failed ? (
            <Button variant="secondary" icon={RotateCcw} onClick={restart}>Add more</Button>
          ) : (
            <Button variant="secondary" icon={RefreshCw} busy={action === "refresh"} locked={online && checking.has(operation.id)}
              disabled={!online} onClick={() => void refresh()}>Check now</Button>
          )}
          <Button icon={settled ? CheckCircle2 : undefined} onClick={onDone}>{settled ? "Done" : "Return to wallet"}</Button>
        </div>
        <ProgressSteps
          steps={[
            { label: "Invoice created", detail: `${mintName} created a Fiber invoice.`, state: "done" },
            { label: "Fiber payment", detail: observed ? "The mint observed payment." : failed ? "Payment was not confirmed." : "Waiting for payment to reach the mint.", state: failed ? "failed" : observed ? "done" : "active" },
            { label: "Ecash issued", detail: settled ? "Fresh proofs are in your balance." : "The mint issues proofs after payment settles.", state: settled ? "done" : failed ? "failed" : observed ? "active" : "todo" },
          ]}
        />
      </div>
    );
  }

  return (
    <form className="flow-column" onSubmit={request} noValidate>
      <div className="intro-copy">
        <h2>Turn a Fiber payment into ecash</h2>
        <p>{testHubUrl
          ? "Pay with a Pudge SUSD wallet or use the Sapa USD test hub on the next screen. A direct channel to FiberNuts is optional."
          : `${mintName} issues fresh ${ticker} proofs only after its Fiber invoice is paid.`}</p>
      </div>
      {!online ? <Notice tone="recoverable">The mint must be reachable to create an invoice.</Notice> : null}
      <AmountInput
        id="add-amount" label="Amount to add" value={amount} unit={ticker}
        hint={mintRange ? `This mint accepts ${fmt(mintRange.min)} to ${fmt(mintRange.max)} ${ticker} per invoice.` : undefined}
        onChange={changeAmount} error={error ?? (invoice?.state === "failed" ? invoice.message : undefined)} disabled={busy}
      />
      <QuickAmounts values={quickAmounts} disabled={busy} onSelect={changeAmount} />
      <Notice tone="neutral">The mint controls issuance and redemption. Its unit label is not independent proof of the backing asset or reserves.</Notice>
      <Button type="submit" icon={Plus} busy={creating} disabled={!online}>Create Fiber invoice</Button>
    </form>
  );
}
