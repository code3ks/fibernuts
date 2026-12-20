import { ccc } from "@ckb-ccc/ccc";
import { script, type Cell, type FundingTransaction } from "./chain";
import type { Binding } from "./channel";
import { checkFundingProfile, dependencyReader, signingRequest as prepare, testnet, withWalletLock,
  type SigningRequest } from "./funding-transaction";
import { check, hex, sha256, SignerError, type HostedProfile } from "./profile";

export const JOYID = "https://testnet.joyid.dev";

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
  const known = await testnet.getKnownScript(ccc.KnownScript.JoyId);
  const types = known.cellDeps.map(({ type, cellDep }) => {
    check(type && cellDep.depType === "code");
    return script(type);
  });
  return dependencyReader(rpc, signal).walletDependencies(types);
}

export function checkProfile(owner: Account, profile: HostedProfile, signal?: AbortSignal) {
  return checkFundingProfile(owner.wallet, profile, joyIdDependencies, signal);
}

export function signingRequest(owner: Account, binding: Binding, raw: FundingTransaction, cells: Cell[]) {
  return prepare(owner.wallet, binding, raw, cells, 129);
}

export async function signedFunding(owner: Account, request: SigningRequest, lock: string): Promise<FundingTransaction> {
  check(lock.startsWith("0x01" + owner.publicKey.slice(2)) && lock.length <= 8194);
  const assertion = ccc.bytesFrom(lock);
  await verifyAssertion(owner, request.challenge, assertion.slice(65, 129), assertion.slice(129));
  return withWalletLock(request, lock);
}

export async function verifyAssertion(owner: Account, text: string, signature: Uint8Array, assertion: Uint8Array) {
  const auth = assertion.slice(0, 37);
  const client = assertion.slice(37);
  check(client.length > 0 && (auth[32] & 5) === 5, "UnknownData");
  const rp = hex(auth.slice(0, 32));
  check(rp === await sha256(new URL(JOYID).hostname) || rp === await sha256("joyid.dev"));
  let data;
  try { data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(client)); }
  catch { throw new SignerError("UnknownData"); }
  const challenge = btoa(text).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  check(data?.type === "webauthn.get" && data.origin === JOYID &&
    (data.crossOrigin === false || data.crossOrigin === undefined) && data.challenge === challenge);
  const hash = await crypto.subtle.digest("SHA-256", client);
  const message = Uint8Array.from([...auth, ...new Uint8Array(hash)]);
  check(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, owner.key, Uint8Array.from(signature), message));
}
