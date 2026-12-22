import { check, PUDGE, RUSD, SignerError, type HostedProfile } from "./profile";
import { readJson } from "./transport";
import type { Binding, ChannelConfig } from "./channel";

export interface Script { code_hash: string; hash_type: string; args: string }
export interface OutPoint { tx_hash: string; index: string }
export interface Cell { out_point: OutPoint; output: { lock: Script; capacity: string; type: Script | null }; data: string }

export function script(input: HostedProfile["wallet"]): Script {
  return { code_hash: input.codeHash, hash_type: input.hashType, args: input.args };
}

export function matches(a: Script | null, b: Script | null) {
  return a === b || !!a && !!b && a.code_hash === b.code_hash && a.hash_type === b.hash_type && a.args === b.args;
}

interface IndexedCell {
  out_point: OutPoint;
  output: Cell["output"];
  output_data: string;
  block_number: string;
  tx_index: string;
}
export interface FundingTransaction {
  inputs: { previous_output: OutPoint; since: string }[];
  outputs: Cell["output"][];
  outputs_data: string[];
  witnesses: string[];
  cell_deps: { out_point: OutPoint; dep_type: string }[];
  version: string;
  header_deps: string[];
}
interface Receipt {
  transaction: (FundingTransaction & { hash: string }) | null;
  tx_status: { status: string; block_number?: string; block_hash?: string };
}
type LiveCell = { status: string; cell: { output: Cell["output"]; data: { content: string } } | null };
type Query = [method: string, ...params: unknown[]];
type Header = { number: string; hash: string };
interface Mined { transaction: FundingTransaction; hash: string; confirmations: number; block_hash: string }
interface PaymentScan { receipt: Receipt; funding: Mined; live: Cell; median: number }
const NEXT_SCAN_MS = 4_000;
type Observation =
  | { type: "absent"; inputs: Cell[] }
  | { type: "pending"; transaction: FundingTransaction }
  | { type: "conflict"; spender: Mined }
  | { type: "confirmed"; funding: Mined; live: Cell | null; spend: Mined | null; settlements: Mined[]; sponsors: Mined[] };

function hash(value: unknown): asserts value is string {
  check(typeof value === "string" && /^0x[0-9a-f]{64}$/.test(value), "ChainConflict");
}
function quantity(value: unknown) {
  check(typeof value === "string" && /^0x(0|[1-9a-f][0-9a-f]{0,15})$/.test(value), "ChainConflict");
  const amount = Number(value);
  check(Number.isSafeInteger(amount), "ChainConflict");
  return amount;
}

// The independent RPC is part of the enrolled profile. Only outpoints, transaction
// hashes and public search scripts go to it, never a tenant token or wallet witness.
export class ChainReader {
  private id = 0;
  private anchors = new Map<string, string>();
  private tip = 0;
  private readonly deadline = Date.now() + 30_000;
  private readonly signal: AbortSignal;
  private retried = false;
  private tipHeader?: { binding: Binding; at: number; header: Header; receipt: Receipt };
  private early?: { binding: Binding; at: number; scan: PaymentScan };

  constructor(private readonly config: { rpc: string; policy?: Pick<ChannelConfig["policy"], "commitment_lock"> },
    private readonly session: AbortSignal) {
    this.signal = AbortSignal.any([session, AbortSignal.timeout(30_000)]);
  }

  private async rpc<T>(method: string, ...params: unknown[]): Promise<T> {
    const [result] = await this.read<[T]>([method, ...params]);
    return result;
  }

