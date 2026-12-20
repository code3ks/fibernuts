import { ccc } from "@ckb-ccc/ccc";
import { checkFundingProfile, dependencyReader, testnet, withWalletLock, type SigningRequest } from "./funding-transaction";
import { FundingWallet, returnPage, WalletError } from "./funding-wallet";
import { check, SignerError, type HostedProfile } from "./profile";

export type Extension = "rei" | "utxoGlobal";

// Ask only for the selected CKB signer. The generic picker also offers other
// chains, download links and providers that cannot sign this funding lock.
function extension(id: Extension) {
  check(id === "rei" || id === "utxoGlobal");
  const signer = id === "rei" ? ccc.Rei.getReiSigners(testnet)[0]?.signer
    : ccc.UtxoGlobal.getUtxoGlobalSigners(testnet).find(s => s.name === "CKB")?.signer;
  if (!(signer instanceof ccc.Rei.ReiSigner || signer instanceof ccc.UtxoGlobal.SignerCkb) ||
      !signer.provider) throw new WalletError("ProviderMissing");
  return signer;
}

export async function nativeDependencies(rpc: string, signal = new AbortController().signal) {
  const known = await testnet.getKnownScript(ccc.KnownScript.Secp256k1Blake160);
  const dep = known.cellDeps[0]?.cellDep;
  check(known.cellDeps.length === 1 && dep?.depType === "depGroup");
  const out_point = { tx_hash: dep.outPoint.txHash, index: ccc.numToHex(dep.outPoint.index) };
  await dependencyReader(rpc, signal).requireDepGroup(out_point);
  return [{ out_point, dep_type: "dep_group" }];
}

export async function nativeFunding(wallet: HostedProfile["wallet"], request: SigningRequest, lock: string) {
  check(/^0x[0-9a-f]{130}$/.test(lock), "UnknownData");
  const message = "0x" + request.challenge;
  try {
    // The recovery byte is part of the CKB lock. Verify the signer against
    // the original account, never a public key supplied with the response.
    const key = ccc.recoverMessageSecp256k1(message, lock);
    check(ccc.hashCkbShort(key) === wallet.args && ccc.verifyMessageSecp256k1(message, lock, key));
  } catch { throw new WalletError("InvalidWalletResponse"); }
  return withWalletLock(request, lock);
}

async function readAccount(signer: ccc.Rei.ReiSigner | ccc.UtxoGlobal.SignerCkb) {
  try {
    const address = await signer.getAddressObj();
    const { codeHash, hashType, args } = address.script;
    const known = await testnet.getKnownScript(ccc.KnownScript.Secp256k1Blake160);
    check(address.prefix === testnet.addressPrefix && codeHash === known.codeHash && hashType === known.hashType &&
      /^0x[0-9a-f]{40}$/.test(args));
    if (!await signer.isConnected()) throw new WalletError("ProviderDisconnected");
    return { address: address.toString(), wallet: { codeHash, hashType, args } };
  } catch (error) {
    if (error instanceof SignerError || error instanceof WalletError) throw error;
    throw new WalletError("ProviderDisconnected");
  }
}

export class NativeWallet extends FundingWallet {
  static async connect(id: Extension) {
    returnPage();
    const signer = extension(id);
    // Both CCC connect helpers can switch networks. Request access without
    // changing the user's network. Rei requests access when reading the address.
    if (signer instanceof ccc.UtxoGlobal.SignerCkb) {
      try { await signer.provider.connect(); }
      catch { throw new WalletError("ProviderDisconnected"); }
    }
    return this.fromSigner(signer);
  }

  static async fromSigner(signer: ccc.Rei.ReiSigner | ccc.UtxoGlobal.SignerCkb) {
    returnPage();
    const { address, wallet } = await readAccount(signer);
    return new NativeWallet({
      signer, address, wallet, witnessSize: 65,
      async accountProof(message, result) {
        const signature = ccc.hexFrom(result);
        check(/^0x[0-9a-f]{130}$/.test(signature));
        const key = ccc.recoverMessageSecp256k1(ccc.messageHashCkbSecp256k1(message), signature);
        check(ccc.hashCkbShort(key) === wallet.args && ccc.verifyMessageCkbSecp256k1(message, signature, key));
        return { signature: signature.slice(2) };
      },
      async connected() {
        if ((await readAccount(signer)).address !== address) throw new WalletError("ProviderDisconnected");
      },
      verifyProfile: (profile, signal) => checkFundingProfile(wallet, profile, nativeDependencies, signal),
      signedFunding: (request, lock) => nativeFunding(wallet, request, lock),
    });
  }
}
