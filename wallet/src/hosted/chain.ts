import { check, PUDGE, SignerError } from "./profile";
import { readJson } from "./transport";
import type { Binding, ChannelConfig } from "./channel";

export interface Script { code_hash: string; hash_type: string; args: string }
export interface OutPoint { tx_hash: string; index: string }
export interface Cell { out_point: OutPoint; output: { lock: Script; capacity: string; type: Script | null }; data: string }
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
interface Mined { transaction: FundingTransaction; hash: string; confirmations: number; block_hash: string }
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

  constructor(private readonly config: { rpc: string; policy: Pick<ChannelConfig["policy"], "commitment_lock"> },
    session: AbortSignal) {
    this.signal = AbortSignal.any([session, AbortSignal.timeout(30_000)]);
  }

  private async rpc<T>(method: string, ...params: unknown[]): Promise<T> {
    const id = ++this.id;
    check(id <= 256 && Date.now() < this.deadline && !this.signal.aborted, "Unavailable");
    try {
      const response = await fetch(this.config.rpc, {
        method: "POST", headers: { "Content-Type": "application/json" },
        redirect: "error", cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer",
        signal: this.signal, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      });
      check(response.ok, "Unavailable");
      const body = await readJson(response) as { jsonrpc: string; id: number; result: T };
      check(body?.jsonrpc === "2.0" && body.id === id && Object.keys(body).length === 3 &&
        Object.hasOwn(body, "result"), "UnknownData");
      check(!this.signal.aborted && Date.now() < this.deadline, "Unavailable");
      return body.result;
    } catch (e) { throw e instanceof SignerError ? e : new SignerError("Unavailable"); }
  }

  private async anchorTip() {
    const genesis = await this.rpc<string>("get_block_hash", "0x0");
    check(genesis === PUDGE, "ScopeMismatch");
    const height = await this.rpc<string>("get_tip_block_number");
    this.tip = quantity(height);
    check(this.tip > 0, "ChainConflict");
    // Live inputs have no mined transaction to anchor. Recheck the original
    // tip at its height even if the chain grows during the scan.
    const block = await this.rpc<string>("get_block_hash", height);
    hash(block);
    this.anchors.clear();
    this.anchors.set(height, block);
    return genesis;
  }

  private async verifyAnchors() {
    for (const [height, block] of this.anchors) {
      check(await this.rpc("get_block_hash", height) === block, "ChainConflict");
    }
    check(quantity(await this.rpc("get_tip_block_number")) >= this.tip, "ChainConflict");
  }

  private async live(point: OutPoint): Promise<Cell | null> {
    hash(point?.tx_hash);
    check(quantity(point.index) <= 0xffffffff, "UnknownData");
    const result = await this.rpc<{ status: string; cell: { output: Cell["output"]; data: { content: string } } | null }>(
      "get_live_cell", { tx_hash: point.tx_hash, index: point.index }, true);
    if ((result?.status === "dead" || result?.status === "unknown") && result.cell === null) return null;
    check(result?.status === "live" && result.cell?.output && typeof result.cell.data?.content === "string", "ChainConflict");
    return { out_point: point, output: result.cell.output, data: result.cell.data.content };
  }

  async inputs(tx: FundingTransaction) {
    check(Array.isArray(tx?.inputs) && tx.inputs.length > 0 && tx.inputs.length <= 64, "UnknownData");
    const genesis = await this.anchorTip();
    const inputs: Cell[] = [];
    for (const input of tx.inputs) {
      const cell = await this.live(input.previous_output);
      check(cell, "ChainConflict");
      inputs.push(cell);
    }
    await this.verifyAnchors();
    return { genesis, inputs };
  }

  private async locate(id: string) {
    hash(id);
    const result = await this.rpc<Receipt | null>("get_transaction", id);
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
      for (const input of inputs) {
        const cell = await this.live(input.out_point);
        if (cell) current.push(cell);
        else {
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
}