  private async read<T extends unknown[]>(...queries: { [K in keyof T]: Query }): Promise<T> {
    const calls = queries.map(([method, ...params]) => ({ jsonrpc: "2.0", id: ++this.id, method, params }));
    if (this.id > 256 || Date.now() >= this.deadline || this.signal.aborted) throw new SignerError("Unavailable", "chain");
    const signal = AbortSignal.any([this.signal, AbortSignal.timeout(10_000)]);
    try {
      const response = await fetch(this.config.rpc, {
        method: "POST", headers: { "Content-Type": "application/json" },
        redirect: "error", cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer",
        signal, body: JSON.stringify(calls.length === 1 ? calls[0] : calls),
      });
      if (response.status === 429) throw new SignerError("SlowDown");
      if (response.status === 408 || response.status >= 500) throw new SignerError("Unavailable", "chain");
      check(response.ok, "UnknownData");
      const body = await readJson(response);
      const replies = calls.length === 1 ? [body] : body;
      check(Array.isArray(replies) && replies.length === calls.length, "UnknownData");
      // Batch responses may be reordered. An omitted, repeated or foreign
      // id must never substitute one block hash for another.
      const results = calls.map(({ id }) => {
        const item = replies.find(reply => reply?.id === id);
        check(item?.jsonrpc === "2.0" && Object.keys(item).length === 3 && Object.hasOwn(item, "result"), "UnknownData");
        return item.result;
      });
      check(!signal.aborted && Date.now() < this.deadline, "Unavailable");
      return results as T;
    } catch (error) {
      if (error instanceof SignerError && error.reason !== "Unavailable") throw error;
      // One extra read per scan, at the same RPC and within the original
      // anchor deadline. A malformed response or a chain conflict is final.
      if (this.retried || this.signal.aborted || Date.now() >= this.deadline || globalThis.navigator?.onLine === false) {
        throw new SignerError("Unavailable", "chain");
      }
      this.retried = true;
      return this.read<T>(...queries);
    }
  }

  private async anchorTip() {
    // Both queries are public. Verify the network before sending a wallet
    // script or outpoint, and pin the height and hash from the same header.
    const [genesis, header] = await this.read<[string, Header]>(["get_block_hash", "0x0"], ["get_tip_header"]);
    check(genesis === PUDGE, "ScopeMismatch");
    this.tip = quantity(header?.number);
    check(this.tip > 0, "ChainConflict");
    hash(header.hash);
    this.anchors.clear();
    this.anchors.set(header.number, header.hash);
    return genesis;
  }

  private async verifyAnchors() {
    const anchors = [...this.anchors];
    check(anchors.length > 0, "ChainConflict");
    for (let i = 0; i < anchors.length; i += 4) {
      const group = anchors.slice(i, i + 4);
      const queries = group.map(([height]): Query => ["get_block_hash", height]);
      const last = i + group.length === anchors.length;
      if (last) queries.push(["get_tip_block_number"]);
      const replies = await this.read<string[]>(...queries);
      check(group.every(([, block], j) => replies[j] === block), "ChainConflict");
      if (last) check(quantity(replies[group.length]) >= this.tip, "ChainConflict");
    }
  }

  private liveQuery(point: OutPoint, pool: boolean): Query {
    hash(point?.tx_hash);
    check(quantity(point.index) <= 0xffffffff, "UnknownData");
    return ["get_live_cell", { tx_hash: point.tx_hash, index: point.index }, true, pool];
  }

  private async live(point: OutPoint, pool = false): Promise<Cell | null> {
    const [result] = await this.read<[LiveCell]>(this.liveQuery(point, pool));
    return this.cell(point, result);
  }

  private cell(point: OutPoint, result: LiveCell): Cell | null {
    if ((result?.status === "dead" || result?.status === "unknown") && result.cell === null) return null;
    check(result?.status === "live" && result.cell?.output && typeof result.cell.data?.content === "string", "ChainConflict");
    return { out_point: point, output: result.cell.output, data: result.cell.data.content };
  }

  private async liveInputs(points: OutPoint[]) {
    const cells: (Cell | null)[] = [];
    for (let i = 0; i < points.length; i += 4) {
      const group = points.slice(i, i + 4);
      const queries = group.map(point => this.liveQuery(point, true));
      const replies = await this.read<LiveCell[]>(...queries);
      cells.push(...group.map((point, j) => this.cell(point, replies[j])));
    }
    return cells;
  }

