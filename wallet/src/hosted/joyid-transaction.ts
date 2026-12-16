import { ccc } from "@ckb-ccc/ccc";
import { ChainReader, type Cell, type FundingTransaction, type Script, matches, script } from "./chain";
import type { Binding, ChannelConfig } from "./channel";
import { check, hex, PUDGE, RUSD, sha256, SignerError, type HostedProfile } from "./profile";

export const JOYID = "https://testnet.joyid.dev";

// CCC needs a chain to decode addresses, not an RPC fallback. Only ChainReader
// may fetch cells, from the independent origin enrolled with this device.
export const testnet = ccc.ClientPublicTestnet.new({
  transport: { async request() { throw new SignerError("Unavailable"); } },
});

export async function account(publicKey: string) {
  check(/^0x[0-9a-f]{128}$/.test(publicKey));
  const known = await testnet.getKnownScript(ccc.KnownScript.JoyId);
  const wallet = {
    codeHash: known.codeHash, hashType: known.hashType,
    args: "0x0001" + ccc.hashCkb(publicKey).slice(2, 42),
  };
  const address = ccc.Address.fromScript(wallet, testnet).toString();
  const key = await crypto.subtle.importKey("raw", Uint8Array.from([4, ...ccc.bytesFrom(publicKey)]),
    { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]).catch(() => { throw new SignerError("ScopeMismatch"); });
  return { wallet, address, key, publicKey };
}

export type Account = Awaited<ReturnType<typeof account>>;

// CCC's fallback outpoints can be spent after a contract upgrade. Resolve
// the pinned Type IDs before enrollment. Never fall back on a lookup miss.
export async function joyIdDependencies(rpc: string, signal = new AbortController().signal) {
  let origin;
  try { origin = new URL(rpc); } catch { throw new SignerError("ScopeMismatch"); }
  check(origin.protocol === "https:" && origin.origin === rpc);
  const known = await testnet.getKnownScript(ccc.KnownScript.JoyId);
  const types = known.cellDeps.map(({ type, cellDep }) => {
    check(type && cellDep.depType === "code");
    return script(type);
  });
  return new ChainReader({ rpc }, signal).codeDependencies(types);
}

export async function checkProfile(owner: Account, profile: HostedProfile,
  signal?: AbortSignal): Promise<ChannelConfig> {
  const config = profile.funding;
  check(config && profile.chain === PUDGE && profile.unit === "rusd" && matches(script(profile.asset), script(RUSD)) &&
    matches(script(profile.wallet), script(owner.wallet)) &&
    matches(script(profile.shutdown), script(owner.wallet)) && config.policy.minimum_shutdown_fee === 100_000_000);
  const { wallet_deps } = config.policy;
  const active = await joyIdDependencies(config.rpc, signal);
  check(wallet_deps.length === active.length && active.every((dep, i) =>
    dep.dep_type === wallet_deps[i].dep_type && dep.out_point.index === wallet_deps[i].out_point.index &&
    dep.out_point.tx_hash === wallet_deps[i].out_point.tx_hash), "ChainConflict");
  return config;
}

function cccScript(lock: Script) {
  return { codeHash: lock.code_hash, hashType: lock.hash_type, args: lock.args };
}

function output(o: Cell["output"]) {
  return { capacity: o.capacity, lock: cccScript(o.lock), type: o.type && cccScript(o.type) };
}

export async function signingRequest(owner: Account, binding: Binding, raw: FundingTransaction, cells: Cell[]) {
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
  check(tx.hash() === binding.funding_tx_hash && cells.length === raw.inputs.length, "SignerConflict");
  const bytes = ccc.hexFrom(tx.rawToBytes());
  // JoyID's native challenge replaces only the group leader's lock with
  // 1 mode byte, a 64-byte P-256 public key and a 64-byte signature, all zero.
  await tx.prepareSighashAllWitness(owner.wallet, 129, testnet);
  const info = await tx.getSignHashInfo(owner.wallet, testnet);
  check(info?.position === 0 && matches(cells[0].output.lock, script(owner.wallet)));
  return { tx, bytes, challenge: info.message.slice(2), raw };
}

type Request = Awaited<ReturnType<typeof signingRequest>>;

export function walletResult(request: Request, returned: ccc.Transaction) {
  const { raw, bytes } = request;
  check(ccc.hexFrom(returned.rawToBytes()) === bytes &&
    returned.witnesses.length === Math.max(1, raw.witnesses.length) &&
    returned.witnesses.slice(1).every((witness, i) => witness === raw.witnesses[i + 1]), "SignerConflict");
  const lock = returned.getWitnessArgs(0)?.lock;
  check(lock && lock.startsWith("0x01") && lock.length <= 8194 &&
    ccc.hexFrom(ccc.WitnessArgs.from({ lock }).toBytes()) === returned.witnesses[0], "UnknownData");
  return lock;
}

export async function signedFunding(owner: Account, request: Request, lock: string): Promise<FundingTransaction> {
  check(lock.startsWith("0x01" + owner.publicKey.slice(2)) && lock.length <= 8194);
  const assertion = ccc.bytesFrom(lock);
  const signature = assertion.slice(65, 129);
  const auth = assertion.slice(129, 166);
  const client = assertion.slice(166);
  check(client.length > 0 && (auth[32] & 5) === 5, "UnknownData");
  const rp = hex(auth.slice(0, 32));
  check(rp === await sha256(new URL(JOYID).hostname) || rp === await sha256("joyid.dev"));
  let data;
  try { data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(client)); }
  catch { throw new SignerError("UnknownData"); }
  const challenge = btoa(request.challenge).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  check(data?.type === "webauthn.get" && data.origin === JOYID && !data.crossOrigin && data.challenge === challenge);
  const hash = await crypto.subtle.digest("SHA-256", client);
  const message = Uint8Array.from([...auth, ...new Uint8Array(hash)]);
  check(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, owner.key, signature, message));
  const witness = ccc.hexFrom(ccc.WitnessArgs.from({ lock }).toBytes());
  // Only this wallet's leader witness can cross the boundary back into Fiber.
  return { ...request.raw, witnesses: [witness, ...request.raw.witnesses.slice(1)] };
}
