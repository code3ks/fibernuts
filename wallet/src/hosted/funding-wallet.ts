import { ccc } from "@ckb-ccc/ccc";
import { ChainReader, matches, script, type Cell, type FundingTransaction } from "./chain";
import type { ChannelConfig, Checkpoint, HostedChannel, PayoutReview } from "./channel";
import { payoutRequest, signingRequest, walletResult, type SigningRequest } from "./funding-transaction";
import { check, randomId, RUSD, type HostedProfile } from "./profile";
import { provider, recoveryCapacity } from "./provider";

export class WalletError extends Error {
  constructor(readonly reason: "ProviderMissing" | "ProviderDisconnected" | "SignatureRejected" | "WalletTimeout" |
    "PopupBlocked" | "InvalidWalletResponse") {
    super(reason);
  }
}

export function returnPage() {
  const url = new URL(location.href);
  check(window.isSecureContext && !url.username && !url.password);
  return url.origin + url.pathname;
}

// RC2's SDK pads shutdown args to 58 bytes. Each script consumes its code
// hash, hash type and args. The capacity field is 8 bytes and RUSD uses 16.
export function fundingPlan(cells: Cell[], amount: string,
  policy: Pick<ChannelConfig["policy"], "minimum_shutdown_fee" | "max_fee" | "max_reserve">,
  lockArgs: 20 | 22 = 22) {
  check(typeof amount === "string" && /^[1-9][0-9]{0,38}$/.test(amount) && BigInt(amount) < 1n << 128n);
  const target = BigInt(amount);
  const occupied = (args: number) => BigInt(8 + 33 + args + 33 + 32 + 16) * 100_000_000n;
  const plainCell = BigInt(8 + 33 + lockArgs) * 100_000_000n;
  const cap = BigInt(policy.max_fee);
  const reserve = occupied(58) + BigInt(policy.minimum_shutdown_fee);
  check(reserve <= BigInt(policy.max_reserve));
  const selected: Cell[] = [];
  let rusd = 0n, capacity = 0n;
  for (const cell of cells) {
    if (!matches(cell.output.type, script(RUSD))) continue;
    check(/^0x[0-9a-f]{32}$/.test(cell.data), "UnknownData");
    check(BigInt(cell.output.capacity) >= occupied(lockArgs), "InsufficientCapacity");
    rusd += ccc.numLeFromBytes(cell.data);
    capacity += BigInt(cell.output.capacity);
    selected.push(cell);
    if (rusd >= target) break;
  }
  check(rusd >= target && rusd < 1n << 128n, "InsufficientRUSD");
  const changeCapacity = rusd > target ? occupied(lockArgs) : 0n;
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
  // Budget for one usable recovery output when the wallet only has
  // fragmented plain cells. RC2 selects its own inputs, so the monitor
  // must still confirm the actual change or a separate live reserve.
  const spare = cells.filter(cell => !selected.includes(cell) && cell.output.type === null && cell.data === "0x");
  if (!spare.some(cell => BigInt(cell.output.capacity) >= recoveryCapacity)) {
    for (const cell of spare) {
      if (capacity >= minimum + recoveryCapacity + cap || selected.length === 64) break;
      check(BigInt(cell.output.capacity) >= plainCell, "InsufficientCapacity");
      selected.push(cell);
      capacity += BigInt(cell.output.capacity);
    }
  }
  const plainChangeMinimum = capacity > minimum + cap ? plainCell : 0n;
  const available = capacity - minimum - plainChangeMinimum;
  check(available > 0n && capacity < 1n << 64n && selected.length <= 64, "InsufficientCapacity");
  return { selected, amount, reserve, changeCapacity, plainChangeMinimum, changeRusd: rusd - target,
    capacity, feeBudget: available < cap ? available : cap };
}

