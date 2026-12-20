import type { Approval, HostedProfile } from "./profile";

// Shared by the wallet and the gateway. No connection response can select
// another network, provider, asset, refund address or fee policy.
export const provider = {
  origin: "https://lsp.fibernuts.xyz",
  node: "02990b2b4c8e8ac58e89108bb80bd268b1012b948b8d06094aeaecdacf8ca66b26",
  mintNode: "03698c4b37049adb4f28a3eb2aa2a57f0a56cf25959a4d2161df5597f23c7d7d94",
  rpc: "https://testnet.ckb.dev",
  monitor: "https://claim.fibernuts.xyz",
};
export const recoveryCapacity = 200n * 100_000_000n;

export const native = "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8";
export const joyId = "0xd23761b364210735c19c60561d213fb3beae2fd6172743719eff6920e020baac";
export const omni = "0xf329effd1c475a2978453c8600e1eaf0bc2087ee093c3ee64cc96ec6847752cb";
const script = (code_hash: string, args = "0x") => ({ code_hash, hash_type: "type" as const, args });
const dep = (tx_hash: string, index = "0x0", dep_type: "code" | "dep_group" = "code") =>
  ({ out_point: { tx_hash, index }, dep_type });
const secp = dep("0xf8de3bb47d055cdf460d93a2a6e1b05f7432f9777c8c474abf4eec1d4aee5d37", "0x0", "dep_group");
const rusd = dep("0xed7d65b9ad3d99657e37c4285d585fea8a5fcaf58165d54dacf90243f911548b");
const fiber = "0x12c569a258dd9c5bd99f632bb8314b1263b90921ba31496467580d6b79dd14a7";
export const closeDeps = [dep(fiber, "0x1"), dep(fiber), rusd];
export const payoutDeps = [dep("0x764260c9cdd1f154b3942143a0aae01e4221287f94fca8c6f8945967c115331d"), dep(fiber), rusd];

function dependencies({ codeHash, hashType, args }: HostedProfile["wallet"]) {
  if (hashType === "type" && typeof args === "string") {
    if (codeHash === native && /^0x[0-9a-f]{40}$/.test(args)) return [secp];
    if (codeHash === omni && /^0x12[0-9a-f]{40}00$/.test(args)) return [
      secp, dep("0xec18bf0d857c981c3d1f4e17999b9b90c484b303378e94de1a57b0872f5d4602"),
    ];
    if (codeHash === joyId && /^0x0001[0-9a-f]{40}$/.test(args)) return [
      dep("0x862537e61bfb73ce065ec7e7b3a5807d36cf2fdc9d41a215e265ddcfd51fcd8a"),
      dep("0x05836e21a7f08cc0eb9492ce457f22108ee9a1ce83487a5a44c5fd2c46068c30", "0x2"),
      dep("0xf2c9dbfe7438a8c622558da8fa912d36755271ea469d3a25cb8d3373d35c8638", "0x1"),
      dep("0x95ecf9b41701b45d431657a67bbfa3f07ef7ceb53bf87097f3674e1a4a19ce62", "0x1"),
      dep("0x8b3255491f3c4dcc1cfca33d5c6bcaec5409efe4bbda243900f9580c47e0242e", "0x1"),
    ];
  }
  throw new Error("Unsupported testnet account");
}

export function publicProfile(input: HostedProfile["wallet"]): HostedProfile {
  const wallet = { codeHash: input.codeHash, hashType: input.hashType, args: input.args };
  const wallet_deps = dependencies(wallet);
  const peer = script(native, "0x00f01ecc845ab718f4723be487857f70f5fd3a1c");
  if (wallet.codeHash === peer.code_hash && wallet.args === peer.args) throw new Error("Provider cannot fund both sides");
  return {
    origin: provider.origin, node: provider.node,
    chain: "0x10639e0895502b5688a6be8cf69460d76541bfa4821629d86d62ba0aae3f9606",
    mint: "https://mint.fibernuts.xyz", unit: "rusd",
    asset: { codeHash: "0x1142755a044bf2ee358cba9f2da187ce928c91cd4dc8692ded0337efa677d21a", hashType: "type",
      args: "0x878fcc6f1f08d48e87bb1c3b3d5083f23f8a39c5d5c764f253b55b998526439b" },
    wallet, shutdown: wallet,
    funding: {
      rpc: provider.rpc, monitor: provider.monitor,
      policy: {
        peer,
        funding_lock: script("0x6c67887fe201ee0c7853f1682c0b77c0e6214044c156c7558269390a8afa6d7c"),
        commitment_lock: script("0x740dee83f87c6f309824d8fd3fbdd3c8380ee6fc9acc90b1a748438afcdf81d8"),
        // The accepting node contributes CKB with the standard lock as well.
        wallet_deps, funding_deps: [...wallet_deps, ...(wallet_deps.includes(secp) ? [] : [secp]), rusd],
        commitment_cell_deps: 3, epoch_duration_ms: 14_400_000, minimum_shutdown_fee: 100_000_000,
        commitment_delay_epoch: 1099511627777, commitment_fee_rate: 1000, funding_fee_rate: 3000,
        max_fee: 100_000, max_reserve: 20_000_000_000, max_close_fee: 1_000_000,
        max_close_fee_rate: 3000, confirmations: 3,
      },
    },
  };
}

export function registrationBinding(site: string, a: Approval) {
  return JSON.stringify(["fibernuts-sign-in-v1", site, a.origin, a.node, a.context, a.profile, a.device, a.root, a.tenant]);
}

export function signInMessage(site: string, binding: string, nonce: string, expires: number) {
  return [
    "Sign in to FiberNuts on CKB testnet", site,
    "Register this browser for RUSD channels. This does not transfer funds.",
    "Provider " + provider.origin, "Browser " + binding, "Nonce " + nonce,
    "Expires " + new Date(expires).toISOString(),
  ].join("\n");
}
