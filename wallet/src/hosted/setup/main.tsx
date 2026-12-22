import { ChevronRight, Waypoints } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import type { HostedUI } from "../../App";
import { AmountInput, Button, Notice } from "../../components/Primitives";
import { usePendingAction } from "../../components/usePendingAction";
import { PUBLIC_RUSD_MINT } from "../../lib/mint-profiles";
import { mountWallet } from "../../mount";
import { supportsSetup } from "./config";
import { OnChainBalance } from "./OnChainBalance";
import { RouteCapacity } from "./RouteCapacity";
import { ConnectWallet, WalletProvider } from "./ConnectWallet";
import { ChannelSetup } from "./controller";
import { FundingDetails } from "./FundingDetails";
import { ExitDetails } from "./ExitDetails";
import { Payments } from "./Payments";
import { actionLabel, guidance, problemMessage, problems } from "./guidance";
import { afterSigning, exact, nextAction, permitted, ready, watchingChannel, type Action, type Progress } from "./progress";
import "./setup.css";

// Scrub any JoyID callback before rendering the wallet or contacting a mint.
const setup = new ChannelSetup();

function useProgress() {
  return useSyncExternalStore(setup.subscribe, setup.read);
}

function Entry({ onOpen }: { onOpen: () => void }) {
  const view = useProgress();
  const online = useAvailability(view);
  const last = useRef(view.account);
  useEffect(() => {
    const connected = !last.current && !!view.account;
    last.current = view.account;
    if (connected) onOpen();
  }, [view.account, onOpen]);
  return (<>
    <ConnectWallet view={view} online={online} />
    <button className="channel-entry" type="button" onClick={onOpen}>
      <Waypoints size={22} aria-hidden="true" />
      <span><strong>{view.point ? "View Fiber channel" : "Fiber channel setup"}</strong>
        <small>{view.account || view.point ? "Start or resume on testnet with your own RUSD and CKB"
          : "Connect to sign in. You’ll review costs before funding."}</small></span>
      <ChevronRight size={18} aria-hidden="true" />
    </button></>
  );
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
    const next = Math.min(...[view.signInUntil, view.readyUntil, view.expiry, view.intent?.expires, view.payment?.expires,
      view.exit && "expires_at_ms" in view.exit ? view.exit.expires_at_ms : undefined]
      .flatMap(t => t && t > now ? [t] : []));
    const timer = Number.isFinite(next) ? window.setTimeout(update, Math.min(next - now + 1, 2_147_483_647)) : undefined;
    return () => {
      clearTimeout(timer);
      window.removeEventListener("online", update);
      window.removeEventListener("offline", offline);
      document.removeEventListener("visibilitychange", update);
    };
  }, [tick, view.signInUntil, view.expiry, view.intent?.expires, view.payment?.expires, view.readyUntil, view.exit]);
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
  const [draft, setDraft] = useState(() => ({ address: view.config?.address, amount: view.estimate ? exact(view.estimate.amount) : "" }));
  const amount = draft.address === view.config?.address ? draft.amount : "";
  const heading = useRef<HTMLHeadingElement>(null);
  const focusedStep = useRef<string>();
  const [manualCheck, runCheck] = usePendingAction<"check">();
  const online = useAvailability(view);
  const compatible = supportsSetup(PUBLIC_RUSD_MINT, context);
  const now = Date.now();
  const action = nextAction(view, now);
  const done = online && ready(view, now);
  const watching = online && compatible && watchingChannel(view, now);
  const [title, detail] = guidance(view, action, done);
  const busy = view.busy;
  const problem = view.point?.problem;
  const issue = view.fault ?? (problem?.status === "Recoverable" && problem.reason !== "UnknownOutcome" ? problem.reason : null);
  const pending = afterSigning(view.point) && view.point?.stage !== "FundingDispatchRecorded" && !view.another;
  const choosing = action === "connect" || action === "signIn" || action === "load";
  const rejected = action === "another" && (problem?.reason === "OpeningRejected" ||
    (problem?.reason === "FundingAborted" && view.point?.stage === "FundingDispatchRecorded"));
  const needsMint = !view.point || view.another;
  const canStart = !needsMint || status === "online";
  const signInOnConnect = action === "signIn" && view.signInOnConnect && !view.fault;
  const preparing = busy === "load" || busy === "signIn" || (action === "load" && !view.config && !view.fault);
  const keyChanged = view.payment && view.payment.mintKey !== view.config?.mintNode;
  const activePayment = view.payment && !view.payment.finished;
  const closing = view.point?.stage === "Closing" || view.point?.stage === "Closed";
  const payments = view.point?.stage === "ChannelReady" || (closing && !view.another &&
    (activePayment || view.payment?.balanced));
  const canObserve = action === "check" && (view.point?.stage === "Closing" ||
    (view.point?.stage === "ChannelReady" && (!view.payment?.prepared || view.payment.balanced)));

  useEffect(() => {
    if (!compatible || !online || busy || view.fault) return;
    if (action === "load" && !view.config) void setup.run(view, "load");
    if (signInOnConnect && canStart) void setup.run(view, "signIn");
  }, [compatible, online, view, busy, action, signInOnConnect, canStart]);

  useEffect(() => {
    if (busy || activePayment || focusedStep.current === title) return;
    focusedStep.current = title;
    if (!watching) heading.current?.focus({ preventScroll: true });
  }, [title, busy, activePayment, watching]);

  useEffect(() => {
    if (!online || !compatible || busy || view.fault || !view.fundingCheckAt ||
        (action !== "review" && action !== "wallet")) return;
    // Recheck once. The timer cannot cancel an opening, sign or submit.
    const timer = window.setTimeout(() => void setup.run(view, "check"),
      Math.max(0, view.fundingCheckAt - Date.now() + 1500));
    return () => clearTimeout(timer);
  }, [view, online, compatible, action, busy]);

  useEffect(() => {
    if (!watching || busy) return;
    const check = () => {
      if (document.visibilityState === "visible") void setup.run(view, "check");
    };
    const timer = window.setTimeout(check, view.point?.stage === "ChannelReady" && !view.point.problem ? 500 : 10_000);
    document.addEventListener("visibilitychange", check);
    return () => {
      document.removeEventListener("visibilitychange", check);
      clearTimeout(timer);
    };
  }, [view, watching, busy]);

  const button = (command: Exclude<Action, "connect">, primary = false) => (
    <Button key={command} variant={primary ? "primary" : "secondary"}
      busy={busy === command && (command !== "check" || !!manualCheck)}
      disabled={!permitted(view, command, now) || (!online && command !== "disconnect") ||
        (!canStart && !["load", "disconnect", "edit"].includes(command))}
      onClick={event => {
        if (event.detail > 1) return;
        if (command === "check") {
          void runCheck("check", () => setup.run(view, command));
        } else void setup.run(view, command, amount);
      }}>{actionLabel(command, view)}</Button>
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
        <span className="eyebrow">{view.config?.preview ? "Simulated preview · No live funds" : "CKB testnet · RUSD"}</span>
        <h2 tabIndex={-1} ref={heading}>{title}</h2>
        <p>{detail}</p>
      </header>
      {!online ? <Notice tone="recoverable" title="You’re offline">{activePayment && view.payment?.prepared
        ? "Your transfer is saved on this device." : "Reconnect here to check your saved setup."}</Notice>
        : !canStart && <Notice tone="pending" title="Waiting for the RUSD mint">
          Return to the wallet and check the mint connection before starting a new channel.
        </Notice>}
      {watching ? <Notice tone="processing" title="Checking automatically">
        This step is saved. Keep the tab open for updates, or return here to check later.
      </Notice> : online && busy && <Notice tone="processing" title="In progress">
        {(busy === "propose" || busy === "resume") && "Fiber is preparing the same proposal. This can take a minute. "}
        Keep this tab open until the step finishes.</Notice>}
      {issue && (!activePayment || view.fault || action === "register") &&
        <Notice tone="recoverable" title={view.config ? "Check before continuing" : "Cannot load this device"}>
        {problemMessage(issue, view)}
      </Notice>}
      {keyChanged && payments &&
        <Notice tone="recoverable" title="Channel payments paused">
          The RUSD mint node has changed. Keep your browser data and retry when the original route is available.
        </Notice>}
      {choosing && (action !== "load" || view.account || view.fault) && <>
        {view.account && !view.account.supportsFunding
          ? <Notice tone="recoverable" title={view.account.provider === "joyid" ? "Use your JoyID main key" : "Choose a funding wallet"}>
            This account can connect. To sign for an RUSD channel, choose a JoyID main passkey, a native CKB wallet or an EVM wallet such as MetaMask.
          </Notice>
          : view.account && view.config && !view.connected && <Notice tone="failed" title="Check your wallet">{problems.WalletMismatch}</Notice>}
        <ConnectWallet view={view} online={online} />
      </>}
      {action === "connect" && !view.account && !!view.saved?.length &&
        <section className="channel-saved-accounts" aria-label="Saved accounts">
          <h3>Saved accounts</h3>
          <p>Each account has its own channel. Switching accounts keeps your RUSD ecash in this browser.</p>
          {view.saved.map(({ profile, address }) => (
            <Button key={profile} variant="secondary" icon={Waypoints} disabled={!!busy || !online}
              onClick={() => setup.openSaved(profile)}>{address.slice(0, 12)}…{address.slice(-12)}</Button>
          ))}
        </section>}
      {view.config && (pending || (action === "connect" && !view.account)) && <p className="channel-saved">
        Channel account · {view.config.address.slice(0, 12)}…{view.config.address.slice(-12)}
      </p>}
      {view.exit && <ExitDetails view={view} />}
      {payments && !view.exit && view.config?.mintNode && !keyChanged &&
        <Payments key={view.config.address} setup={setup} view={view} account={account} ready={done} online={online} />}
      {online && view.account && ["estimate", "connect"].includes(action) && <OnChainBalance address={view.account.address} />}
      {online && view.config?.mintNode && !activePayment && !view.exit && (action === "estimate" || view.point?.stage === "ChannelReady") &&
        <RouteCapacity origin={view.config.profile.funding!.monitor!} revision={view.point?.revision} />}
      {action === "estimate" && <AmountInput id="channel-amount" label="Channel amount" unit="RUSD"
        value={amount} onChange={amount => setDraft({ address: view.config?.address, amount })} disabled={!!busy}
        hint="Use up to eight decimal places." />}
      {pending ? <details className="channel-receipt">
        <summary>View funding details{view.intent && " · " + exact(view.intent.amount) + " RUSD"}</summary>
        <FundingDetails view={view} />
      </details> : !choosing && !rejected && <FundingDetails view={view} />}
      {action === "signIn" && <p className="channel-saved">Your channel key stays in this browser. Keep its data. You’ll see the amount and fees before funding.</p>}
      {view.config && !choosing && !rejected && <div className="channel-trust">
        <p><strong>You supply the RUSD and CKB.</strong> Your ecash balance stays separate.
          The mint controls redemption. An online LSP proves neither liquidity nor solvency.</p>
        <p>Your wallet signs the funding transaction. This browser holds your channel key. The LSP cannot restore it.</p>
      </div>}
      {!busy && !watching && view.point && !rejected && !activePayment && !view.paying && !view.another && !done && !view.pendingReturn && <p className="channel-saved">
          Progress is saved in this browser. You can return here to check again.
        </p>}
      <div className="channel-actions">
        {done && !activePayment && <Button disabled={!!view.paying} onClick={onDone}>Return to wallet</Button>}
        {busy && busy !== "check" && !preparing && busy !== "disconnect" ? button(busy, true) :
          action !== "connect" && !preparing && !signInOnConnect &&
          (!activePayment || action === "register" || action === "load" || canObserve) &&
          button(action, !done && !activePayment)}
        {action === "propose" && busy !== "edit" && button("edit")}
        {permitted(view, "reviewClose", now) && button("reviewClose")}
        {view.point?.stage === "Closing" && permitted(view, "reviewPayout", now) && button("reviewPayout")}
        {view.exit && busy !== "cancelExit" && button("cancelExit")}
        {action === "wallet" && view.config?.provider === "joyid" && busy !== "redirect" && button("redirect")}
        {action === "renew" && view.attempted && busy !== "resume" && button("resume")}
        {permitted(view, "decline", now) && button("decline")}
        {!choosing && !view.pendingReturn && !view.exit && <ConnectWallet view={view} online={online} compact />}
        {!view.account && (view.config || view.fault === "Busy") && !setup.returning && !view.exit &&
          <Button variant="secondary" disabled={!!busy || !!view.paying || !online} onClick={() => setup.openSaved()}>Saved accounts</Button>}
        {view.connected && action !== "signIn" && action !== "load" && (!afterSigning(view.point) || view.another) && button("disconnect")}
      </div>
    </div>
  );
};

mountWallet({
  Entry, Screen,
  get returning() { return setup.returning; },
  subscribe: setup.subscribe,
  busy: () => !!setup.snapshot.busy || !!setup.snapshot.paying,
  openTransfer: profile => setup.openSaved(profile),
  leave: () => setup.leave(),
}, ({ children }) => <WalletProvider onAccount={setup.setAccount}>{children}</WalletProvider>);
