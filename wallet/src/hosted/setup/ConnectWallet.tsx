import { ccc } from "@ckb-ccc/connector-react";
import { Copy, Wallet } from "lucide-react";
import { createContext, useContext, useEffect, useRef, useState, type PropsWithChildren } from "react";
import { Button } from "../../components/Primitives";
import { testnet } from "../funding-transaction";
import { returnPage } from "../funding-wallet";
import { readAccount, selectionOf, WalletSigners } from "./wallet-signers";
import { enableDialogKeys } from "./connector-dialog";
import type { ChannelSetup } from "./controller";
import type { Progress } from "./progress";

type ConnectionProps = PropsWithChildren<{ onAccount: ChannelSetup["setAccount"] }>;
const ConnectionError = createContext("");

function Connection({ onAccount, children }: ConnectionProps) {
  const { signerInfo, wallet, disconnect, isOpen } = ccc.useCcc();
  const signer = signerInfo?.signer;
  const selection = selectionOf(signer);
  const [error, setError] = useState("");
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!signer || !wallet) return;
    let current = true;
    const stop = signer.onReplaced(() => {
      if (current) {
        current = false;
        onAccount();
        disconnect();
      }
    });
    void readAccount(signer, wallet.name, disconnect).then(account => {
      if (!current) return;
      setError("");
      onAccount(account);
    }).catch(() => {
      if (!current) return;
      disconnect();
      setError("Choose a CKB testnet account and reconnect.");
    });
    return () => { current = false; stop(); onAccount(); };
  }, [signer, selection, wallet, disconnect, onAccount]);

  useEffect(() => {
    const modal = document.querySelector<ccc.WebComponentConnector>("ccc-connector");
    const app = content.current;
    if (!isOpen || !modal || !app) return;
    setError("");
    const previous = document.activeElement;
    app.inert = true;
    modal.focus();
    const releaseKeys = enableDialogKeys(modal);
    return () => {
      releaseKeys();
      app.inert = false;
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, [isOpen]);

  return <ConnectionError.Provider value={error}>
    <div ref={content} style={{ display: "contents" }}>{children}</div>
  </ConnectionError.Provider>;
}

export function WalletProvider(props: ConnectionProps) {
  const [discovery] = useState(() => new WalletSigners());
  return <ccc.Provider name="FiberNuts" icon={location.origin + "/icon-192.png"} hideKhie
    connectorProps={{ role: "dialog", "aria-modal": true, "aria-label": "Connect wallet", tabIndex: -1 }}
    signersController={discovery} defaultClient={testnet}><Connection {...props} /></ccc.Provider>;
}

export function ConnectWallet({ view, online, compact }: { view: Progress; online: boolean; compact?: boolean }) {
  const { signerInfo, open, isOpen, disconnect } = ccc.useCcc();
  const connectionError = useContext(ConnectionError);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState("");
  const account = view.account;
  const disabled = isOpen || !online || !!view.busy || !!view.paying || view.pendingReturn;
  function connect() {
    setError("");
    setCopied("");
    try {
      returnPage();
      open();
    }
    catch { setError("Open the wallet on a secure page."); }
  }
  async function copyAddress(address: string) {
    try {
      await navigator.clipboard.writeText(address);
      setCopied(address);
      setError("");
    } catch { setError("Select the address above to copy it manually."); }
  }
  const issue = error || connectionError;
  return <section className="ckb-account" aria-label="CKB testnet wallet">
    {account && !compact && <>
      <strong>{account.name} · CKB testnet</strong>
      <code>{account.address}</code>
      <div>
        <Button variant="secondary" icon={Copy} onClick={() => void copyAddress(account.address)}>
          {copied === account.address ? "Copied" : "Copy address"}
        </Button>
        <Button variant="secondary" disabled={!!view.busy || !!view.paying} onClick={() => { setCopied(""); setError(""); disconnect(); }}>Disconnect</Button>
      </div>
    </>}
    <Button icon={Wallet} variant={account || compact ? "secondary" : "primary"} disabled={disabled}
      locked={online && (view.paying === "auto" || view.busy === "check")}
      busy={!account && !!signerInfo} onClick={connect}>{account ? "Switch wallet" : "Connect wallet"}</Button>
    {issue && <p role="alert">{issue}</p>}
  </section>;
}
