import { afterEach, describe, expect, it, vi } from "vitest";
import { SUSD_TESTNET_SCRIPT } from "../lib/mint-profiles";
import { ChainReader, script, type Cell, type FundingTransaction, type OutPoint } from "./chain";
import { PUDGE, RUSD } from "./profile";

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

function reader(reply: (method: string, param: unknown, cursor: unknown) => unknown) {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe(config.rpc);
    expect(init).toMatchObject({ method: "POST", cache: "no-store", redirect: "error",
      credentials: "omit", referrerPolicy: "no-referrer", headers: { "Content-Type": "application/json" } });
    const raw = String(init.body);
    expect(raw).not.toContain("aabbccdd");
    expect(raw).not.toContain(binding.channel_id);
    const body = JSON.parse(raw);
    const respond = ({ method, id, params }: { method: string; id: number; params: unknown[] }) => {
      const result = reply(method, params[0], params[3]) ?? (method === "get_tip_block_number" ? "0x13" :
        method === "get_tip_header" ? { number: "0x13", hash: "0x" + "4".repeat(64) } :
        method === "get_block_hash" ? params[0] === "0x0" ? PUDGE : "0x" + "4".repeat(64) : null);
      return { jsonrpc: "2.0", id, result };
    };
    return Response.json(Array.isArray(body) ? body.map(respond).reverse() : respond(body));
  }));
  return new ChainReader(config, new AbortController().signal);
}

afterEach(() => vi.unstubAllGlobals());

