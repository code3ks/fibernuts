import { ccc } from "@ckb-ccc/ccc";
import { script } from "./chain";
import { checkFundingProfile, dependencyReader, testnet, withWalletLock, type SigningRequest } from "./funding-transaction";
import { FundingWallet, returnPage, WalletError } from "./funding-wallet";
import { nativeDependencies } from "./native-wallet";
import { check, type HostedProfile } from "./profile";

export async function omniDependencies(rpc: string, signal = new AbortController().signal) {
  const known = await testnet.getKnownScript(ccc.KnownScript.OmniLock);
  const code = known.cellDeps[1];
  check(known.cellDeps.length === 2 && known.cellDeps[0].cellDep.depType === "depGroup" &&
    code?.cellDep.depType === "code" && code.type);
  const [secp, omni] = await Promise.all([
    nativeDependencies(rpc, signal), dependencyReader(rpc, signal).codeDependencies([script(code.type)]),
  ]);
  return [...secp, ...omni];
}

// CCC's current OmniLock EVM identity (0x12) signs a labelled message.
// The witness contains one 65-byte signature and no other optional fields.
export async function omniFunding(wallet: HostedProfile["wallet"], request: SigningRequest, lock: string) {
  const header = "0x5500000010000000550000005500000041000000";
  check(/^0x12[0-9a-f]{40}00$/.test(wallet.args) && lock.startsWith(header));
  const signature = "0x" + lock.slice(header.length);
  try {
    check(/^0x[0-9a-f]{128}0[01]$/.test(signature) &&
      ccc.verifyMessageEvmPersonal("CKB transaction: 0x" + request.challenge, signature, "0x" + wallet.args.slice(4, -2)));
  } catch { throw new WalletError("InvalidWalletResponse"); }
  return withWalletLock(request, lock);
}

export class EvmWallet extends FundingWallet {
  static async fromSigner(signer: ccc.SignerEvm) {
    returnPage();
    const address = await signer.getRecommendedAddressObj();
    const { codeHash, hashType, args } = address.script;
    const account = ccc.hexFrom(await signer.getEvmAccount());
    const known = await testnet.getKnownScript(ccc.KnownScript.OmniLock);
    check(address.prefix === testnet.addressPrefix && known.codeHash === codeHash && known.hashType === hashType &&
      /^0x[0-9a-f]{40}$/.test(account) && args === "0x12" + account.slice(2) + "00");
    const wallet = { codeHash, hashType, args };
    return new EvmWallet({
      signer, address: address.toString(), wallet, witnessSize: 85,
      async connected() {
        if (!await signer.isConnected() || ccc.hexFrom(await signer.getEvmAccount()) !== account) {
          throw new WalletError("ProviderDisconnected");
        }
      },
      async accountProof(message, raw) {
        const signature = ccc.hexFrom(raw);
        check(/^0x[0-9a-f]{128}(00|01|1b|1c)$/.test(signature) &&
          ccc.verifyMessageEvmPersonal(message, signature, account));
        return { signature: signature.slice(2) };
      },
      verifyProfile: (profile, signal) => checkFundingProfile(wallet, profile, omniDependencies, signal),
      signedFunding: (request, lock) => omniFunding(wallet, request, lock),
    });
  }
}
