import assert from "node:assert/strict";
import test from "node:test";
import { asset, genesis } from "./tenant-scope.mjs";
import { verifyPayout } from "./verify-payout.mjs";

// Synthetic cells with the project's recorded amounts. No live RPC or wallet material.
function fixture() {
  const hash = n => "0x" + n.toString(16).padStart(64, "0");
  const hex = n => "0x" + n.toString(16);
  const input = (id, index) => ({ previous_output: { tx_hash: hash(id), index: hex(index) } });
  const type = { code_hash: asset.codeHash, hash_type: asset.hashType, args: asset.args };
  const cell = (lock, amount, token = null) => ({ lock, capacity: hex(amount), type: token });
  const data = n => {
    const bytes = Buffer.alloc(16);
    bytes.writeUInt32LE(n);
    return "0x" + bytes.toString("hex");
  };
  const fund = { hash: hash(1), inputs: [0, 1, 2, 3].map(n => input(5, n)), outputs: [
    cell("channel", 36_200_000_000, type), cell("client", 32_899_998_038), cell("provider", 38_799_997_144),
  ], outputs_data: [data(100_000_000)] };
  const close = { hash: hash(2), inputs: [input(1, 0)], outputs: [cell("commitment", 36_199_999_405, type)],
    outputs_data: [data(100_000_000)] };
  const split = { hash: hash(3), inputs: [input(2, 0), input(1, 2)], outputs: [
    cell("residual", 18_000_000_000, type), cell("provider", 32_399_999_405, type), cell("provider", 24_599_996_011),
  ], outputs_data: [data(94_950_000), data(5_050_000)] };
  const payout = { hash: hash(4), inputs: [input(3, 0)], outputs: [cell("client", 17_999_998_796, type)],
    outputs_data: [data(94_950_000)] };
  const source = { hash: hash(5), outputs_data: [data(100_000_000)], outputs: [
    cell("client", 18_000_000_000, type), cell("client", 33_000_000_000),
    cell("provider", 24_000_000_000), cell("provider", 32_899_998_038),
  ] };
  const blocks = new Map([[23428727, 7, fund], [23428828, 3, close], [23430636, 11, split], [23430663, 2, payout]]
    .map(([height, index, tx]) => [hex(height), {
      header: { number: hex(height), hash: hash(height) }, transactions: { [index]: tx },
    }]));
  function read(method, [id]) {
    if (method === "get_block_hash" && id === "0x0") return genesis;
    if (method === "get_block_by_number") return blocks.get(id);
    if (method === "get_transaction" && id === source.hash) {
      return { tx_status: { status: "committed" }, transaction: source };
    }
    throw new Error("Unexpected request");
  }
  return { read, close, split, payout, source };
}

test("the public payout check follows the recorded outpoints and deducts settlement inputs", async () => {
  assert.equal((await verifyPayout(fixture().read)).length, 4);
  for (const change of [
    f => { f.read = () => "wrong genesis"; },
    f => { f.close.inputs[0].previous_output.index = "0x1"; },
    f => { f.close.outputs[0].capacity = "0x1"; },
    f => { f.split.inputs.pop(); },
    f => { f.split.outputs[0].capacity = "0x1"; },
    f => { f.split.outputs[2].capacity = "0x1"; },
    f => { f.source.outputs[0].type = null; },
    f => { f.source.outputs[0].capacity = "0x1"; },
    f => { f.payout.outputs[0].lock = "other"; },
    f => { f.payout.outputs[0].type.args = "0x00"; },
    f => { f.payout.outputs_data[0] = f.split.outputs_data[1]; },
  ]) {
    const f = fixture();
    change(f);
    await assert.rejects(verifyPayout(f.read), /Pudge payment evidence mismatch/);
  }
});
