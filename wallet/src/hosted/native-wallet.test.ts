import { ccc } from "@ckb-ccc/ccc";
import { JsonRpcTransformers, type JsonRpcTransaction } from "@ckb-ccc/ccc/advanced";
import { afterEach, describe, expect, it, vi } from "vitest";
import { script, type Cell, type FundingTransaction } from "./chain";
import { checkFundingProfile, payoutRequest, signingRequest, testnet, walletResult } from "./funding-transaction";
import { fundingPlan } from "./funding-wallet";
import { nativeDependencies, nativeFunding } from "./native-wallet";
import { PUDGE, RUSD, type HostedProfile } from "./profile";
import { walletOptions } from "./setup/config";

// Synthetic wallet and cells. The CCC client has no network transport.
const hash = (n: string) => "0x" + n.repeat(64);
const group = async () => (await testnet.getKnownScript(ccc.KnownScript.Secp256k1Blake160))
  .cellDeps.map(({ cellDep }) => JsonRpcTransformers.cellDepFrom(cellDep));

async function fixture() {
  const signer = new ccc.SignerCkbPrivateKey(testnet, crypto.getRandomValues(new Uint8Array(32)));
  const { codeHash, hashType, args } = (await signer.getAddressObjSecp256k1()).script;
  const wallet = { codeHash, hashType, args };
  const deps = await group();
  const policy = {
    wallet_deps: deps, funding_deps: deps, minimum_shutdown_fee: 100_000_000, max_fee: 10_000,
    max_reserve: 19_000_000_000, max_close_fee: 5000, max_close_fee_rate: 1000,
    funding_fee_rate: 3000, commitment_fee_rate: 1000, commitment_delay_epoch: 1, epoch_duration_ms: 5000,
    confirmations: 4, commitment_cell_deps: 1,
    peer: { code_hash: hash("1"), hash_type: "type", args: "0x11" },
    funding_lock: { code_hash: hash("2"), hash_type: "type", args: "0x" },
    commitment_lock: { code_hash: hash("3"), hash_type: "type", args: "0x" },
  };
  const profile: HostedProfile = {
    wallet, shutdown: wallet, chain: PUDGE, asset: RUSD, unit: "rusd", origin: "https://lsp.invalid",
    mint: "https://mint.fibernuts.xyz", node: "02" + "01".repeat(32),
    funding: { rpc: "https://chain.invalid", monitor: "https://monitor.invalid", policy },
  };
  const cell = (n: string, capacity: bigint, tokens = 0): Cell => ({
    out_point: { tx_hash: hash(n), index: "0x0" },
    output: { capacity: ccc.numToHex(capacity), type: tokens ? script(RUSD) : null, lock: script(wallet) },
    data: tokens ? ccc.hexFrom(ccc.numLeToBytes(tokens, 16)) : "0x",
  });
  const cells = [cell("a", 14_200_000_000n, 2), cell("b", 24_200_001_000n), cell("c", 18_100_000_000n)];
  cells[2].output.lock = policy.peer;
  const raw: FundingTransaction = {
    version: "0x0", header_deps: [], cell_deps: deps,
    inputs: cells.map(c => ({ previous_output: c.out_point, since: "0x0" })),
    outputs: cells.map(c => c.output), outputs_data: cells.map(c => c.data), witnesses: ["0x", "0x", "0xab"],
  };
  const binding = { channel_id: hash("d"), funding_tx_hash: JsonRpcTransformers.transactionTo(raw as JsonRpcTransaction).hash() };
  const request = await signingRequest(wallet, binding, raw, cells, 65);
  const signed = await signer.signOnlyTransaction(request.tx.clone());
  return { wallet, profile, policy, cells, request, signed, signer };
}

afterEach(() => vi.unstubAllGlobals());