// A delayed payout needs one plain live cell. Only plain change or an
// untouched cell qualifies. The monitor checks Fiber's final selection.
export function checkRecoveryCapacity(cells: Cell[], plan: ReturnType<typeof fundingPlan>) {
  const change = plan.capacity - plan.reserve - plan.changeCapacity - plan.feeBudget;
  check(change >= recoveryCapacity || cells.some(cell => !plan.selected.includes(cell) &&
    cell.output.type === null && cell.data === "0x" && BigInt(cell.output.capacity) >= recoveryCapacity),
  "InsufficientRecovery");
}

interface Review {
  channel: HostedChannel;
  session: symbol;
  point: Checkpoint;
  expires: number;
  ticket: string;
}

export interface AccountProof { signature: string; key?: string; assertion?: string }

interface FundingPrompt {
  sign(tx: ccc.Transaction): Promise<ccc.Transaction>;
  close(): void;
}

interface Connection {
  signer: ccc.Signer;
  address: string;
  wallet: HostedProfile["wallet"];
  witnessSize: 65 | 85 | 129;
  accountProof(message: string, signature: string): Promise<AccountProof>;
  connected(): Promise<void>;
  verifyProfile(profile: HostedProfile, signal?: AbortSignal): Promise<ChannelConfig>;
  signedFunding(request: SigningRequest, lock: string): Promise<FundingTransaction>;
  prompt?(): FundingPrompt;
  redirect?(point: Checkpoint, continuation: string, challenge: string, url: string): Promise<() => void>;
  timeout?(error: unknown): boolean;
}

export class FundingWallet {
  readonly #connection: Connection;
  #review?: Review;
  #busy = false;
  #closed = false;
  #unsubscribe?: () => void;

  protected constructor(connection: Connection) {
    this.#connection = connection;
  }

