import type { FiberAssetIdentity } from "../domain/settlement-context";
import { parseFiberAssetIdentity } from "../domain/settlement-context";
import { PUBLIC_RUSD_MINT } from "../lib/mint-profiles";

export const PUDGE = "0x10639e0895502b5688a6be8cf69460d76541bfa4821629d86d62ba0aae3f9606";
export const RUSD = Object.freeze({
  codeHash: "0x1142755a044bf2ee358cba9f2da187ce928c91cd4dc8692ded0337efa677d21a",
  hashType: "type",
  args: "0x878fcc6f1f08d48e87bb1c3b3d5083f23f8a39c5d5c764f253b55b998526439b",
});

export interface HostedProfile {
  origin: string;
  node: string;
  chain: string;
  mint: string;
  unit: "rusd";
  asset: FiberAssetIdentity;
  wallet: FiberAssetIdentity;
  shutdown: FiberAssetIdentity;
}

export interface PublicIdentity {
  root: string;
  tenant: string;
  invoice: string | null;
  expires: number | null;
  registering: boolean;
  pending: OpeningIntent | null;
  channels: string[];
  unresolved: boolean;
}

export interface Approval {
  profile: string;
  context: string;
  node: string;
  origin: string;
  root: string;
  tenant: string;
  device: string;
}

export interface OpeningIntent {
  operation: string;
  tenant: string;
  chain: string;
  asset: FiberAssetIdentity;
  counterparty: string;
  /** Exact RUSD base units, as canonical decimal digits. */
  amount: string;
  expires: number;
}

export type SignerFault = "Busy" | "StorageFailure" | "ScopeMismatch" | "SignerConflict"
  | "AuthExpired" | "ReapprovalRequired" | "SignedOut" | "Unavailable" | "UnknownData" | "RecoveryRequired";

export class SignerError extends Error {
  constructor(readonly reason: SignerFault) {
    super(reason);
  }
}

export function check(value: unknown, reason: SignerFault = "ScopeMismatch"): asserts value {
  if (!value) throw new SignerError(reason);
}

function script(input: FiberAssetIdentity) {
  fields(input, ["codeHash", "hashType", "args"]);
  check([input.codeHash, input.hashType, input.args].every(x => typeof x === "string"));
  const parsed = parseFiberAssetIdentity(input);
  check(parsed && parsed.args.length <= 1026 && parsed.args !== "0x" &&
    input.codeHash === parsed.codeHash && input.args === parsed.args && input.hashType === parsed.hashType);
  return Object.freeze(parsed);
}

function fields(value: unknown, keys: string[]) {
  check(value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)));
}

function snapshot<T>(input: T): T {
  try { return structuredClone(input); } catch { throw new SignerError("ScopeMismatch"); }
}

function asset(input: FiberAssetIdentity) {
  fields(input, ["codeHash", "hashType", "args"]);
  check(input.codeHash === RUSD.codeHash && input.hashType === RUSD.hashType && input.args === RUSD.args);
  return RUSD;
}

/** Accept only an explicitly configured origin. Never derive this from a registration reply. */
export function bindProfile(input: HostedProfile): Readonly<HostedProfile> {
  const p = snapshot(input);
  fields(p, ["origin", "node", "chain", "mint", "unit", "asset", "wallet", "shutdown"]);
  check(typeof p.origin === "string" && typeof p.node === "string");
  let url: URL;
  try { url = new URL(p.origin); } catch { throw new SignerError("ScopeMismatch"); }
  check(url.protocol === "https:" && url.origin === p.origin && /^0[23][0-9a-f]{64}$/.test(p.node));
  check(p.chain === PUDGE && p.mint === PUBLIC_RUSD_MINT && p.unit === "rusd");
  return Object.freeze({
    origin: p.origin, node: p.node, chain: PUDGE, mint: p.mint, unit: p.unit,
    asset: asset(p.asset), wallet: script(p.wallet), shutdown: script(p.shutdown),
  });
}

export function bindOpening(input: OpeningIntent, profile: HostedProfile, tenant: string): OpeningIntent {
  const op = snapshot(input);
  fields(op, ["operation", "tenant", "chain", "asset", "counterparty", "amount", "expires"]);
  check(typeof op.operation === "string" && /^[0-9a-f]{32}$/.test(op.operation));
  check(op.tenant === tenant && op.chain === profile.chain && op.counterparty === profile.node);
  check(Number.isSafeInteger(op.expires) && op.expires > Date.now());
  check(typeof op.amount === "string" && /^[1-9][0-9]{0,38}$/.test(op.amount) && BigInt(op.amount) < 1n << 128n);
  return {
    operation: op.operation, tenant, chain: profile.chain, asset: asset(op.asset),
    counterparty: profile.node, amount: op.amount, expires: op.expires,
  };
}

export const utf8 = new TextEncoder();

export function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (x) => x.toString(16).padStart(2, "0")).join("");
}

export function randomId(): string {
  return hex(crypto.getRandomValues(new Uint8Array(32)));
}

export async function sha256(input: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(input))));
}
