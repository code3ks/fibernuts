import { ccc } from "@ckb-ccc/ccc";
import {
  DappRequestType, PopupTimeoutError, RedirectErrorWithState, signMessageCallback, signMessageWithRedirect,
  type SignMessageResponseData,
} from "@joyid/common";
import { ChainReader, matches, script, type Cell } from "./chain";
import type { ChannelConfig, Checkpoint, HostedChannel } from "./channel";
import { account, checkProfile, JOYID, joyIdDependencies, signedFunding, signingRequest, testnet, walletResult,
  type Account } from "./joyid-transaction";
import { check, hex, randomId, RUSD, sha256, type HostedProfile } from "./profile";

export class JoyIdError extends Error {
  constructor(readonly reason: "ProviderDisconnected" | "SignatureRejected" | "WalletTimeout" | "InvalidWalletResponse") {
    super(reason);
  }
}

function returnPage() {
  const url = new URL(location.href);
  check(window.isSecureContext && !url.search && !url.hash && !url.username && !url.password);
  return location.href;
}

// RC2's SDK pads shutdown args to 58 bytes. Each script consumes its code
// hash, hash type and args. The capacity field is 8 bytes and RUSD uses 16.
export function fundingPlan(cells: Cell[], amount: string,
  policy: Pick<ChannelConfig["policy"], "minimum_shutdown_fee" | "max_fee" | "max_reserve">) {
  check(typeof amount === "string" && /^[1-9][0-9]{0,38}$/.test(amount) && BigInt(amount) < 1n << 128n);
  const target = BigInt(amount);
  const occupied = (args: number) => BigInt(8 + 33 + args + 33 + 32 + 16) * 100_000_000n;
  const plainCell = BigInt(8 + 33 + 22) * 100_000_000n;
  const cap = BigInt(policy.max_fee);
  const reserve = occupied(58) + BigInt(policy.minimum_shutdown_fee);
  check(reserve <= BigInt(policy.max_reserve));
  const selected: Cell[] = [];
  let rusd = 0n, capacity = 0n;
  for (const cell of cells) {
    if (!matches(cell.output.type, script(RUSD))) continue;
    check(/^0x[0-9a-f]{32}$/.test(cell.data), "UnknownData");
    check(BigInt(cell.output.capacity) >= occupied(22), "InsufficientCapacity");
    rusd += ccc.numLeFromBytes(cell.data);
    capacity += BigInt(cell.output.capacity);
    selected.push(cell);
    if (rusd >= target) break;
  }
  check(rusd >= target && rusd < 1n << 128n, "InsufficientRUSD");
  const changeCapacity = rusd > target ? occupied(22) : 0n;
  const minimum = reserve + changeCapacity;
  // RC2's CapacityBalancer does not donate small change to fees. Allow
  // an exact fee match, otherwise budget for a separate plain CKB cell.
  for (const cell of cells) {
    if (capacity >= minimum + plainCell + cap) break;
    if (cell.output.type !== null || cell.data !== "0x") continue;
    check(BigInt(cell.output.capacity) >= plainCell, "InsufficientCapacity");
    capacity += BigInt(cell.output.capacity);
    selected.push(cell);
  }
  const plainChangeMinimum = capacity > minimum + cap ? plainCell : 0n;
  const available = capacity - minimum - plainChangeMinimum;
  check(available > 0n && capacity < 1n << 64n && selected.length <= 64, "InsufficientCapacity");
  return { selected, amount, reserve, changeCapacity, plainChangeMinimum, changeRusd: rusd - target,
    capacity, feeBudget: available < cap ? available : cap };
}

function redirectState(point: Checkpoint, continuation: string, address: string, challenge: string) {
  return sha256(JSON.stringify(["joyid-funding-v1", returnPage(), point.profile, point.tenant, point.operation,
    point.binding!.channel_id, point.binding!.funding_tx_hash, continuation, address, challenge]));
}

interface Review {
  channel: HostedChannel;
  session: symbol;
  point: Checkpoint;
  expires: number;
  ticket: string;
}

export class JoyIdWallet {
  readonly #signer: ccc.JoyId.CkbSigner;
  readonly #owner: Account;
  #review?: Review;
  #busy = false;

  private constructor(signer: ccc.JoyId.CkbSigner, owner: Account) {
    this.#signer = signer;
    this.#owner = owner;
  }

