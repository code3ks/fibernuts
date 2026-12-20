import { ChevronRight, Download, Waypoints } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import type { HostedUI } from "../../App";
import { AmountInput, Button, Notice } from "../../components/Primitives";
import { PUBLIC_RUSD_MINT } from "../../lib/mint-profiles";
import { mountWallet } from "../../mount";
import { supportsSetup } from "./config";
import { ConnectWallet, WalletProvider } from "./ConnectWallet";
import { ChannelSetup } from "./controller";
import { FundingDetails } from "./FundingDetails";
import { Payments } from "./Payments";
import { actionLabel, guidance, problemMessage, problems } from "./guidance";
import { afterSigning, exact, nextAction, permitted, ready, type Action, type Progress } from "./progress";
import "./setup.css";

// Scrub any JoyID callback before rendering the wallet or contacting a mint.
const setup = new ChannelSetup();

function useProgress() {
  return useSyncExternalStore(setup.subscribe, setup.read);
}

function Entry({ onOpen }: { onOpen: () => void }) {
  const view = useProgress();
  const online = useAvailability(view);
  return (<>
    <ConnectWallet view={view} online={online} />
    <button className="channel-entry" type="button" onClick={onOpen}>
      <Waypoints size={22} aria-hidden="true" />
      <span><strong>{view.point ? "View Fiber channel" : "Fiber channel setup"}</strong>
        <small>Start or resume on testnet with your own RUSD and CKB</small></span>
      <ChevronRight size={18} aria-hidden="true" />
    </button></>
  );
}

function downloadEnrollment() {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([setup.enrollment()], { type: "application/json" }));
  link.download = "public-enrollment.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function useAvailability(view: Progress) {
  const [tick, refresh] = useState(0);
  useEffect(() => {
    const update = () => refresh(tick => tick + 1);
    const offline = () => { setup.leave(); update(); };
    window.addEventListener("online", update);
    window.addEventListener("offline", offline);
    document.addEventListener("visibilitychange", update);
    const now = Date.now();
    const next = Math.min(...[view.readyUntil, view.expiry, view.intent?.expires, view.payment?.expires]
      .flatMap(t => t && t > now ? [t] : []));
    const timer = Number.isFinite(next) ? window.setTimeout(update, Math.min(next - now + 1, 2_147_483_647)) : undefined;
    return () => {
      clearTimeout(timer);
      window.removeEventListener("online", update);
      window.removeEventListener("offline", offline);
      document.removeEventListener("visibilitychange", update);
    };
  }, [tick, view.expiry, view.intent?.expires, view.payment?.expires, view.readyUntil]);
  return navigator.onLine;
}

function Steps({ view, done }: { view: Progress; done: boolean }) {
  const current = view.another || !view.point ? (view.estimate ? 1 : 0) :
    afterSigning(view.point) ? view.point.stage === "FundingDispatchRecorded" ? 2 : 3 :
    view.point.stage === "AwaitingWalletSignature" ? 2 : 1;
  return (
    <ol className="channel-steps" aria-label="Channel setup">
      {["Wallet", "Review", "Funding", "Channel"].map((title, i) =>
        <li key={title} aria-current={i === current ? "step" : undefined} className={done || i < current ? "complete" : ""}>{title}</li>)}
    </ol>
  );
}