  // The fixed secp group and upgradeable code must be live at the same
  // anchored tip. Check the group first in the returned dependency order.
  async walletDependencies(types: Script[], group?: OutPoint) {
    const count = types.length + (group ? 1 : 0);
    check(count > 0 && count <= 64);
    await this.anchorTip();
    const checks = types.map(async type => {
      const search = { script: type, script_type: "type", script_search_mode: "exact", with_data: false };
      const result = await this.rpc<{ objects: IndexedCell[] }>("get_cells", search, "asc", "0x2");
      check(Array.isArray(result?.objects) && result.objects.length === 1, "ChainConflict");
      const item = result.objects[0];
      check(matches(item.output?.type, type) && quantity(item.block_number) <= this.tip, "ChainConflict");
      const { tx_hash, index } = item.out_point;
      hash(tx_hash);
      check(quantity(index) <= 0xffffffff, "UnknownData");
      const out_point = { tx_hash, index };
      const live = await this.rpc<{ status: string; cell?: { output: Cell["output"] } }>(
        "get_live_cell", out_point, false, true);
      check(live?.status === "live" && matches(live.cell?.output?.type ?? null, type), "ChainConflict");
      return { out_point, dep_type: "code" };
    });
    if (group) checks.unshift(this.depGroup(group));
    const deps = await Promise.all(checks);
    await this.verifyAnchors();
    return deps;
  }

  private async depGroup(point: OutPoint) {
    const live = await this.rpc<{ status: string; cell?: { output: Cell["output"] } }>(
      "get_live_cell", point, false, true);
    check(live?.status === "live" && live.cell?.output?.type === null, "ChainConflict");
    return { out_point: point, dep_type: "dep_group" };
  }

