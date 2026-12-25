import { ArrowDownLeft, ArrowUpRight, Landmark, Plus, RefreshCw, WalletCards } from "lucide-react";
import type { ReactNode } from "react";

import type { AppScreen } from "../domain/navigation";
import { operationNeedsAttention, type WalletOperation } from "../domain/operations";
import { fmt } from "../lib/wallet";
import type { MintConnectionStatus } from "../components/AppShell";
import { OperationList } from "../components/OperationList";
import { Button, Notice } from "../components/Primitives";

export function HomeScreen({
  balance,
  ticker,
  mintName,
  mintSwitcher,
  channelSetup,
  status,
  connectionError,
  operations,
  onNavigate,
  onOpenOperation,
  onRetry,
}: {
  balance: number | null;
  ticker: string;
  mintName: string;
  mintSwitcher: ReactNode;
  channelSetup?: ReactNode;
  status: MintConnectionStatus;
  connectionError?: string | null;
  operations: WalletOperation[];
  onNavigate: (screen: AppScreen) => void;
  onOpenOperation: (operation: WalletOperation) => void;
  onRetry: () => void;
}) {
  const attention = operations.filter(operationNeedsAttention);
  const recent = operations.slice(0, 3);

  return (
    <div className="home-layout">
      <div className="home-layout__primary">
        {mintSwitcher}
        {status === "offline" || status === "incompatible" ? (
          <Notice
            tone="recoverable"
            title={status === "incompatible" ? "This mint is not compatible" : "Cannot reach the mint"}
            action={
              <Button variant="secondary" icon={RefreshCw} disabled={!navigator.onLine} onClick={onRetry}>
                Check again
              </Button>
            }
          >
            <p>
              Stored proofs remain in this browser. Adding cash, cashing out, and settling incoming payments
              {status === "incompatible" ? " require a mint that advertises Fiber for this unit." : " must wait until the mint responds."}
            </p>
            {connectionError ? <p className="notice__technical">{connectionError}</p> : null}
          </Notice>
        ) : null}

        <section className="balance-receipt" aria-labelledby="balance-heading">
          <div className="balance-receipt__pattern" aria-hidden="true" />
          <div className="balance-receipt__heading">
            <span id="balance-heading">{ticker} ecash - stored in this browser</span>
            <WalletCards size={23} aria-hidden="true" />
          </div>
          <div className="balance-receipt__amount">
            <strong>{balance === null ? "—" : fmt(balance)}</strong>
            <span>{ticker}</span>
          </div>
          {balance === null && <p className="balance-receipt__units">Waiting for the mint to confirm the unit.</p>}
          <div className="balance-receipt__issuer">
            <p>
              Issued by <strong>{mintName}</strong>
            </p>
            <button type="button" onClick={() => onNavigate("mint")}>
              Mint details
            </button>
          </div>
        </section>

        {balance === 0 ? (
          <div className="invoice-action">
            <Button icon={Plus} aria-describedby="invoice-hint" onClick={() => onNavigate("add")} disabled={status !== "online"}>
              Add cash
            </Button>
            <p className="field__hint" id="invoice-hint">Pay a Fiber invoice from another wallet to receive {ticker} ecash.</p>
          </div>
        ) : (
          <div className="wallet-actions">
            <button type="button" className="wallet-action wallet-action--pay" onClick={() => onNavigate("pay")}>
              <ArrowUpRight size={22} aria-hidden="true" />
              <span>Pay</span>
            </button>
            <button type="button" className="wallet-action wallet-action--request" onClick={() => onNavigate("request")}>
              <ArrowDownLeft size={22} aria-hidden="true" />
              <span>Request</span>
            </button>
            <Button variant="secondary" icon={Plus} aria-describedby={channelSetup ? "invoice-hint" : undefined}
              onClick={() => onNavigate("add")} disabled={status !== "online"}>
              Add cash
            </Button>
            <Button variant="secondary" icon={Landmark} aria-describedby={channelSetup ? "invoice-hint" : undefined}
              onClick={() => onNavigate("cashout")} disabled={status !== "online"}>
              Cash out
            </Button>
            {channelSetup && <p className="field__hint" id="invoice-hint">Add cash and Cash out use an external Fiber invoice.</p>}
          </div>
        )}

        {attention.length > 0 ? (
          <section className="home-section">
            <div className="section-heading">
              <div>
                <span className="eyebrow">Needs attention</span>
                <h2>Unresolved money</h2>
              </div>
              <span className="count-badge">{attention.length}</span>
            </div>
            <OperationList operations={attention} onOpen={onOpenOperation} compact />
          </section>
        ) : null}
        {channelSetup}
      </div>

      <aside className="home-layout__activity">
        <section className="home-section">
          <div className="section-heading">
            <div>
              <span className="eyebrow">Recent</span>
              <h2>Activity</h2>
            </div>
            {recent.length > 0 ? (
              <button type="button" className="text-button" onClick={() => onNavigate("activity")}>
                All activity
              </button>
            ) : null}
          </div>
          {recent.length > 0 ? (
            <OperationList operations={recent} onOpen={onOpenOperation} compact />
          ) : (
            <div className="empty-activity">
              <WalletCards size={26} aria-hidden="true" />
              <strong>Nothing has moved yet</strong>
              <p>Added cash, payments, and cash-outs will appear here with their current state.</p>
            </div>
          )}
        </section>

        <div className="trust-note">
          <strong>The mint controls redemption.</strong>
          <span>Keep this browser’s data. Clearing it can permanently erase your ecash.</span>
        </div>
      </aside>
    </div>
  );
}
