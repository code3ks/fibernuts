import { ccc } from "@ckb-ccc/connector-react";
import { Copy, Wallet } from "lucide-react";
import { createContext, useContext, useEffect, useRef, useState, type PropsWithChildren } from "react";
import { Button } from "../../components/Primitives";
import { testnet } from "../funding-transaction";
import { returnPage } from "../funding-wallet";
import { JoyIdWallet } from "../joyid";
import { NativeWallet } from "../native-wallet";
import { walletNames } from "./config";
import { enableDialogKeys } from "./connector-dialog";
import type { ChannelSetup, WalletAccount } from "./controller";
import type { Progress } from "./progress";

// CCC probes the last selected signer on startup. Rei's network check itself
// requests account access, so wait for an explicit choice in this tab.
class Rei extends ccc.Rei.ReiSigner {
  #requested = false;
  override async connect() {
    this.#requested = false;
    try {
      await this.getAddressObj();
      this.#requested = true;
    } catch { throw new Error("Unlock Rei Wallet on CKB testnet and allow access."); }
  }
  override async isConnected() {
    try { return this.#requested && await super.isConnected(); }
    catch { return false; }
  }
  override async disconnect() { this.#requested = false; }
}

class UtxoGlobal extends ccc.UtxoGlobal.SignerCkb {
  #requested = false;
  override async connect() {
    this.#requested = false;
    try {
      await this.provider.connect();
      await this.getAddressObj();
      this.#requested = true;
    } catch { throw new Error("Unlock UTXO Global on CKB testnet and allow access."); }
  }
  override async isConnected() {
    try { return this.#requested && await super.isConnected(); }
    catch { return false; }
  }
  override async disconnect() { this.#requested = false; }
}

class FundingSigners extends ccc.SignersController {
  // CCC refreshes discovery after mount. Preserve an open approval across
  // that refresh and only publish the list once all CKB wallets are present.
  readonly #joyId = JoyIdWallet.signer();
  #rei?: Rei;
  #utxo?: UtxoGlobal;

  override async addRealSigners(context: ccc.SignersControllerRefreshContext) {
    await super.addRealSigners({ ...context, onUpdate() {} });
    context.wallets.sort((a, b) => Number(b.signers[0].signer === this.#joyId) - Number(a.signers[0].signer === this.#joyId));
    context.onUpdate(context.wallets);
  }

  override async addDummySigners() {}

  protected override async addSigner(name: string, icon: string, info: ccc.SignerInfo,
    context: ccc.SignersControllerRefreshContext) {
    const source = info.signer;
    let signer: ccc.Signer;
    if (source instanceof ccc.JoyId.CkbSigner) signer = this.#joyId;
    else if (source instanceof ccc.Rei.ReiSigner && source.provider) {
      if (this.#rei?.provider !== source.provider) this.#rei = new Rei(testnet, source.provider);
      signer = this.#rei;
    } else if (source instanceof ccc.UtxoGlobal.SignerCkb && source.provider) {
      if (this.#utxo?.provider !== source.provider) this.#utxo = new UtxoGlobal(testnet, source.provider);
      signer = this.#utxo;
    } else return;
    await super.addSigner(name, icon, { ...info, signer }, context);
  }
}

async function readAccount(signer: ccc.Signer, disconnect: () => void): Promise<WalletAccount> {
  if (signer instanceof ccc.JoyId.CkbSigner) {
    const address = await signer.getRecommendedAddressObj();
    if (address.prefix !== testnet.addressPrefix || !await signer.isConnected()) throw new Error();
    // A passkey subkey may share an address but lacks the reviewed funding path.
    const identity = JSON.parse(await signer.getIdentity());
    const wallet = identity.keyType === "main_key" ? await JoyIdWallet.fromSigner(signer) : undefined;
    return { provider: "joyid", address: address.toString(), wallet, disconnect };
  }
  if (signer instanceof Rei || signer instanceof UtxoGlobal) {
    const wallet = await NativeWallet.fromSigner(signer);
    return { provider: signer instanceof Rei ? "rei" : "utxoGlobal", address: wallet.address, wallet, disconnect };
  }
  throw new Error();
}

type ConnectionProps = PropsWithChildren<{ onAccount: ChannelSetup["setAccount"] }>;
const ConnectionError = createContext("");

function Connection({ onAccount, children }: ConnectionProps) {
  const { signerInfo, disconnect, isOpen } = ccc.useCcc();
  const signer = signerInfo?.signer;
  const [error, setError] = useState("");
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!signer) return;
    let current = true;
    void readAccount(signer, disconnect).then(account => {
      if (!current) return;
      setError("");
      account.wallet?.onReplaced(() => {
        if (current) {
          onAccount();
          disconnect();
        }
      });
      onAccount(account);
    }).catch(() => {
      if (!current) return;
      disconnect();
      setError("Choose a CKB testnet account and reconnect.");
    });
    return () => { current = false; onAccount(); };
  }, [signer, disconnect, onAccount]);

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
  const [discovery] = useState(() => new FundingSigners());
  return <ccc.Provider name="FiberNuts" icon={location.origin + "/icon-192.png"} hideKhie
    connectorProps={{ role: "dialog", "aria-modal": true, "aria-label": "Connect wallet", tabIndex: -1 }}
    signersController={discovery} defaultClient={testnet}><Connection {...props} /></ccc.Provider>;
}

export function ConnectWallet({ view, online }: { view: Progress; online: boolean }) {
  const { signerInfo, open, isOpen, disconnect } = ccc.useCcc();
  const connectionError = useContext(ConnectionError);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState("");
  const account = view.account;
  function connect() {
    setError("");
    try { returnPage(); open(); }
    catch { setError("Open the wallet on a secure page without a query or fragment."); }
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
    {account ? <>
      <strong>{walletNames[account.provider]} · CKB testnet</strong>
      <code>{account.address}</code>
      <div>
        <Button variant="secondary" icon={Copy} onClick={() => void copyAddress(account.address)}>
          {copied === account.address ? "Copied" : "Copy address"}
        </Button>
        <Button variant="secondary" onClick={() => { setCopied(""); setError(""); disconnect(); }}>Disconnect</Button>
      </div>
    </> : <Button icon={Wallet} disabled={isOpen || !online} busy={!!signerInfo} onClick={connect}>Connect wallet</Button>}
    {issue && <p role="alert">{issue}</p>}
  </section>;
}