  async fundingCells(wallet: Script) {
    await this.anchorTip();
    const search = { script: wallet, script_type: "lock", script_search_mode: "exact", with_data: true };
    const cells: Cell[] = [];
    const points = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 8; page++) {
      const result: { objects: IndexedCell[]; last_cursor: string } =
        await this.rpc("get_cells", search, "asc", "0x20", ...(cursor ? [cursor] : []));
      check(Array.isArray(result?.objects) && result.objects.length <= 32, "UnknownData");
      const selected: IndexedCell[] = [];
      for (const item of result.objects) {
        const { out_point, output, output_data, block_number, tx_index } = item;
        hash(out_point?.tx_hash);
        const id = out_point.tx_hash + ":" + out_point.index;
        check(quantity(out_point.index) <= 0xffffffff && !points.has(id) &&
          quantity(block_number) <= this.tip && matches(output?.lock, wallet), "ChainConflict");
        points.add(id);
        // Cellbase maturity, arbitrary data and other UDTs are out of scope.
        if (quantity(tx_index) === 0 || (output.type === null ? output_data !== "0x" :
          !matches(output.type, script(RUSD)))) continue;
        check(typeof output_data === "string" && (output.type === null || /^0x[0-9a-f]{32}$/.test(output_data)) &&
          typeof output.capacity === "string" && /^0x[1-9a-f][0-9a-f]{0,15}$/.test(output.capacity), "UnknownData");
        selected.push(item);
      }
      const liveCells = await this.liveInputs(selected.map(item => item.out_point));
      for (const [index, live] of liveCells.entries()) {
        const { output, output_data } = selected[index];
        check(live && matches(live.output.lock, wallet) && matches(live.output.type, output.type) &&
          live.output.capacity === output.capacity && live.data === output_data, "ChainConflict");
        cells.push(live);
      }
      if (result.objects.length < 32) {
        await this.verifyAnchors();
        return cells;
      }
      cursor = result.last_cursor;
      check(typeof cursor === "string" && /^0x([0-9a-f]{2}){1,512}$/.test(cursor) &&
        !cursors.has(cursor), "ChainConflict");
      cursors.add(cursor);
    }
    throw new SignerError("Unavailable");
  }

  async inputs(tx: FundingTransaction, expected?: Cell[]) {
    check(Array.isArray(tx?.inputs) && tx.inputs.length > 0 && tx.inputs.length <= 64, "UnknownData");
    check(!expected || expected.length === tx.inputs.length, "ChainConflict");
    const genesis = await this.anchorTip();
    const inputs: Cell[] = [];
    for (const cell of await this.liveInputs(tx.inputs.map(input => input.previous_output))) {
      check(cell, "ChainConflict");
      if (expected) {
        const saved = expected[inputs.length];
        check(saved.out_point.tx_hash === cell.out_point.tx_hash && saved.out_point.index === cell.out_point.index &&
          saved.output.capacity === cell.output.capacity && matches(saved.output.lock, cell.output.lock) &&
          matches(saved.output.type, cell.output.type) && saved.data === cell.data, "ChainConflict");
      }
      inputs.push(cell);
    }
    await this.verifyAnchors();
    return { genesis, inputs };
  }

  private async locate(id: string) {
    hash(id);
    const result = await this.rpc<Receipt | null>("get_transaction", id);
    return this.located(id, result);
  }

  private located(id: string, result: Receipt | null) {
    if (result === null || (["unknown", "rejected"].includes(result?.tx_status?.status) &&
        result.transaction === null && result.tx_status.block_hash == null && result.tx_status.block_number == null)) {
      return null;
    }
    check(result.transaction?.hash === id, "ChainConflict");
    const { hash: txHash, ...transaction } = result.transaction;
    const { status, block_number, block_hash } = result.tx_status;
    if (status === "pending" || status === "proposed") {
      check(block_number == null && block_hash == null, "ChainConflict");
      return { transaction };
    }
    check(status === "committed" && block_number, "ChainConflict");
    hash(block_hash);
    const height = quantity(block_number);
    check(height > 0 && height <= this.tip &&
      (!this.anchors.has(block_number) || this.anchors.get(block_number) === block_hash), "ChainConflict");
    this.anchors.set(block_number, block_hash);
    return { transaction, hash: txHash, block_hash, confirmations: this.tip - height + 1 };
  }

  // A missing cell cannot identify its spender. Indexer results only locate
  // candidates. The signer hashes each transaction and checks the actual input.
  private async spender(point: OutPoint, lock: Script): Promise<Mined | null> {
    const search = { script: lock, script_type: "lock", script_search_mode: "exact", group_by_transaction: false };
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 4; page++) {
      const result: { objects: { io_type: string; tx_hash: string }[]; last_cursor: string } =
        await this.rpc("get_transactions", search, "desc", "0x20", ...(cursor ? [cursor] : []));
      check(Array.isArray(result?.objects) && result.objects.length <= 32, "UnknownData");
      for (const item of result.objects) {
        if (item.io_type !== "input" || seen.has(item.tx_hash)) continue;
        seen.add(item.tx_hash);
        const tx = await this.locate(item.tx_hash);
        if (tx?.hash && tx.transaction.inputs.some(i => i.previous_output.tx_hash === point.tx_hash &&
            i.previous_output.index === point.index)) return tx;
      }
      if (result.objects.length < 32) break;
      check(typeof result.last_cursor === "string" && /^0x([0-9a-f]{2})+$/.test(result.last_cursor) &&
        result.last_cursor !== cursor, "UnknownData");
      cursor = result.last_cursor;
    }
    return null;
  }

  private async observe(binding: Binding, inputs: Cell[]): Promise<Observation> {
    const original = await this.locate(binding.funding_tx_hash);
    if (!original) {
      const current: Cell[] = [];
      const live = await this.liveInputs(inputs.map(input => input.out_point));
      for (const [index, cell] of live.entries()) {
        if (cell) current.push(cell);
        else {
          const input = inputs[index];
          const spender = await this.spender(input.out_point, input.output.lock);
          if (spender && spender.hash !== binding.funding_tx_hash) return { type: "conflict", spender };
        }
      }
      check(current.length === inputs.length, "ChainConflict");
      return { type: "absent", inputs: current };
    }
    if (!original.hash) return { type: "pending", transaction: original.transaction };
    const point = { tx_hash: original.hash, index: "0x0" };
    const live = await this.live(point);
    const spend = live ? null : await this.spender(point, original.transaction.outputs[0].lock);
    const settlements: Mined[] = [];
    check(this.config.policy);
    const commitment = this.config.policy.commitment_lock;
    const queue = spend ? [spend] : [];
    const seen = new Set(queue.map(tx => tx.hash));
    for (const tx of queue) {
      for (const [i, output] of tx.transaction.outputs.entries()) {
        if (output.lock.code_hash !== commitment.code_hash || output.lock.hash_type !== commitment.hash_type) continue;
        const child = await this.spender({ tx_hash: tx.hash, index: "0x" + i.toString(16) }, output.lock);
        if (child && !seen.has(child.hash)) {
          seen.add(child.hash);
          settlements.push(child);
          queue.push(child);
        }
      }
    }
    const sponsors = new Map<string, Mined>();
    for (const tx of settlements) {
      for (const { previous_output } of tx.transaction.inputs.slice(1)) {
        const id = previous_output.tx_hash;
        if (sponsors.has(id)) continue;
        const source = await this.locate(id);
        if (source?.hash) sponsors.set(id, source);
      }
    }
    return { type: "confirmed", funding: original, live, spend, settlements, sponsors: [...sponsors.values()] };
  }

  async scan(binding: Binding, inputs: Cell[]) {
    check(inputs.length > 0 && inputs.length <= 64, "UnknownData");
    const genesis = await this.anchorTip();
    const observation = await this.observe(binding, inputs);
    await this.verifyAnchors();
    return { genesis, observation };
  }

  // Locate the commitment from the enrolled funding outpoint. An LSP
  // template alone cannot select an input or establish its relative age.
  async payout(binding: Binding) {
    const genesis = await this.anchorTip();
    const tip = this.anchors.values().next().value;
    hash(tip);
    const view = await this.observe(binding, []);
    check(view.type === "confirmed" && view.spend && !view.live && view.settlements.length <= 1, "ChainConflict");
    const parent = view.settlements[0] ?? view.spend;
    const epoch = async (block: string, number: number) => {
      const header = await this.rpc<{ hash: string; number: string; epoch: string }>("get_header", block);
      check(header?.hash === block && quantity(header.number) === number, "ChainConflict");
      return quantity(header.epoch);
    };
    const [live, mined_epoch, tip_epoch, time] = await Promise.all([
      this.live({ tx_hash: parent.hash, index: "0x0" }, true),
      epoch(parent.block_hash, this.tip - parent.confirmations + 1),
      epoch(tip, this.tip), this.rpc("get_block_median_time", tip),
    ]);
    check(live && quantity(time) > 0, "ChainConflict");
    await this.verifyAnchors();
    return { genesis, spend: view.spend, child: view.settlements[0] ?? null, live, mined_epoch, tip_epoch, median: quantity(time) };
  }

  // The final tip can start one more scan during the signing request
  // recheck. A conflicting read must stop the current handoff as well.
  async nextPayment(binding: Binding, signal: AbortSignal) {
    const next = new ChainReader(this.config, signal);
    const tip = this.tipHeader;
    this.tipHeader = undefined;
    check(tip && tip.binding.channel_id === binding.channel_id && tip.binding.funding_tx_hash === binding.funding_tx_hash,
      "SignerConflict");
    // A slow signer still needs the current pool and block checks. Only
    // reusing this work on the next turn depends on the elapsed time.
    next.early = { binding: tip.binding, at: tip.at,
      scan: await next.paymentCells(binding, tip.header, tip.receipt) };
    return next;
  }

  private async paymentCells(binding: Binding, header: Header, committed?: Receipt): Promise<PaymentScan> {
    hash(binding.funding_tx_hash);
    this.tip = quantity(header?.number);
    check(this.tip > 0, "ChainConflict");
    hash(header.hash);
    this.anchors.clear();
    this.anchors.set(header.number, header.hash);
    const point = { tx_hash: binding.funding_tx_hash, index: "0x0" };
    // The funding transaction is immutable at its block hash. Only carry it
    // forward if the final canonicality check includes that block every time.
    const heights = committed ? [...new Set([header.number, committed.tx_status.block_number!])] : [];
    const [source, cell, time, ...blocks] = await this.read<[string | Receipt | null, LiveCell, string, ...string[]]>(
      committed ? ["get_block_hash", "0x0"] : ["get_transaction", point.tx_hash],
      ["get_live_cell", point, true, true], ["get_block_median_time", header.hash],
      ...heights.map((height): Query => ["get_block_hash", height]));
    if (committed) check(source === PUDGE, "ScopeMismatch");
    const receipt = committed ?? source;
    check(receipt && typeof receipt === "object", "ChainConflict");
    const funding = this.located(point.tx_hash, receipt);
    const live = this.cell(point, cell);
    check(funding?.hash && live && heights.every((height, i) => blocks[i] === this.anchors.get(height)), "ChainConflict");
    const output = funding.transaction.outputs?.[0];
    check(output && live.data === funding.transaction.outputs_data?.[0] && live.output.capacity === output.capacity &&
      matches(live.output.lock, output.lock) && matches(live.output.type, output.type), "ChainConflict");
    const median = quantity(time);
    check(median > 0, "ChainConflict");
    return { receipt, funding, live, median };
  }

  async payment(binding: Binding) {
    this.tipHeader = undefined;
    const early = this.early;
    this.early = undefined;
    let scan: PaymentScan | undefined;
    if (early) {
      check(early.binding.channel_id === binding.channel_id && early.binding.funding_tx_hash === binding.funding_tx_hash,
        "SignerConflict");
      const age = Date.now() - early.at;
      if (age >= 0 && age < NEXT_SCAN_MS) scan = early.scan;
    }
    // A suspended tab may outlive the entire speculative read. A new scan
    // gets its own deadline while still respecting the original logout signal.
    const reader = early && !scan ? new ChainReader(this.config, this.session) : this;
    const { at, header, receipt, observation, median } = await reader.observePayment(binding, scan);
    this.tipHeader = { binding: { ...binding }, at, header, receipt };
    return { chain: { genesis: PUDGE, observation }, median };
  }

  private async observePayment(binding: Binding, scan?: PaymentScan) {
    if (!scan) {
      const [genesis, header] = await this.read<[string, Header]>(["get_block_hash", "0x0"], ["get_tip_header"]);
      check(genesis === PUDGE, "ScopeMismatch");
      scan = await this.paymentCells(binding, header);
    }
    const { receipt, funding, live, median } = scan;
    const anchors = [...this.anchors];
    const at = Date.now();
    const [tip, cell, ...blocks] = await this.read<[Header, LiveCell, ...string[]]>(
      ["get_tip_header"], ["get_live_cell", live.out_point, true, true],
      ...anchors.map(([height]): Query => ["get_block_hash", height]));
    hash(tip?.hash);
    check(quantity(tip.number) >= this.tip && (!this.anchors.has(tip.number) || this.anchors.get(tip.number) === tip.hash) &&
      anchors.every(([, block], i) => blocks[i] === block), "ChainConflict");
    const final = this.cell(live.out_point, cell);
    check(final && final.data === live.data && final.output.capacity === live.output.capacity &&
      matches(final.output.lock, live.output.lock) && matches(final.output.type, live.output.type), "ChainConflict");
    const observation = { type: "confirmed", funding, live, spend: null, settlements: [] };
    return { at, header: tip, receipt, observation, median };
  }
}
