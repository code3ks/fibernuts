import { ccc } from "@ckb-ccc/connector-react";
import { testnet } from "../funding-transaction";
import { returnPage } from "../funding-wallet";
import { JoyIdWallet } from "../joyid";
import { NativeWallet } from "../native-wallet";
import { EvmWallet } from "../evm-wallet";
import { walletNames } from "./config";
import type { WalletAccount } from "./controller";

// CCC probes the last selected signer on startup. For some extensions this
// requests account access. Wait for an explicit selection in this tab.
class AccountSigner extends ccc.Signer {
  #selection?: symbol;
  get selection() { return this.#selection; }
  constructor(readonly source: ccc.Signer) { super(testnet); }
  get type() { return this.source.type; }
  get signType() { return this.source.signType; }
  getInternalAddress() { return this.source.getInternalAddress(); }
  getAddressObjs() { return this.source.getAddressObjs(); }
  getRecommendedAddressObj() { return this.source.getRecommendedAddressObj(); }

  async connect() {
    returnPage();
    const signer = this.source;
    this.#selection = undefined;
    try {
      // Request access without asking an extension to switch networks.
      if (signer instanceof ccc.Rei.ReiSigner) await signer.getAddressObj();
      else if (signer instanceof ccc.UtxoGlobal.SignerCkb) {
        await signer.provider.connect();
        await signer.getAddressObj();
      } else if (signer instanceof ccc.UniSat.Signer) await signer.provider.requestAccounts();
      else if (signer instanceof ccc.UtxoGlobal.SignerBtc) await signer.provider.connect();
      else if (signer instanceof ccc.Xverse.Signer) {
        if (!await signer.isConnected()) await signer.provider.request("wallet_requestPermissions", undefined);
      } else await signer.connect();
      if (!await signer.isConnected()) throw new Error();
      // Discovery can read this account repeatedly for a single picker choice.
      this.#selection = Symbol();
    } catch {
      throw new Error(signer instanceof ccc.JoyId.CkbSigner
        ? "Allow pop-ups and approve the connection in JoyID testnet."
        : "Unlock the wallet, check the selected network and allow account access.");
    }
  }

  async isConnected() {
    try { return !!this.#selection && await this.source.isConnected(); }
    catch { return false; }
  }

  override onReplaced(listener: () => void) {
    return this.source.onReplaced(() => { this.#selection = undefined; listener(); });
  }

  override async disconnect() {
    this.#selection = undefined;
    await this.source.disconnect();
  }
}

export class WalletSigners extends ccc.SignersController {
  readonly #joyId = new AccountSigner(JoyIdWallet.signer());
  readonly #cached = new Map<string, AccountSigner>();

  // Installation links are shown separately from wallets that can connect.
  override async addDummySigners() {}

  override async addRealSigners(context: ccc.SignersControllerRefreshContext) {
    // CCC treats a missing signer in any partial list as a disconnect. Publish
    // the complete pass first, then forward late EIP-6963 announcements.
    const batch: ccc.SignersControllerRefreshContext = { ...context, onUpdate() {} };
    await super.addRealSigners(batch);
    batch.onUpdate = context.onUpdate;
    context.onUpdate(batch.wallets);
  }

  protected override async addSigner(name: string, icon: string, info: ccc.SignerInfo,
    context: ccc.SignersControllerRefreshContext) {
    const source = info.signer;
    if (source instanceof ccc.SignerDummy) return;
    try { if ("provider" in source && !source.provider) return; }
    catch { return; }
    if (name === "JoyID Passkey" && !(source instanceof ccc.JoyId.CkbSigner)) return;
    if (source instanceof ccc.Eip6963.Signer && name === "EVM") {
      if (context.wallets.some(w => w.signers.some(s => s.signer instanceof AccountSigner &&
        s.signer.source instanceof ccc.Eip6963.Signer && s.signer.source.provider === source.provider))) return;
      if ("isMetaMask" in source.provider && source.provider.isMetaMask) name = "MetaMask";
    }
    if (!name || name.length > 80 || context.wallets.some(w => w.name === name &&
        w.signers.some(s => s.name === info.name))) return;

    // Keep a pending approval alive across CCC's post-mount discovery refresh.
    const key = JSON.stringify([name, info.name]);
    let signer = this.#cached.get(key);
    if (source instanceof ccc.JoyId.CkbSigner) signer = this.#joyId;
    else if (!signer || signer.source.constructor !== source.constructor ||
        ("provider" in source && (!("provider" in signer.source) || signer.source.provider !== source.provider))) {
      signer = new AccountSigner(source);
      this.#cached.set(key, signer);
    }
    await super.addSigner(name, icon, { ...info, signer }, {
      ...context, onUpdate: wallets => {
        wallets.sort((a, b) => Number(b.signers[0].signer === this.#joyId) - Number(a.signers[0].signer === this.#joyId));
        context.onUpdate(wallets);
      },
    });
  }
}

export function selectionOf(signer?: ccc.Signer) {
  return signer instanceof AccountSigner ? signer.selection : undefined;
}

export async function readAccount(selected: ccc.Signer, name: string, disconnect: () => void): Promise<WalletAccount> {
  if (!(selected instanceof AccountSigner) || !selected.selection || !await selected.isConnected()) throw new Error();
  const signer = selected.source;
  const address = await selected.getRecommendedAddressObj();
  if (address.prefix !== testnet.addressPrefix) throw new Error();
  const account = { selection: selected.selection, address: address.toString(), disconnect };
  if (signer instanceof ccc.JoyId.CkbSigner) {
    const identity = JSON.parse(await signer.getIdentity());
    const wallet = identity.keyType === "main_key" ? await JoyIdWallet.fromSigner(signer) : undefined;
    return { ...account, provider: "joyid", name: walletNames.joyid, wallet };
  }
  if (signer instanceof ccc.Rei.ReiSigner || signer instanceof ccc.UtxoGlobal.SignerCkb) {
    const provider = signer instanceof ccc.Rei.ReiSigner ? "rei" : "utxoGlobal";
    const wallet = await NativeWallet.fromSigner(signer);
    if (account.address !== wallet.address) throw new Error();
    return { ...account, provider, name: walletNames[provider], wallet };
  }
  if (signer instanceof ccc.SignerEvm) {
    const wallet = await EvmWallet.fromSigner(signer);
    if (account.address !== wallet.address) throw new Error();
    return { ...account, provider: "evm", name, wallet };
  }
  // Other CCC wallets can control CKB addresses through different lock scripts.
  // No funding capability is granted from a provider's name or its address.
  return { ...account, name };
}
