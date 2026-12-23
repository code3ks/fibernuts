import { ccc } from "@ckb-ccc/ccc";
import { JsonRpcTransformers, type JsonRpcTransaction } from "@ckb-ccc/ccc/advanced";
import { ChainReader, matches, script, type Cell, type FundingTransaction, type Script } from "./chain";
import type { Binding, ChannelConfig, PayoutReview } from "./channel";
import { bindProfile, check, SignerError, type HostedProfile } from "./profile";

// CCC needs a chain to decode addresses, not an RPC fallback. Only ChainReader
// may fetch cells, from the independent origin enrolled with this device.
export const testnet = ccc.ClientPublicTestnet.new({
  transport: { async request() { throw new SignerError("Unavailable"); } },
});

export function dependencyReader(rpc: string, signal: AbortSignal) {
  let origin;
  try { origin = new URL(rpc); } catch { throw new SignerError("ScopeMismatch"); }
  check(origin.protocol === "https:" && origin.origin === rpc);
  return new ChainReader({ rpc }, signal);
}

export async function checkFundingProfile(wallet: HostedProfile["wallet"], profile: HostedProfile,
  dependencies: (rpc: string, signal?: AbortSignal) => Promise<FundingTransaction["cell_deps"]>, signal?: AbortSignal): Promise<ChannelConfig> {
  const { funding: config, wallet: approved, shutdown } = bindProfile(profile);
  check(config && matches(script(approved), script(wallet)) && matches(script(shutdown), script(wallet)) &&
    config.policy.minimum_shutdown_fee === 100_000_000);
  const { wallet_deps, funding_deps } = config.policy;
  const active = await dependencies(config.rpc, signal);
  check(active.length > 0 && wallet_deps.length === active.length && active.every((dep, i) => {
    const samePoint = (other: typeof dep) => dep.out_point.index === other.out_point.index &&
      dep.out_point.tx_hash === other.out_point.tx_hash;
    const pins = funding_deps.filter(samePoint);
    return samePoint(wallet_deps[i]) && dep.dep_type === wallet_deps[i].dep_type &&
      pins.length === 1 && pins[0].dep_type === dep.dep_type;
  }), "ChainConflict");
  return config;
}

function cccScript(lock: Script) {
  return { codeHash: lock.code_hash, hashType: lock.hash_type, args: lock.args };
}

function output(o: Cell["output"]) {
  return { capacity: o.capacity, lock: cccScript(o.lock), type: o.type && cccScript(o.type) };
}

export function signingRequest(wallet: HostedProfile["wallet"], binding: Binding, raw: FundingTransaction,
  cells: Cell[], witnessSize: 65 | 85 | 129) {
  return prepare(wallet, raw, cells, witnessSize, 0, binding.funding_tx_hash);
}

export function payoutRequest(wallet: HostedProfile["wallet"], review: PayoutReview, commitment: Cell,
  witnessSize: 65 | 85 | 129) {
  check(review.wallet_input && !matches(commitment.output.lock, script(wallet)), "SignerConflict");
  const tx = review.transaction;
  return prepare(wallet, tx, [commitment, review.wallet_input], witnessSize, 1,
    JsonRpcTransformers.transactionTo(tx as JsonRpcTransaction).hash());
}

async function prepare(wallet: HostedProfile["wallet"], raw: FundingTransaction, cells: Cell[],
  witnessSize: 65 | 85 | 129, position: number, hash: string) {
  const tx = ccc.Transaction.from({
    version: raw.version, headerDeps: raw.header_deps, witnesses: raw.witnesses,
    cellDeps: raw.cell_deps.map(({ out_point, dep_type }) => ({
      outPoint: { txHash: out_point.tx_hash, index: out_point.index },
      depType: dep_type === "dep_group" ? "depGroup" : dep_type,
    })),
    inputs: raw.inputs.map(({ previous_output, since }, i) => {
      const cell = cells[i];
      check(cell?.out_point.tx_hash === previous_output.tx_hash && cell.out_point.index === previous_output.index);
      return { previousOutput: { txHash: previous_output.tx_hash, index: previous_output.index }, since,
        cellOutput: output(cell.output), outputData: cell.data };
    }),
    outputs: raw.outputs.map(output), outputsData: raw.outputs_data,
  });
  check(tx.hash() === hash && cells.length === raw.inputs.length, "SignerConflict");
  const bytes = ccc.hexFrom(tx.rawToBytes());
  // The leader placeholder is part of the digest. Never let an extension prepare or rebalance the transaction.
  await tx.prepareSighashAllWitness(wallet, witnessSize, testnet);
  const info = await tx.getSignHashInfo(wallet, testnet);
  check(info?.position === position && matches(cells[position].output.lock, script(wallet)));
  return { tx, position, bytes, challenge: info.message.slice(2), raw };
}

export type SigningRequest = Awaited<ReturnType<typeof signingRequest>>;

export function walletResult(request: SigningRequest, response: ccc.Transaction | JsonRpcTransaction) {
  const { raw, bytes, position } = request;
  // Rei's connector forwards the provider response. Normalize an RPC or CCC
  // transaction before comparing canonical bytes, including every peer witness.
  check(response && typeof response === "object" &&
    Object.hasOwn(response, "cell_deps") !== Object.hasOwn(response, "cellDeps"), "UnknownData");
  const returned = "cell_deps" in response
    ? JsonRpcTransformers.transactionTo(response)
    : ccc.Transaction.from(response);
  check(ccc.hexFrom(returned.rawToBytes()) === bytes &&
    returned.witnesses.length === Math.max(1, raw.witnesses.length) &&
    returned.witnesses.every((witness, i) => i === position || witness === raw.witnesses[i]), "SignerConflict");
  const lock = returned.getWitnessArgs(position)?.lock;
  check(lock && lock.length <= 8194 &&
    ccc.hexFrom(ccc.WitnessArgs.from({ lock }).toBytes()) === returned.witnesses[position], "UnknownData");
  return lock;
}

export function withWalletLock(request: SigningRequest, lock: string): FundingTransaction {
  const witness = ccc.hexFrom(ccc.WitnessArgs.from({ lock }).toBytes());
  // Only this wallet's leader witness can cross the boundary back into Fiber.
  const witnesses = request.raw.witnesses.slice();
  witnesses[request.position] = witness;
  return { ...request.raw, witnesses };
}
