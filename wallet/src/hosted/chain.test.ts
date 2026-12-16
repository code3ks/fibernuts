import { afterEach, describe, expect, it, vi } from "vitest";
import { ChainReader, type Cell, type FundingTransaction, type OutPoint } from "./chain";
import { PUDGE } from "./profile";

const id = (c: string) => "0x" + c.repeat(64);
const binding = { channel_id: id("c"), funding_tx_hash: id("a") };
const lock = { code_hash: id("2"), hash_type: "type", args: "0x1234" };
const config = { rpc: "https://chain.invalid", policy: { commitment_lock: { ...lock, code_hash: id("3") } } };
const point = (tx_hash: string, index = "0x0") => ({ tx_hash, index });
const coin: Cell = { out_point: point(id("1"), "0x1"), output: { lock, capacity: "0x1234", type: null }, data: "0x" };

function transaction(input: OutPoint): FundingTransaction {
  return { inputs: [{ previous_output: input, since: "0x0" }], outputs: [coin.output],
    outputs_data: [coin.data], witnesses: ["0xaabbccdd"], cell_deps: [], version: "0x0", header_deps: [] };
}

const mined = (hash: string, input: OutPoint) => ({
  transaction: { hash, ...transaction(input) },
  tx_status: { status: "committed", block_hash: id("4"), block_number: "0x10" },
});

function reader(reply: (method: string, param: unknown) => unknown) {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe(config.rpc);
    expect(init).toMatchObject({ method: "POST", cache: "no-store", redirect: "error",
      credentials: "omit", referrerPolicy: "no-referrer", headers: { "Content-Type": "application/json" } });
    const raw = String(init.body);
    expect(raw).not.toContain("aabbccdd");
    expect(raw).not.toContain(binding.channel_id);
    const { method, id, params } = JSON.parse(raw);
    const result = reply(method, params[0]) ?? (method === "get_tip_block_number" ? "0x13" :
      method === "get_block_hash" ? params[0] === "0x0" ? PUDGE : "0x" + "4".repeat(64) : null);
    return Response.json({ jsonrpc: "2.0", id, result });
  }));
  return new ChainReader(config, new AbortController().signal);
}

afterEach(() => vi.unstubAllGlobals());

describe("independent CKB observations", () => {
  it("checks the genesis before sending any public outpoints", async () => {
    const chain = reader(() => id("0"));
    await expect(chain.inputs(transaction(coin.out_point))).rejects.toMatchObject({ reason: "ScopeMismatch" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("needs every input to be live before returning absence", async () => {
    const chain = reader(method => method === "get_live_cell" ? { status: "live",
      cell: { output: coin.output, data: { content: coin.data } } } : null);
    expect((await chain.scan(binding, [coin])).observation).toEqual({ type: "absent", inputs: [coin] });
  });

  it.each(["proposal", "retry"])("rejects a replaced tip during %s input checks", async step => {
    let block = 0;
    const chain = reader((method, param) => {
      if (method === "get_live_cell") return { status: "live", cell: { output: coin.output, data: { content: coin.data } } };
      if (method === "get_block_hash" && param === "0x13") return id(String(++block));
    });
    const read = step === "proposal" ? chain.inputs(transaction(coin.out_point)) : chain.scan(binding, [coin]);
    await expect(read).rejects.toMatchObject({ reason: "ChainConflict" });
  });

  it("never treats a missing cell or a different index as proof of a competing spend", async () => {
    const chain = reader((method, param) => {
      if (method === "get_live_cell") return { status: "unknown", cell: null };
      if (method === "get_transactions") return { objects: [{ tx_hash: id("5"), io_type: "input" }] };
      if (method === "get_transaction" && param === id("5")) return mined(id("5"), point(id("1")));
    });
    await expect(chain.scan(binding, [coin])).rejects.toMatchObject({ reason: "ChainConflict" });
  });

  it("locates a conflict by its exact input and checks the reported block", async () => {
    const chain = reader((method, param) => {
      if (method === "get_live_cell") return { status: "dead", cell: null };
      if (method === "get_transactions") return { objects: [{ tx_hash: id("5"), io_type: "input" }] };
      if (method === "get_transaction" && param === id("5")) return mined(id("5"), coin.out_point);
    });
    expect((await chain.scan(binding, [coin])).observation).toMatchObject({
      type: "conflict", spender: { hash: id("5"), confirmations: 4, block_hash: id("4") },
    });
  });

  it("follows a spent funding output to its residual commitment and payout", async () => {
    const chain = reader((method, param) => {
      if (method === "get_live_cell") return { status: "dead", cell: null };
      if (method === "get_transactions") {
        const commitment = (param as { script: typeof lock }).script.code_hash === id("3");
        return { objects: [{ tx_hash: commitment ? id("6") : id("5"), io_type: "input" }] };
      }
      if (method !== "get_transaction") return;
      if (param === id("a")) return mined(id("a"), coin.out_point);
      if (param === id("7")) return mined(id("7"), point(id("8")));
      if (param === id("6")) {
        const claim = mined(id("6"), point(id("5")));
        claim.transaction.inputs.push({ previous_output: point(id("7")), since: "0x0" });
        return claim;
      }
      const spend = mined(id("5"), point(id("a")));
      spend.transaction.outputs = [{ ...coin.output, lock: config.policy.commitment_lock }];
      return spend;
    });
    expect((await chain.scan(binding, [coin])).observation).toMatchObject({
      type: "confirmed", live: null, spend: { hash: id("5") }, settlements: [{ hash: id("6") }],
      sponsors: [{ hash: id("7"), confirmations: 4 }],
    });
  });

  it.each(["block", "tip", "hash"])("rejects inconsistent %s evidence", async change => {
    let calls = 0;
    const chain = reader((method, param) => {
      if (method === "get_transaction") return mined(id(change === "hash" ? "b" : "a"), coin.out_point);
      if (method === "get_live_cell") return { status: "live", cell: { output: coin.output, data: { content: coin.data } } };
      if (method === "get_block_hash" && param !== "0x0" && change === "block") return id("7");
      if (method === "get_tip_block_number" && ++calls === 2 && change === "tip") return "0x10";
    });
    await expect(chain.scan(binding, [coin])).rejects.toMatchObject({ reason: "ChainConflict" });
  });
});
