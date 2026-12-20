import { ccc } from "@ckb-ccc/ccc";
import type { SettlementContext } from "../../domain/settlement-context";
import { PUBLIC_RUSD_MINT } from "../../lib/mint-profiles";
import { matches, script } from "../chain";
import type { ProtectionMonitor } from "../channel";
import { testnet } from "../funding-transaction";
import { bindProfile, check, randomId, RUSD, SignerError, type HostedProfile } from "../profile";
import { readJson } from "../transport";
import { provider, publicProfile } from "../provider";
import { Vault } from "../vault";

export function supportsSetup(mint: string, context: SettlementContext) {
  const network = context.network;
  const asset = context.assetTypeScript;
  return mint === PUBLIC_RUSD_MINT && context.unit.value === "RUSD" && context.paymentMethod.value === "Fiber" &&
    network?.source === "operator_configuration" && ["CKB Testnet / Fiber", "Pudge Testnet / Fiber"].includes(network.value) &&
    asset?.source === "operator_configuration" && matches(script(asset.value), script(RUSD));
}

const options = { cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer" } as const;

// Only the separately approved monitor receives this request. The LSP's
// health endpoint and an idle watchtower cannot provide protection evidence.
export function protectionMonitor(origin: string): ProtectionMonitor {
  return async ({ operation, binding }, signal) => {
    if (!binding) return null;
    const challenge = randomId();
    try {
      const request = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
      const response = await fetch(origin + "/v1/protection", {
        ...options, method: "POST", headers: { "Content-Type": "application/json" },
        signal: request, body: JSON.stringify({ operation, binding, challenge }),
      });
      if (response.status !== 200) return null;
      const lease = await readJson(response) as NonNullable<Awaited<ReturnType<ProtectionMonitor>>> & { challenge: string };
      if (request.aborted || lease?.operation !== operation || lease.challenge !== challenge ||
          lease.binding?.channel_id !== binding.channel_id || lease.binding.funding_tx_hash !== binding.funding_tx_hash ||
          Object.keys(lease).length !== 4 || Object.keys(lease.binding).length !== 2 ||
          !Number.isSafeInteger(lease.protected_until) || lease.protected_until <= Date.now()) return null;
      return { operation, binding, protected_until: lease.protected_until };
    } catch { return null; }
  };
}

export const walletNames = { joyid: "JoyID", rei: "Rei Wallet", utxoGlobal: "UTXO Global", evm: "EVM wallet" } as const;
export type WalletId = keyof typeof walletNames;

export interface SetupConfig {
  provider: WalletId;
  profile: HostedProfile;
  address: string;
  monitor: ProtectionMonitor;
  preview: boolean;
  mintNode?: string;
}

interface SetupFile {
  profile?: HostedProfile;
  wallets?: Partial<Record<WalletId, HostedProfile>>;
  preview: boolean;
  mintNode?: string;
}

// Match lock families by script, never by the name an extension advertises.
export async function walletOptions(data: SetupFile): Promise<SetupConfig[]> {
  check(data && Object.keys(data).length === (data.mintNode === undefined ? 2 : 3) &&
    typeof data.preview === "boolean" && (data.profile !== undefined) !== (data.wallets !== undefined));
  const { preview, mintNode } = data;
  const joyid = await testnet.getKnownScript(ccc.KnownScript.JoyId);
  const native = await testnet.getKnownScript(ccc.KnownScript.Secp256k1Blake160);
  const omni = await testnet.getKnownScript(ccc.KnownScript.OmniLock);
  const choices = data.profile !== undefined
    ? data.profile?.wallet?.codeHash === joyid.codeHash ? { joyid: data.profile }
      : data.profile?.wallet?.codeHash === omni.codeHash ? { evm: data.profile }
      : { rei: data.profile, utxoGlobal: data.profile }
    : data.wallets;
  check(choices && typeof choices === "object" && !Array.isArray(choices) &&
    Object.keys(choices).every(id => Object.hasOwn(walletNames, id)));
  const result: SetupConfig[] = [];
  for (const provider of Object.keys(walletNames) as WalletId[]) {
    if (!Object.hasOwn(choices, provider)) continue;
    const profile = bindProfile(choices[provider]!);
    const funding = profile.funding;
    const known = provider === "joyid" ? joyid : provider === "evm" ? omni : native;
    const args = provider === "joyid" ? /^0x0001[0-9a-f]{40}$/ :
      provider === "evm" ? /^0x12[0-9a-f]{40}00$/ : /^0x[0-9a-f]{40}$/;
    check(funding && profile.wallet.codeHash === known.codeHash && profile.wallet.hashType === known.hashType &&
      args.test(profile.wallet.args) && matches(script(profile.wallet), script(profile.shutdown)) &&
      funding.policy.minimum_shutdown_fee === 100_000_000);
    const { monitor } = funding;
    check(monitor && monitor !== location.origin);
    if (preview) check(new URL(funding.rpc).hostname.endsWith(".invalid"));
    check(mintNode === undefined || (typeof mintNode === "string" && /^0[23][0-9a-f]{64}$/.test(mintNode) &&
      mintNode !== profile.node));
    const first = result[0]?.profile;
    if (first) check(profile.origin === first.origin && profile.node === first.node &&
      funding.rpc === first.funding?.rpc && monitor === first.funding.monitor);
    const address = ccc.Address.fromScript(profile.wallet, testnet).toString();
    result.push({ provider, profile, address, preview, monitor: protectionMonitor(monitor), mintNode });
  }
  check(result.length);
  return result;
}

export async function loadSetup(connected?: HostedProfile["wallet"]) {
  check(window.isSecureContext && window.top === window && !location.search && !location.hash);
  try {
    const saved = await Vault.savedWallet();
    const lock = saved ?? connected;
    if (!lock) return [];
    return await walletOptions({ profile: publicProfile(lock), mintNode: provider.mintNode, preview: false });
  } catch (error) { throw error instanceof SignerError ? error : new SignerError("SignerConflict"); }
}