describe("payment protection", () => {
  it.each(["missing", "repeated", "foreign", "error", "single"])("rejects a %s batch reply without retry", async fault => {
    const chain = reader(() => undefined);
    const hash = { jsonrpc: "2.0", id: 1, result: PUDGE };
    const live = { jsonrpc: "2.0", id: 2, result: null };
    const header = { jsonrpc: "2.0", id: 3, result: { number: "0x13", hash: id("5") } };
    const tx = { jsonrpc: "2.0", id: 4, result: null };
    vi.mocked(fetch).mockResolvedValueOnce(Response.json(fault === "single" ? hash :
      fault === "missing" ? [hash, live, header] : fault === "repeated" ? [hash, live, header, header] :
      [hash, live, header, fault === "error" ? { ...tx, error: {} } : { ...tx, id: 5 }]));
    await expect(chain.payment(binding)).rejects.toMatchObject({ reason: "UnknownData" });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each(["genesis", "regression", "funding reorg", "wrong receipt"])("rejects inconsistent %s evidence", async failure => {
    let headers = 0;
    const chain = reader((method, param) => {
      if (method === "get_tip_header") return { number: ++headers === 2 && failure === "regression" ? "0x12" : "0x13", hash: id("4") };
      if (method === "get_block_hash" && param === "0x0" && failure === "genesis") return id("6");
      if (method === "get_block_hash" && param === "0x10" && failure === "funding reorg") return id("7");
      if (method === "get_transaction") return mined(failure === "wrong receipt" ? id("5") : binding.funding_tx_hash, coin.out_point);
      if (method === "get_live_cell") return { status: "live", cell: { output: coin.output, data: { content: coin.data } } };
      if (method === "get_block_median_time") return "0x123";
    });
    await expect(chain.payment(binding)).rejects.toMatchObject({
      reason: failure === "genesis" ? "ScopeMismatch" : "ChainConflict",
    });
  });

  it.each(["wrong channel", "changed cell", "funding reorg", "tip reorg", "spend during delay"])(
    "blocks the signature handoff if the overlapping scan sees a %s", async fault => {
      let signing = false;
      const chain = reader((method, param) => {
        if (method === "get_tip_header") return { number: "0x13", hash: id("4") };
        if (method === "get_transaction") return mined(binding.funding_tx_hash, coin.out_point);
        if (method === "get_block_hash" && signing && ((param === "0x10" && fault === "funding reorg") ||
            (param === "0x13" && fault === "tip reorg"))) return id("5");
        if (method === "get_block_median_time") return "0x123";
        if (method === "get_live_cell" && signing && fault === "spend during delay") return { status: "dead", cell: null };
        if (method === "get_live_cell") return { status: "live", cell: { output: coin.output,
          data: { content: signing && fault === "changed cell" ? "0x11" : coin.data } } };
      });
      await chain.payment(binding);
      signing = true;
      const target = fault === "wrong channel" ? { ...binding, channel_id: id("d") } : binding;
      const now = Date.now();
      if (fault === "spend during delay") vi.spyOn(Date, "now").mockReturnValue(now + 5_000);
      try {
        await expect(chain.nextPayment(target, new AbortController().signal)).rejects.toMatchObject({
          reason: fault === "wrong channel" ? "SignerConflict" : "ChainConflict",
        });
      } finally { vi.restoreAllMocks(); }
    });

  it.each(["live", "spent", "changed", "reorg", "wrong channel", "delayed", "suspended", "signed out"])(
    "rechecks an overlapping read after the signature receipt (%s)", async state => {
      let ack = false, receipts = 0, poolReads = 0;
      const chain = reader((method, param) => {
        if (method === "get_tip_header") return { number: "0x13", hash: id("4") };
        if (method === "get_transaction") {
          receipts++;
          return mined(binding.funding_tx_hash, coin.out_point);
        }
        if (method === "get_block_hash" && param === "0x10" && ack && state === "reorg") return id("5");
        if (method === "get_block_median_time") return "0x123";
        if (method === "get_live_cell") {
          poolReads++;
          if (ack && state === "spent") return { status: "dead", cell: null };
          return { status: "live", cell: { output: coin.output, data: { content: ack && state === "changed" ? "0x11" : coin.data } } };
        }
      });
      await chain.payment(binding);
      const session = new AbortController();
      const next = await chain.nextPayment(binding, session.signal);
      expect(receipts).toBe(1);
      expect(poolReads).toBe(3);
      ack = true;
      if (state === "wrong channel") {
        await expect(next.payment({ ...binding, channel_id: id("d") })).rejects.toMatchObject({ reason: "SignerConflict" });
        return;
      }
      const stale = state === "delayed" || state === "suspended" || state === "signed out";
      if (stale) {
        const now = Date.now();
        vi.spyOn(Date, "now").mockReturnValue(now + (state === "delayed" ? 5_000 : 31_000));
      }
      try {
        if (state === "signed out") {
          session.abort();
          await expect(next.payment(binding)).rejects.toMatchObject({ reason: "Unavailable" });
          expect(fetch).toHaveBeenCalledTimes(3);
          return;
        }
        if (state === "live" || stale) {
          await expect(next.payment(binding)).resolves.toMatchObject({ median: 0x123 });
        } else {
          await expect(next.payment(binding)).rejects.toMatchObject({ reason: "ChainConflict" });
        }
        expect(receipts).toBe(stale ? 2 : 1);
        expect(poolReads).toBe(stale ? 5 : 4);
        if (stale) await expect(next.nextPayment(binding, session.signal)).resolves.toBeInstanceOf(ChainReader);
      } finally { vi.restoreAllMocks(); }
    });

  it.each(["live", "spent", "reorg", "no median", "unconfirmed"])("checks the funding cell at a consistent tip (%s)", async state => {
    const chain = reader((method, param) => {
      if (method === "get_tip_header") return { number: "0x13", hash: id("5") };
      if (method === "get_block_hash" && param === "0x13") return id(state === "reorg" ? "6" : "5");
      if (method === "get_transaction" && state !== "unconfirmed") return mined(binding.funding_tx_hash, coin.out_point);
      if (method === "get_live_cell") return state === "spent" ? { status: "dead", cell: null }
        : { status: "live", cell: { output: coin.output, data: { content: coin.data } } };
      if (method === "get_block_median_time") {
        expect(param).toBe(id("5"));
        return state === "no median" ? "0x0" : "0x123";
      }
    });
    if (state !== "live") {
      await expect(chain.payment(binding)).rejects.toMatchObject({ reason: "ChainConflict" });
      return;
    }
    const result = await chain.payment(binding);
    expect(result.median).toBe(0x123);
    expect(result.chain.observation.funding.confirmations).toBe(4);
    const batches = vi.mocked(fetch).mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    expect(batches).toHaveLength(2);
    for (const queries of batches) {
      expect(queries.find((q: { method: string }) => q.method === "get_live_cell").params).toEqual([point(binding.funding_tx_hash), true, true]);
    }
  });
});

describe("commitment withdrawal", () => {
  it.each(["live", "peer first", "pool spend", "reorg", "wrong header", "unmined"])(
    "checks the actual commitment lineage and epoch anchors (%s)", async state => {
      const funding = binding.funding_tx_hash, origin = id("b"), child = id("d");
      const commitment = { ...coin.output, type: script(RUSD), lock: config.policy.commitment_lock };
      const spend = mined(origin, point(funding));
      spend.transaction.outputs = [commitment];
      const parent = mined(child, point(origin));
      parent.transaction.outputs = [commitment];
      let searches = 0;
      const chain = reader((method, param) => {
        if (method === "get_tip_header") return { number: "0x13", hash: id("5") };
        if (method === "get_block_hash" && param === "0x13") return id(state === "reorg" ? "6" : "5");
        if (method === "get_transaction") {
          if (param === funding) return mined(funding, coin.out_point);
          if (state === "unmined") return { ...spend, tx_status: { status: "pending" } };
          return param === origin ? spend : parent;
        }
        if (method === "get_transactions") {
          const tx_hash = [origin, ...(state === "peer first" ? [child] : [])][searches++];
          return { objects: tx_hash ? [{ cells: [["input", "0x0"]], tx_hash }] : [] };
        }
        if (method === "get_live_cell") return (param as OutPoint).tx_hash === funding || state === "pool spend"
          ? { status: "dead", cell: null } : { status: "live", cell: { output: commitment, data: { content: coin.data } } };
        if (method === "get_header") return { hash: state === "wrong header" ? id("7") : param,
          number: param === id("4") ? "0x10" : "0x13", epoch: param === id("4") ? "0x10000000001" : "0x10000000002" };
        if (method === "get_block_median_time") return "0x123";
      });
      if (!["live", "peer first"].includes(state)) {
        await expect(chain.payout(binding)).rejects.toMatchObject({ reason: "ChainConflict" });
        return;
      }
      const expected = state === "peer first" ? child : origin;
      const result = await chain.payout(binding);
      expect(result).toMatchObject({ genesis: PUDGE, median: 0x123, mined_epoch: 0x10000000001,
        tip_epoch: 0x10000000002, spend: { hash: origin }, live: { out_point: point(expected) } });
      expect(result.child?.hash ?? null).toBe(state === "peer first" ? child : null);
      const requests = vi.mocked(fetch).mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
      expect(requests.filter(q => q.method === "get_live_cell").at(-1).params).toEqual([point(expected), true, true]);
    });
});

describe("wallet cell discovery", () => {
  const indexed = { out_point: coin.out_point, output: { lock, type: script(RUSD), capacity: "0x43aeb1900" },
    output_data: "0x40420f" + "00".repeat(13), tx_index: "0x2", block_number: "0x12" };
  const live = { status: "live", cell: { output: indexed.output, data: { content: indexed.output_data } } };
  const unrelated = (i: number) => ({
    ...indexed, out_point: point(id("2"), "0x" + i.toString(16)),
    output: { ...indexed.output, type: script(SUSD_TESTNET_SCRIPT) },
  });

  it.each(["absent", "duplicate", "substituted", "spent", "reorg"])("refuses a %s contract pin", async failure => {
    const contract = { ...indexed, output: { ...indexed.output, type: lock } };
    let tips = 0;
    const chain = reader((method, param) => {
      if (method === "get_block_hash" && param === "0x13" && failure === "reorg") return id(String(++tips));
      if (method === "get_cells") {
        expect(param).toMatchObject({ script_type: "type", script_search_mode: "exact", script: lock, with_data: false });
        return { objects: failure === "absent" ? [] : failure === "duplicate" ? [contract, contract] : [contract] };
      }
      if (method === "get_live_cell") return failure === "spent" ? { status: "dead", cell: null } :
        { status: "live", cell: { output: failure === "substituted" ? indexed.output : contract.output } };
    });
    await expect(chain.walletDependencies([lock])).rejects.toMatchObject({ reason: "ChainConflict" });
  });
  it.each(["live", "spent group", "reorg"])("checks both OmniLock dependencies against one tip (%s)", async state => {
    const group = point(id("5"));
    const code = { ...indexed, output: { ...indexed.output, type: lock } };
    let tips = 0, genesis = 0;
    const chain = reader((method, param) => {
      if (method === "get_block_hash" && param === "0x0") genesis++;
      if (method === "get_tip_header") { tips++; return { number: "0x13", hash: id("5") }; }
      if (method === "get_block_hash" && param === "0x13") return id(++tips === 2 && state === "reorg" ? "6" : "5");
      if (method === "get_cells") return { objects: [code] };
      if (method === "get_live_cell") {
        if ((param as OutPoint).tx_hash === group.tx_hash) return state === "spent group"
          ? { status: "dead", cell: null } : { status: "live", cell: { output: coin.output } };
        return { status: "live", cell: { output: code.output } };
      }
    });
    const deps = chain.walletDependencies([lock], group);
    if (state === "live") {
      await expect(deps).resolves.toEqual([
        { out_point: group, dep_type: "dep_group" }, { out_point: code.out_point, dep_type: "code" },
      ]);
      expect({ genesis, tips }).toEqual({ genesis: 1, tips: 2 });
    } else await expect(deps).rejects.toMatchObject({ reason: "ChainConflict" });
  });
  it("paginates by the exact lock, skips SUSD, unrelated data and cellbase, and confirms live cells", async () => {
    let page = 0;
    const chain = reader((method, param) => {
      if (method === "get_cells") {
        expect(param).toMatchObject({ script: lock, script_type: "lock", script_search_mode: "exact", with_data: true,
          filter: { output_data_len_range: ["0x0", "0x11"], block_range: ["0x0", "0x14"] } });
        if (!page++) return { objects: Array.from({ length: 32 }, (_, i) => unrelated(i)), last_cursor: "0x70" };
        return { objects: [indexed, { ...indexed, out_point: point(id("3")), tx_index: "0x0" },
          { ...indexed, out_point: point(id("4")), output: { ...indexed.output, type: null } },
          { ...indexed, out_point: point(id("5")), output: {
            ...indexed.output, type: { ...script(RUSD), args: "0x1234" },
          } }] };
      }
      if (method === "get_live_cell") {
        expect(param).toEqual(coin.out_point);
        return live;
      }
    });
    expect(await chain.fundingCells(lock)).toEqual([{ out_point: coin.out_point, output: indexed.output,
      data: indexed.output_data }]);
    const calls = vi.mocked(fetch).mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    expect(calls.filter(r => r.method === "get_cells")[1].params[3]).toBe("0x70");
    expect(calls.find(r => r.method === "get_live_cell").params).toEqual([coin.out_point, true, true]);
  });

  it.each([
    ["wrong lock", [{ ...indexed, output: { ...indexed.output, lock: { ...lock, args: "0xff" } } }], live],
    ["duplicate", [indexed, indexed], live],
    ["malformed RUSD", [{ ...indexed, output_data: indexed.output_data + "00" }], live],
    ["changed", [indexed], { ...live, cell: { ...live.cell, output: { ...indexed.output, type: null } } }],
  ])("fails closed on %s cells", async (_, objects, reply) => {
    const chain = reader(method => method === "get_cells" ? { objects } : method === "get_live_cell" ? reply : null);
    await expect(chain.fundingCells(lock)).rejects.toMatchObject({ reason: expect.stringMatching(/ChainConflict|UnknownData/) });
  });

  it("discovers more than 256 cells in batches and skips newer blocks and pending spends", async () => {
    let cursor = 0;
    const chain = reader((method, param) => {
      if (method === "get_cells") {
        const objects = Array.from({ length: cursor === 288 ? 2 : 32 }, () => {
          const next = cursor++;
          return { ...indexed, out_point: point("0x" + next.toString(16).padStart(64, "0")),
            block_number: next === 6 ? "0x14" : "0x12" };
        });
        return { objects, last_cursor: "0x" + cursor.toString(16).padStart(4, "0") };
      }
      if (method === "get_live_cell") return Number((param as OutPoint).tx_hash) === 2
        ? { cell: null, status: "dead" } : live;
    });
    expect(await chain.fundingCells(lock)).toHaveLength(288);
    expect(vi.mocked(fetch).mock.calls.length).toBeLessThan(35);
  });

  it("checks genesis before disclosing a wallet lock", async () => {
    const chain = reader(() => id("0"));
    await expect(chain.fundingCells(lock)).rejects.toMatchObject({ reason: "ScopeMismatch" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("independent CKB observations", () => {
  it("retries one interrupted read at the same provider and checks the original tip", async () => {
    let attempts = 0, tips = 0;
    const chain = reader((method, param) => {
      if (method === "get_tip_header" || (method === "get_block_hash" && param === "0x13")) tips++;
      if (method === "get_live_cell") {
        if (!attempts++) throw new TypeError("Disconnected");
        return { status: "live", cell: { output: coin.output, data: { content: coin.data } } };
      }
    });
    expect((await chain.inputs(transaction(coin.out_point))).inputs).toEqual([coin]);
    expect({ attempts, tips }).toEqual({ attempts: 2, tips: 2 });
  });

  it("bounds retries and distinguishes chain unavailability from invalid or throttled replies", async () => {
    const chain = reader(() => { throw new TypeError("Disconnected"); });
    await expect(chain.inputs(transaction(coin.out_point))).rejects.toMatchObject({ reason: "Unavailable", service: "chain" });
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [status, reason] of [[200, "UnknownData"], [429, "SlowDown"]] as const) {
      vi.stubGlobal("fetch", vi.fn(async () => new Response("{", { status, headers: { "Content-Type": "application/json" } })));
      const attempt = new ChainReader(config, new AbortController().signal);
      await expect(attempt.inputs(transaction(coin.out_point))).rejects.toMatchObject({ reason });
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });

  it("checks inputs in bounded groups and preserves transaction order despite out-of-order replies", async () => {
    const cells = Array.from({ length: 7 }, (_, i) => ({ ...coin, out_point: point(id(String(i))), data: "0x0" + i }));
    const tx = { ...transaction(coin.out_point), inputs: cells.map(c => ({ since: "0x0", previous_output: c.out_point })) };
    const chain = reader((method, param) => {
      if (method !== "get_live_cell") return;
      const cell = cells.find(c => c.out_point.tx_hash === (param as OutPoint).tx_hash)!;
      return { status: "live", cell: { output: cell.output, data: { content: cell.data } } };
    });
    expect((await chain.inputs(tx, cells)).inputs).toEqual(cells);
    const batches = vi.mocked(fetch).mock.calls.map(([, init]) =>
      JSON.parse(String(init?.body)).map((q: { method: string }) => q.method));
    expect(batches).toEqual([["get_block_hash", "get_tip_header"], Array(4).fill("get_live_cell"),
      Array(3).fill("get_live_cell"), ["get_block_hash", "get_tip_block_number"]]);
  });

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
      if (method === "get_transactions") return { objects: [{ tx_hash: id("5"), cells: [["input", "0x0"]] }] };
      if (method === "get_transaction" && param === id("5")) return mined(id("5"), point(id("1")));
    });
    await expect(chain.scan(binding, [coin])).rejects.toMatchObject({ reason: "ChainConflict" });
  });

  it("locates a conflict by its exact input and checks the reported block", async () => {
    const chain = reader((method, param) => {
      if (method === "get_live_cell") return { status: "dead", cell: null };
      if (method === "get_transactions") return { objects: [{ tx_hash: id("5"), cells: [["input", "0x0"]] }] };
      if (method === "get_transaction" && param === id("5")) return mined(id("5"), coin.out_point);
    });
    expect((await chain.scan(binding, [coin])).observation).toMatchObject({
      type: "conflict", spender: { hash: id("5"), confirmations: 4, block_hash: id("4") },
    });
  });

  it("paginates grouped inputs past busy wallets without accepting a different outpoint", async () => {
    let pages = 0;
    const chain = reader((method, param, cursor) => {
      if (method === "get_live_cell") return { status: "dead", cell: null };
      if (method === "get_transactions") {
        expect(param).toMatchObject({ group_by_transaction: true, filter: { block_range: ["0x0", "0x14"] } });
        expect(cursor).toBe(pages ? "0x0" + pages : undefined);
        const page = pages++;
        if (page === 5) return { objects: [{ tx_hash: id("5"), cells: [["input", "0x0"]] }] };
        return { last_cursor: "0x0" + pages, objects: Array.from({ length: 32 }, (_, i) => ({
          tx_hash: "0x" + (page * 32 + i).toString(16).padStart(64, "0"), cells: [["input", "0x0"], ["output", "0x0"]],
        })) };
      }
      if (method === "get_transaction" && param !== binding.funding_tx_hash)
        return mined(String(param), param === id("5") ? coin.out_point : point(id("1")));
    });
    expect((await chain.scan(binding, [coin])).observation).toMatchObject({ type: "conflict", spender: { hash: id("5") } });
    expect(pages).toBe(6);
  });

  it("follows a spent funding output to its residual commitment and payout", async () => {
    const chain = reader((method, param) => {
      if (method === "get_live_cell") return { status: "dead", cell: null };
      if (method === "get_transactions") {
        const commitment = (param as { script: typeof lock }).script.code_hash === id("3");
        return { objects: [{ tx_hash: commitment ? id("6") : id("5"), cells: [["input", "0x0"]] }] };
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
    const chain = reader((method, param) => {
      if (method === "get_transaction") return mined(id(change === "hash" ? "b" : "a"), coin.out_point);
      if (method === "get_live_cell") return { status: "live", cell: { output: coin.output, data: { content: coin.data } } };
      if (method === "get_block_hash" && param !== "0x0" && change === "block") return id("7");
      if (method === "get_tip_block_number" && change === "tip") return "0x10";
    });
    await expect(chain.scan(binding, [coin])).rejects.toMatchObject({ reason: "ChainConflict" });
  });
});
