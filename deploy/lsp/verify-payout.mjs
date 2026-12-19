// Read only the December 18 project test on Pudge. Block height and transaction index.
import { isDeepStrictEqual as equal } from "node:util";
import { asset, genesis } from "./tenant-scope.mjs";

const positions = [[23428727, 7], [23428828, 3], [23430636, 11], [23430663, 2]];
const rusd = { code_hash: asset.codeHash, hash_type: asset.hashType, args: asset.args };
const quantity = n => "0x" + n.toString(16);
const hash = x => typeof x === "string" && /^0x[0-9a-f]{64}$/.test(x);
const capacity = cells => cells.reduce((sum, cell) => sum + BigInt(cell.capacity), 0n);

function check(ok) {
  if (!ok) throw new Error("Pudge payment evidence mismatch");
}

function checkRUSD(tx, index, units) {
  check(equal(tx.outputs[index].type, rusd));
  const data = Buffer.alloc(16);
  data.writeBigUInt64LE(units);
  check(tx.outputs_data[index] === "0x" + data.toString("hex"));
}

function spends(tx, parent, index) {
  return tx.inputs.some(({ previous_output: point }) =>
    point.tx_hash === parent.hash && point.index === quantity(index));
}

export async function verifyPayout(read) {
  check(await read("get_block_hash", ["0x0"]) === genesis);
  const blocks = [];
  const transactions = [];
  for (const [height, index] of positions) {
    const block = await read("get_block_by_number", [quantity(height)]);
    const tx = block.transactions[index];
    check(block.header.number === quantity(height) && hash(block.header.hash) && hash(tx?.hash));
    blocks.push(block.header.hash);
    transactions.push(tx);
  }
  const [fund, close, split, payout] = transactions;
  check(fund.inputs.length === 4 && fund.outputs.length === 3);
  check(close.inputs.length === 1 && close.outputs.length === 1 && spends(close, fund, 0));
  check(split.inputs.length === 2 && split.outputs.length === 3 &&
    spends(split, close, 0) && spends(split, fund, 2));
  check(payout.inputs.length === 1 && payout.outputs.length === 1 && spends(payout, split, 0));
  checkRUSD(fund, 0, 100_000_000n);
  checkRUSD(close, 0, 100_000_000n);
  checkRUSD(split, 0, 94_950_000n);
  checkRUSD(split, 1, 5_050_000n);
  checkRUSD(payout, 0, 94_950_000n);
  check(BigInt(close.outputs[0].capacity) === 36_199_999_405n);
  check(BigInt(split.outputs[0].capacity) === 18_000_000_000n);

  const [, client, provider] = fund.outputs;
  check(client.lock && provider.lock && !equal(client.lock, provider.lock));
  check(equal(payout.outputs[0].lock, client.lock) && equal(split.outputs[1].lock, provider.lock) &&
    equal(split.outputs[2].lock, provider.lock));
  check([client, provider, split.outputs[2]].every(cell => cell.type === null));
  const inputs = [];
  let tokenInputs = 0;
  for (const { previous_output: point } of fund.inputs) {
    check(hash(point.tx_hash));
    const source = await read("get_transaction", [point.tx_hash]);
    check(source.tx_status.status === "committed" && source.transaction.hash === point.tx_hash);
    const cell = source.transaction.outputs[Number(point.index)];
    check(equal(cell.lock, client.lock) || equal(cell.lock, provider.lock));
    if (cell.type !== null) {
      check(equal(cell.lock, client.lock));
      checkRUSD(source.transaction, Number(point.index), 100_000_000n);
      tokenInputs++;
    }
    inputs.push(cell);
  }
  check(tokenInputs === 1);
  const debit = capacity(inputs.filter(cell => equal(cell.lock, client.lock))) - BigInt(client.capacity);
  check(debit === 18_100_001_962n && capacity(inputs) - capacity(fund.outputs) === 2856n);
  check(BigInt(fund.outputs[0].capacity) === 36_200_000_000n);

  // The provider also spent its own change to fund settlement. Deduct it from the return.
  const providerNet = capacity(split.outputs.slice(1)) - BigInt(provider.capacity);
  const clientNet = capacity(payout.outputs);
  check(providerNet === 18_199_998_272n && clientNet === 17_999_998_796n);
  check(BigInt(fund.outputs[0].capacity) - providerNet - clientNet === 2932n);
  return blocks;
}

async function rpc(url, method, params) {
  const response = await fetch(url, {
    method: "POST", redirect: "error", credentials: "omit", signal: AbortSignal.timeout(20_000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  check(response.ok);
  const body = await response.json();
  check(body.jsonrpc === "2.0" && body.id === 1 && !("error" in body));
  return body.result;
}

if (import.meta.main) {
  try {
    const [a, b] = await Promise.all(["https://testnet.ckb.dev", "https://testnet.ckbapp.dev"]
      .map(url => verifyPayout((method, params) => rpc(url, method, params))));
    check(equal(a, b));
    console.log("Both Pudge endpoints match the recorded funding, fees and net payouts.");
  } catch {
    console.error("Could not confirm the recorded payouts on both Pudge endpoints.");
    process.exitCode = 1;
  }
}