describe("native CKB funding", () => {
  it("budgets 20-byte lock change while keeping the padded RC2 reserve", async () => {
    const { cells, policy } = await fixture();
    const plan = fundingPlan(cells.slice(0, 2), "1", policy, 20);
    expect(plan).toMatchObject({ reserve: 18_100_000_000n, changeCapacity: 14_200_000_000n,
      plainChangeMinimum: 6_100_000_000n, changeRusd: 1n, feeBudget: 1000n });
    expect(() => fundingPlan(cells.slice(0, 2), "1", policy, 22)).toThrow("InsufficientCapacity");
  });

  it("keeps the frozen transaction and accepts only a signature for its funding account", async () => {
    const { request, signed, wallet } = await fixture();
    const lock = walletResult(request, signed);
    const result = await nativeFunding(wallet, request, lock);
    expect(result).toEqual({ ...request.raw, witnesses: signed.witnesses });
    expect(request.raw.witnesses).toEqual(["0x", "0x", "0xab"]);
    await expect(nativeFunding((await fixture()).wallet, request, lock)).rejects.toThrow("InvalidWalletResponse");
    await expect(nativeFunding(wallet, request, "0x" + "00".repeat(65))).rejects.toThrow("InvalidWalletResponse");
    await expect(nativeFunding(wallet, request, lock.slice(0, -2))).rejects.toThrow("UnknownData");
    const changed = ccc.bytesFrom(lock);
    changed[64] ^= 1;
    await expect(nativeFunding(wallet, request, ccc.hexFrom(changed))).rejects.toThrow("InvalidWalletResponse");
    signed.witnesses[2] = "0xff";
    expect(() => walletResult(request, signed)).toThrow("SignerConflict");
    signed.witnesses[2] = "0xab";
    signed.setWitnessArgs(0, { lock, inputType: "0x01" });
    expect(() => walletResult(request, signed)).toThrow("UnknownData");
    signed.outputs[0].capacity++;
    expect(() => walletResult(request, signed)).toThrow("SignerConflict");
  });

  it("signs only the reserved second input of a time-locked withdrawal", async () => {
    const { signer, wallet, policy, cells } = await fixture();
    const [source, reserve] = cells;
    source.output.lock = policy.commitment_lock;
    const review = {
      request_id: hash("e"), expires_at_ms: Date.now() + 30000, wallet_input: reserve, fee: 2000, fee_rate: 1000,
      transaction: { version: "0x0", header_deps: [], cell_deps: policy.wallet_deps,
        inputs: [{ previous_output: source.out_point, since: "0xa000010000000001" },
          { previous_output: reserve.out_point, since: "0x4000000000000001" }],
        outputs: [source.output, { ...reserve.output, type: script(RUSD), capacity: ccc.numToHex(24_199_999_000n) }],
        outputs_data: ["0x" + "00".repeat(16), source.data], witnesses: ["0xabab", "0x"] },
    };
    const request = await payoutRequest(wallet, review, source, 65);
    expect(request.position).toBe(1);
    const signed = await signer.signOnlyTransaction(request.tx.clone());
    const verified = await nativeFunding(wallet, request, walletResult(request, signed));
    expect(verified.witnesses).toEqual(["0xabab", signed.witnesses[1]]);
    expect(verified.inputs).toEqual(review.transaction.inputs);
    expect(review.transaction.witnesses).toEqual(["0xabab", "0x"]);
    signed.witnesses[0] = "0x00";
    expect(() => walletResult(request, signed)).toThrow("SignerConflict");
    expect(() => payoutRequest(wallet, review, reserve, 65)).toThrow("SignerConflict");
  });

  it("rejects uncertain wallet selections, changed return locks and dependency kinds", async () => {
    vi.stubGlobal("location", new URL("https://wallet.invalid"));
    const { profile, wallet, policy } = await fixture();
    const config = { profile, preview: true };
    const options = await walletOptions(config);
    expect(options.map(o => o.provider)).toEqual(["rei", "utxoGlobal"]);
    expect(options[0].address).toBe(options[1].address);
    expect((await walletOptions({ wallets: { rei: profile }, preview: true })).map(o => o.provider)).toEqual(["rei"]);
    await expect(walletOptions({ ...config, wallets: { rei: profile } })).rejects.toThrow("ScopeMismatch");
    for (const wallets of [{}, { joyid: profile }, { rei: profile, unknown: profile },
      { rei: { ...profile, shutdown: RUSD } }, { rei: { ...profile, chain: hash("f") } },
      { rei: profile, utxoGlobal: { ...profile, origin: "https://other.invalid" } }]) {
      await expect(walletOptions({ preview: true, wallets })).rejects.toThrow("ScopeMismatch");
    }
    await expect(checkFundingProfile(wallet, profile, group)).resolves.toEqual(profile.funding);
    policy.funding_deps = [];
    await expect(checkFundingProfile(wallet, profile, group)).rejects.toThrow("ChainConflict");
    policy.funding_deps = [...policy.wallet_deps, ...policy.wallet_deps];
    await expect(checkFundingProfile(wallet, profile, group)).rejects.toThrow("ChainConflict");
    policy.funding_deps = await group();
    policy.wallet_deps[0].dep_type = "code";
    await expect(checkFundingProfile(wallet, profile, group)).rejects.toThrow("ChainConflict");
  });

  it("requires a dedicated HTTPS origin for native dependency checks", async () => {
    vi.stubGlobal("fetch", vi.fn());
    for (const rpc of ["http://chain.invalid", "https://chain.invalid/unapproved", "not an origin"]) {
      await expect(nativeDependencies(rpc)).rejects.toThrow("ScopeMismatch");
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects another issuer or return account before contacting the chain", async () => {
    const { wallet, profile } = await fixture();
    const read = vi.fn(group);
    for (const changed of [{ mint: "https://susd.fibernuts.xyz" }, { shutdown: (await fixture()).wallet }]) {
      await expect(checkFundingProfile(wallet, { ...profile, ...changed }, read)).rejects.toThrow("ScopeMismatch");
    }
    expect(read).not.toHaveBeenCalled();
  });
});