const Screen: HostedUI["Screen"] = ({ context, status, onDone, account }) => {
  const view = useProgress();
  const [amount, setAmount] = useState(() => view.estimate ? exact(view.estimate.amount) : "");
  const heading = useRef<HTMLHeadingElement>(null);
  const online = useAvailability(view);
  const compatible = supportsSetup(PUBLIC_RUSD_MINT, context);
  const now = Date.now();
  const action = nextAction(view, now);
  const done = online && ready(view, now);
  const [title, detail] = guidance(view, action, done);
  const busy = view.busy;
  const problem = view.point?.problem;
  const issue = view.fault ?? (problem?.status === "Recoverable" && problem.reason !== "UnknownOutcome" ? problem.reason : null);
  const pending = afterSigning(view.point) && view.point?.stage !== "FundingDispatchRecorded" && !view.another;
  const needsMint = !view.point || view.another;
  const canStart = !needsMint || status === "online";
  const keyChanged = view.payment && view.payment.mintKey !== view.config?.mintNode;
  const activePayment = view.payment && !view.payment.finished;
  const closing = view.point?.stage === "Closing" || view.point?.stage === "Closed";
  const payments = view.point?.stage === "ChannelReady" || (closing && !view.another &&
    (activePayment || view.payment?.balanced));
  const canObserve = action === "check" && (view.point?.stage === "Closing" ||
    (view.point?.stage === "ChannelReady" && (!view.payment?.prepared || view.payment.balanced)));

  useEffect(() => {
    if (compatible && online && !view.config && !view.unconfigured && !busy && !view.fault) void setup.run(view, "load");
  }, [compatible, online, view, busy]);

  useEffect(() => {
    if (!busy) heading.current?.focus();
  }, [title, busy]);

  const button = (command: Exclude<Action, "connect">, primary = false) => (
    <Button key={command} variant={primary ? "primary" : "secondary"} busy={busy === command}
      disabled={!permitted(view, command, now) || (!online && command !== "disconnect") ||
        (!canStart && !["load", "disconnect", "edit"].includes(command))}
      onClick={event => { if (event.detail <= 1) void setup.run(view, command, amount); }}>{actionLabel(command, view)}</Button>
  );

  if (!compatible) return (
    <div className="flow-column">
      <Notice tone="failed" title="Check the network and asset">{problems.ScopeMismatch}</Notice>
      <Button onClick={onDone}>Return to wallet</Button>
    </div>
  );

  return (
    <div className="flow-column channel-setup">
      <Steps view={view} done={done} />
      <header className="intro-copy">
        <span className="eyebrow">{view.config?.preview ? "Simulated preview · No live funds" : "Private testnet"}</span>
        <h2 tabIndex={-1} ref={heading}>{title}</h2>
        <p>{detail}</p>
      </header>
      {!online ? <Notice tone="recoverable" title="You’re offline">Reconnect here to check your saved setup.</Notice>
        : !canStart && !view.unconfigured && <Notice tone="pending" title="Waiting for the RUSD mint">
          Return to the wallet and check the mint connection before starting a new channel.
        </Notice>}
      {issue && (!activePayment || view.fault || action === "register") &&
        <Notice tone="failed" title={view.config ? "Check before continuing" : "Cannot load this device"}>
        {issue === "Unavailable" && !view.config ? "Ask the operator to check the private setup profile, then retry." : problemMessage(issue, view)}
      </Notice>}
      {keyChanged && payments &&
        <Notice tone="recoverable" title="Channel payments paused">
          Ask the operator to restore the original RUSD mint node in the private profile. Keep your browser data.
        </Notice>}
      {(action === "connect" || view.unconfigured) && <>
        {view.account && !view.account.supportsFunding
          ? <Notice tone="recoverable" title="Use your JoyID main key">This passkey can connect, but channel funding requires the approved main key.</Notice>
          : view.account && !view.unconfigured && <Notice tone="failed" title="Check your wallet">{problems.WalletMismatch}</Notice>}
        <ConnectWallet view={view} online={online} />
      </>}
      {payments && view.config?.mintNode && !keyChanged &&
        <Payments setup={setup} view={view} account={account} ready={done} online={online} />}
      {action === "estimate" && <AmountInput id="channel-amount" label="Channel amount" unit="RUSD"
        value={amount} onChange={setAmount} disabled={!!busy} hint="Use up to eight decimal places." />}
      {pending ? <details className="channel-receipt">
        <summary>View funding details{view.intent && " · " + exact(view.intent.amount) + " RUSD"}</summary>
        <FundingDetails view={view} />
      </details> : (action !== "connect" || view.phase || view.choices?.length === 1) && <FundingDetails view={view} />}
      {view.config && <div className="channel-trust">
        <p><strong>You supply the RUSD and CKB.</strong> Your ecash balance stays separate.
          The mint controls redemption. An online LSP proves neither liquidity nor solvency.</p>
        <p>Your wallet signs the funding transaction. This browser holds your channel key. The LSP cannot restore it.</p>
      </div>}
      {busy ? <Notice tone="processing" title="In progress">Keep this tab open until the step finishes.</Notice>
        : view.point && !view.another && !done && !view.pendingReturn && <p className="channel-saved">
          Progress is saved in this browser. You can return here to check again.
        </p>}
      <div className="channel-actions">
        {action === "register" && view.enrollment &&
          <Button variant="secondary" icon={Download} onClick={downloadEnrollment} disabled={!!busy}>Download public enrollment</Button>}
        {view.unconfigured && <Button variant="secondary" onClick={onDone}>Return to wallet</Button>}
        {done && !activePayment && <Button disabled={view.paying} onClick={onDone}>Return to wallet</Button>}
        {action !== "connect" && (!activePayment || action === "register" || action === "load" || canObserve) &&
          button(action, !done && !view.unconfigured && !activePayment)}
        {action === "propose" && button("edit")}
        {action === "wallet" && view.config?.provider === "joyid" && button("redirect")}
        {action === "renew" && view.attempted && button("resume")}
        {permitted(view, "decline", now) && button("decline")}
        {view.connected && (!afterSigning(view.point) || view.another) && button("disconnect")}
      </div>
    </div>
  );
};

mountWallet({
  Entry, Screen,
  get returning() { return setup.returning; },
  get busy() { return !!setup.snapshot.busy || !!setup.snapshot.paying; },
  leave: () => setup.leave(),
}, ({ children }) => <WalletProvider onAccount={setup.setAccount}>{children}</WalletProvider>);
