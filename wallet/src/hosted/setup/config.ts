import { ccc } from "@ckb-ccc/ccc";
import type { SettlementContext } from "../../domain/settlement-context";
import { PUBLIC_RUSD_MINT } from "../../lib/mint-profiles";
import { matches, script } from "../chain";
import type { ProtectionMonitor } from "../channel";
import { testnet } from "../joyid-transaction";
import { bindProfile, check, randomId, RUSD, SignerError, type HostedProfile } from "../profile";
import { readJson } from "../transport";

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

export interface SetupConfig {
  profile: HostedProfile;
  address: string;
  monitor: ProtectionMonitor;
  preview: boolean;
  mintNode?: string;
}

export async function loadSetup(): Promise<SetupConfig> {
  check(window.isSecureContext && window.top === window && !location.search && !location.hash);
  let data;
  try {
    const response = await fetch("./channel-profile.json", { ...options, signal: AbortSignal.timeout(10_000) });
    check(response.status === 200, "Unavailable");
    data = await readJson(response) as { profile: HostedProfile; preview: boolean; mintNode?: string };
  } catch (error) { throw error instanceof SignerError ? error : new SignerError("Unavailable"); }
  check(data && Object.keys(data).length === (data.mintNode === undefined ? 2 : 3) && typeof data.preview === "boolean");
  const profile = bindProfile(data.profile);
  const { mintNode } = data;
  check(mintNode === undefined || (typeof mintNode === "string" && /^0[23][0-9a-f]{64}$/.test(mintNode) && mintNode !== profile.node));
  const funding = profile.funding;
  const known = await testnet.getKnownScript(ccc.KnownScript.JoyId);
  check(funding && profile.wallet.codeHash === known.codeHash && profile.wallet.hashType === known.hashType &&
    /^0x0001[0-9a-f]{40}$/.test(profile.wallet.args) && matches(script(profile.wallet), script(profile.shutdown)) &&
    funding.policy.minimum_shutdown_fee === 100_000_000);
  // Bind the monitor to the device's approved profile just like the chain RPC.
  const { monitor } = funding;
  check(monitor && monitor !== location.origin);
  if (data.preview) check(new URL(funding.rpc).hostname.endsWith(".invalid"));
  const address = ccc.Address.fromScript(profile.wallet, testnet).toString();
  return { profile, address, preview: data.preview, monitor: protectionMonitor(monitor), mintNode };
}
