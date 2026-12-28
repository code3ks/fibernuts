import { describe, expect, it } from "vitest";
import { SUSD_TESTNET_SCRIPT } from "../lib/mint-profiles";
import { script, type Cell } from "./chain";
import { checkRecoveryCapacity, fundingPlan } from "./funding-wallet";
import { RUSD } from "./profile";

const policy = { minimum_shutdown_fee: 100_000_000, max_reserve: 19_000_000_000, max_fee: 10_000 };
const ckb = 100_000_000n;
const lock = { code_hash: "0x" + "11".repeat(32), hash_type: "type", args: "0x0001" + "12".repeat(20) };
function cell(id: string, capacity: bigint, tokens?: bigint): Cell {
  const data = tokens === undefined ? "0x" : "0x" + tokens.toString(16).padStart(32, "0").match(/../g)!.reverse().join("");
  return { out_point: { tx_hash: "0x" + id.repeat(64), index: "0x0" }, data,
    output: { lock, capacity: "0x" + capacity.toString(16), type: tokens === undefined ? null : script(RUSD) } };
}

describe("JoyID RUSD preflight", () => {
  const plain = cell("1", 250n * ckb);
  const token = cell("2", 144n * ckb, 1_000_000n);
  const other = cell("3", 500n * ckb, 5_000_000n);
  other.output.type = script(SUSD_TESTNET_SCRIPT);

  it("subtracts the RC2 reserve, the RUSD change cell and the authorized fee budget", () => {
    const plan = fundingPlan([other, token, plain], "999999", policy);
    expect(plan).toEqual({ selected: [token, plain], amount: "999999", reserve: 181n * ckb,
      changeCapacity: 144n * ckb, plainChangeMinimum: 63n * ckb,
      changeRusd: 1n, capacity: 394n * ckb, feeBudget: 10_000n });
  });

  it("requires 200 plain CKB in change or a single untouched recovery cell", () => {
    const cells = [token, plain, other];
    const partial = fundingPlan(cells, "999999", policy);
    expect(() => checkRecoveryCapacity(cells, partial)).toThrow("InsufficientRecovery");
    expect(() => checkRecoveryCapacity([...cells, cell("4", 100n * ckb), cell("5", 100n * ckb)], partial))
      .toThrow("InsufficientRecovery");
    checkRecoveryCapacity([...cells, cell("4", 200n * ckb)], partial);
    const fragmented = [token, ...Array.from({ length: 10 }, (_, i) => cell(String(i), 100n * ckb))];
    const planned = fundingPlan(fragmented, "999999", policy);
    checkRecoveryCapacity(fragmented, planned);
    expect(planned.selected).toHaveLength(5);
    checkRecoveryCapacity(cells, fundingPlan(cells, "1000000", policy));
  });

  it("adds only chosen cells and keeps u128 amounts exact above the safe integer range", () => {
    const large = cell("4", 181n * ckb + 1701n, (1n << 128n) - 1n);
    expect(fundingPlan([large, other], ((1n << 128n) - 1n).toString(), policy)).toMatchObject({
      selected: [large], changeCapacity: 0n, changeRusd: 0n, feeBudget: 1701n,
    });
  });

  it("excludes SUSD, differing RUSD args and plain cells with unrelated data", () => {
    const wrong = structuredClone(token);
    wrong.output.type!.args = "0x00";
    expect(() => fundingPlan([wrong, other, plain], "1", policy)).toThrow("InsufficientRUSD");
    expect(() => fundingPlan([token, other, { ...plain, data: "0xaa" }], "1000000", policy))
      .toThrow("InsufficientCapacity");
  });

  it("requires space for CKB change even when the RUSD amount matches exactly", () => {
    const small = cell("5", 63n * ckb);
    const coin = cell("6", 101n * ckb);
    expect(() => fundingPlan([token, small], "1000000", policy)).toThrow("InsufficientCapacity");
    expect(fundingPlan([token, small, coin], "1000000", policy).selected).toEqual([token, small, coin]);
    expect(fundingPlan([token, coin], "1000000", policy).changeCapacity).toEqual(0n);
    expect(() => fundingPlan([token, coin], "999999", policy)).toThrow("InsufficientCapacity");
    expect(() => fundingPlan([token, coin], "1000001", policy)).toThrow("InsufficientRUSD");
    expect(() => fundingPlan([token, coin], "1000000", { ...policy, max_reserve: 18_000_000_000 })).toThrow();
  });

  it.each(["0", "-1", "010", "1.2", (1n << 128n).toString()])("rejects invalid base units %s", amount => {
    expect(() => fundingPlan([token, plain], amount, policy)).toThrow("ScopeMismatch");
  });
});