  static async connect() {
    returnPage();
    // Never restore an unverified account from CCC's default localStorage repo.
    const signer = new ccc.JoyId.CkbSigner(testnet, "FiberNuts", location.origin + "/icon-192.png", JOYID,
      undefined, { async get() { return undefined; }, async set() {} });
    try { await signer.connect(); } catch { throw new JoyIdError("ProviderDisconnected"); }
    const identity = JSON.parse(await signer.getIdentity());
    check(identity.keyType === "main_key");
    const wallet = new JoyIdWallet(signer, await account("0x" + identity.publicKey));
    await wallet.#connected();
    return wallet;
  }

  get address() { return this.#owner.address; }
  get lock() { return { ...this.#owner.wallet }; }
  static readonly dependencies = joyIdDependencies;

  async disconnect() {
    this.#review = undefined;
    await this.#signer.disconnect();
  }

  async #connected() {
    if (!await this.#signer.isConnected()) throw new JoyIdError("ProviderDisconnected");
    const address = await this.#signer.getInternalAddress();
    check(address === this.address && address.startsWith("ckt1"));
    const identity = JSON.parse(await this.#signer.getIdentity());
    check(identity.keyType === "main_key" && "0x" + identity.publicKey === this.#owner.publicKey);
  }

  async verifyProfile(profile: HostedProfile, signal?: AbortSignal) {
    await this.#connected();
    return checkProfile(this.#owner, profile, signal);
  }

  async discover(channel: HostedChannel, amount: string, signal = new AbortController().signal) {
    const config = await this.verifyProfile(channel.profile, signal);
    const cells = await new ChainReader(config, signal).fundingCells(script(this.lock));
    return fundingPlan(cells, amount, config.policy);
  }

  // RC2 selects its own inputs. The estimate cannot authorize a proposal.
  async open(channel: HostedChannel, expected: Checkpoint) {
    const intent = channel.intent;
    check(intent && expected.operation === intent.operation && expected.stage === "FundingReview", "SignerConflict");
    await this.discover(channel, intent.amount);
    await this.#connected();
    return channel.open(expected);
  }

  async review(channel: HostedChannel, expected: Checkpoint) {
    check(!this.#busy, "Busy");
    this.#review = undefined;
    const point = structuredClone(expected);
    const session = channel.session;
    check(point.stage === "ProposalVerified" || point.stage === "AwaitingWalletSignature", "SignerConflict");
    const profile = channel.profile;
    await this.verifyProfile(profile);
    const review = await channel.reviewFunding(point);
    check(review.intent.expires > Date.now(), "ReapprovalRequired");
    const ticket = randomId();
    check(session === channel.session, "SignerConflict");
    this.#review = { ticket, channel, session, point, expires: review.intent.expires };
    return { ...review, ticket, address: this.address, profile,
      outpoint: { tx_hash: review.binding.funding_tx_hash, index: "0x0" },
      recovery: "Keep this device and its channel signer. JoyID alone cannot recover the channel." };
  }

  async sign(ticket: string, method: "popup" | "redirect" = "popup") {
    check(!this.#busy, "Busy");
    const review = this.#review;
    check(review && review.ticket === ticket && (method === "popup" || method === "redirect"), "SignerConflict");
    this.#review = undefined;
    this.#busy = true;
    try {
      const { channel, expires, session } = review;
      const current = () => {
        check(session === channel.session, "SignerConflict");
        check(expires > Date.now(), "ReapprovalRequired");
      };
      current();
      await this.verifyProfile(channel.profile);
      current();
      const { proposal, inputs, continuation } = await channel.walletRequest(review.point, true);
      const point = channel.checkpoint!;
      check(point.binding?.channel_id === proposal.channel_id && point.stage === "AwaitingWalletSignature", "SignerConflict");
      const request = await signingRequest(this.#owner, point.binding, proposal.unsigned_funding_tx, inputs);
      await this.#connected();
      const redirectURL = returnPage();
      if (method === "redirect") {
        const state = await redirectState(point, continuation, this.address, request.challenge);
        current();
        signMessageWithRedirect({ address: this.address, challenge: request.challenge, state, redirectURL,
          joyidAppURL: JOYID, requestNetwork: "nervos", name: "FiberNuts", logo: location.origin + "/icon-192.png" });
        return point;
      }
      let returned: ccc.Transaction;
      current();
      try { returned = await this.#signer.signOnlyTransaction(request.tx); }
      catch (error) {
        await this.#connected();
        if (error instanceof PopupTimeoutError) throw new JoyIdError("WalletTimeout");
        throw new JoyIdError("SignatureRejected");
      }
      const signed = await signedFunding(this.#owner, request, walletResult(request, returned));
      await this.#connected();
      return await channel.recordFunding(point, continuation, signed);
    } finally { this.#busy = false; }
  }
}

// JoyID returns the assertion as hex or base64url, with DER or compact
// ECDSA scalars. Normalize before Web Crypto verification and serialization.
function bytes(value: string) {
  check(typeof value === "string" && value.length <= 8192, "UnknownData");
  if (/^(0x)?([0-9a-fA-F]{2})+$/.test(value)) return ccc.bytesFrom(value);
  check(/^[a-zA-Z0-9_-]+={0,2}$/.test(value), "UnknownData");
  return Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
}

function compact(signature: Uint8Array) {
  if (signature.length === 64) return signature;
  check(signature[0] === 0x30 && signature[1] === signature.length - 2, "UnknownData");
  const result = new Uint8Array(64);
  let index = 2;
  for (const end of [32, 64]) {
    check(signature[index++] === 2, "UnknownData");
    const length = signature[index++];
    const scalar = signature.slice(index, index + length);
    check(length >= 1 && length <= 33 && scalar.length === length && scalar[0] < 128 &&
      (length !== 33 || scalar[0] === 0) && (scalar[0] !== 0 || scalar[1] >= 128), "UnknownData");
    index += length;
    const magnitude = scalar.slice(scalar[0] === 0 ? 1 : 0);
    result.set(magnitude, end - magnitude.length);
  }
  check(index === signature.length, "UnknownData");
  return result;
}

/** Capture and scrub the provider response before restoring the approved device.
 * Nothing from the URL selects a profile, RPC origin, transaction or return path. */
export function takeJoyIdReturn() {
  const url = new URL(location.href);
  if (!url.searchParams.has("joyid-redirect") && !url.searchParams.has("_data_")) return null;
  history.replaceState(history.state, "", url.origin + url.pathname);
  check(url.href.length <= 32_768 && url.searchParams.size === 2 && !url.hash &&
    url.searchParams.get("joyid-redirect") === "true" && url.searchParams.has("_data_"), "UnknownData");
  // The SDK callback extracts data without checking which operation returned it.
  const envelope = new URLSearchParams(url.searchParams.get("_data_")!);
  check(envelope.getAll("type").length === 1 && envelope.get("type") === DappRequestType.SignMessage &&
    envelope.getAll("data").length + envelope.getAll("error").length === 1, "UnknownData");
  let data: SignMessageResponseData;
  try { data = signMessageCallback(url.href); }
  catch (error) {
    throw new JoyIdError(error instanceof RedirectErrorWithState ? "SignatureRejected" : "InvalidWalletResponse");
  }
  check(data?.keyType === "main_key" && data.alg === -7 &&
    (data.requestNetwork === undefined || data.requestNetwork === "nervos") &&
    typeof data.state === "string" && /^[0-9a-f]{64}$/.test(data.state));
  return async (channel: HostedChannel) => {
    const point = channel.checkpoint;
    check(point?.stage === "AwaitingWalletSignature" && point.binding, "SignerConflict");
    let owner: Account, lock: string;
    try {
      owner = await account("0x" + hex(bytes(data.pubkey)));
      lock = "0x01" + owner.publicKey.slice(2) + hex(compact(bytes(data.signature))) + hex(bytes(data.message));
    } catch { throw new JoyIdError("InvalidWalletResponse"); }
    check(!("address" in data) || data.address === owner.address);
    const config = await checkProfile(owner, channel.profile);
    const { continuation, inputs, proposal } = await channel.pendingWallet(point);
    check(point.binding.channel_id === proposal.channel_id, "SignerConflict");
    const request = await signingRequest(owner, point.binding, proposal.unsigned_funding_tx, inputs);
    check(data.challenge === request.challenge &&
      data.state === await redirectState(point, continuation, owner.address, request.challenge), "SignerConflict");
    const signed = await signedFunding(owner, request, lock);
    await new ChainReader(config, new AbortController().signal).inputs(signed, inputs);
    return channel.recordFunding(point, continuation, signed);
  };
}