  get address() { return this.#connection.address; }
  get lock() { return { ...this.#connection.wallet }; }

  onReplaced(listener: () => void) {
    this.#unsubscribe?.();
    this.#unsubscribe = this.#connection.signer.onReplaced(() => {
      // CCC unregisters its own listeners after delivering this event.
      this.#unsubscribe = undefined;
      this.#closed = true;
      this.#review = undefined;
      listener();
    });
  }

  invalidate() {
    this.#closed = true;
    this.#review = undefined;
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
  }

  async disconnect() {
    this.invalidate();
    await this.#connection.signer.disconnect();
  }

  protected async checkConnection() {
    if (this.#closed) throw new WalletError("ProviderDisconnected");
    await this.#connection.connected();
    if (this.#closed) throw new WalletError("ProviderDisconnected");
  }

  async verifyProfile(profile: HostedProfile, signal?: AbortSignal) {
    await this.checkConnection();
    const config = await this.#connection.verifyProfile(profile, signal);
    await this.checkConnection();
    return config;
  }

  async signIn(message: string) {
    check(!this.#busy && !this.#closed && !this.#review, "Busy");
    returnPage();
    this.#busy = true;
    try {
      // A popup retry needs the original click. Do all network checks before this call.
      let result: string;
      try { result = await this.#connection.signer.signMessageRaw(message); }
      catch (error) {
        await this.checkConnection();
        if (error instanceof WalletError && error.reason === "PopupBlocked") throw error;
        throw new WalletError(this.#connection.timeout?.(error) ? "WalletTimeout" : "SignatureRejected");
      }
      await this.checkConnection();
      try { return await this.#connection.accountProof(message, result); }
      catch { throw new WalletError("InvalidWalletResponse"); }
    } finally { this.#busy = false; }
  }

  async discover(channel: HostedChannel, amount: string, signal = new AbortController().signal) {
    const config = await this.verifyProfile(channel.profile, signal);
    const cells = await new ChainReader(config, signal).fundingCells(script(this.lock));
    await this.checkConnection();
    const args = ccc.bytesFrom(this.lock.args).length;
    check(args === 20 || args === 22);
    const plan = fundingPlan(cells, amount, config.policy, args);
    if (channel.profile.origin === provider.origin) checkRecoveryCapacity(cells, plan);
    return plan;
  }

  // RC2 selects its own inputs. The estimate cannot authorize a proposal.
  async open(channel: HostedChannel, expected: Checkpoint) {
    const intent = channel.intent;
    check(intent && expected.operation === intent.operation && expected.stage === "FundingReview", "SignerConflict");
    await this.discover(channel, intent.amount);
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
    if (this.#closed) throw new WalletError("ProviderDisconnected");
    check(review.intent.expires > Date.now(), "ReapprovalRequired");
    const ticket = randomId();
    check(session === channel.session, "SignerConflict");
    this.#review = { ticket, channel, session, point, expires: review.intent.expires };
    return { ...review, ticket, address: this.address, profile,
      outpoint: { tx_hash: review.binding.funding_tx_hash, index: "0x0" },
      recovery: "Keep this device and its channel signer. Your funding wallet alone cannot recover the channel." };
  }

  async #signTransaction(request: SigningRequest, prompt?: FundingPrompt) {
    const connection = this.#connection;
    let returned: ccc.Transaction;
    try {
      returned = await (prompt ? prompt.sign(request.tx) : connection.signer.signOnlyTransaction(request.tx));
    } catch (error) {
      await this.checkConnection();
      if (connection.timeout?.(error)) throw new WalletError("WalletTimeout");
      throw new WalletError("SignatureRejected");
    }
    const signed = await connection.signedFunding(request, walletResult(request, returned));
    await this.checkConnection();
    return signed;
  }

  async signPayout(channel: HostedChannel, point: Checkpoint, approved: PayoutReview) {
    check(!this.#closed && !this.#busy && !this.#review, "Busy");
    const review = structuredClone(approved);
    check(review.wallet_input && !review.replay && review.expires_at_ms > Date.now(), "ReapprovalRequired");
    const session = channel.session;
    this.#busy = true;
    let prompt: FundingPrompt | undefined;
    try {
      prompt = this.#connection.prompt?.();
      await this.verifyProfile(channel.profile);
      return await channel.submitPayout(point, review, async commitment => {
        const request = await payoutRequest(this.lock, review, commitment, this.#connection.witnessSize);
        await this.checkConnection();
        check(channel.session === session && review.expires_at_ms > Date.now(), "ReapprovalRequired");
        const signed = await this.#signTransaction(request, prompt);
        check(channel.session === session && review.expires_at_ms > Date.now(), "ReapprovalRequired");
        return signed.witnesses[1];
      });
    } finally {
      prompt?.close();
      this.#busy = false;
    }
  }

  async sign(ticket: string, method: "popup" | "redirect" = "popup") {
    check(!this.#busy, "Busy");
    const review = this.#review;
    check(review && review.ticket === ticket && (method === "popup" || (method === "redirect" && this.#connection.redirect)), "SignerConflict");
    this.#review = undefined;
    this.#busy = true;
    let prompt: FundingPrompt | undefined;
    try {
      const { channel, expires, session } = review;
      const current = () => {
        check(!this.#closed && session === channel.session, "SignerConflict");
        check(expires > Date.now(), "ReapprovalRequired");
      };
      current();
      if (method === "popup") prompt = this.#connection.prompt?.();
      await this.verifyProfile(channel.profile);
      current();
      const { proposal, inputs, continuation } = await channel.walletRequest(review.point, true);
      const point = channel.checkpoint!;
      check(point.binding?.channel_id === proposal.channel_id && point.stage === "AwaitingWalletSignature", "SignerConflict");
      const connection = this.#connection;
      const request = await signingRequest(this.lock, point.binding, proposal.unsigned_funding_tx,
        inputs, connection.witnessSize);
      await this.checkConnection();
      const url = returnPage();
      if (method === "redirect") {
        const redirect = await connection.redirect!(point, continuation, request.challenge, url);
        current();
        redirect();
        return point;
      }
      current();
      const signed = await this.#signTransaction(request, prompt);
      current();
      return await channel.recordFunding(point, continuation, signed);
    } finally {
      prompt?.close();
      this.#busy = false;
    }
  }
}
