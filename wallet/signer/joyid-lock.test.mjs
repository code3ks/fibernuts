import { spawnSync } from "node:child_process";
import { ccc } from "@ckb-ccc/ccc";
import { expect, test } from "vitest";
import { account, joyIdDependencies, signedFunding, signingRequest } from "../src/hosted/joyid-transaction";
import { simulatedJoyId } from "./tests/joyid.mjs";
import { syntheticChannel } from "./tests/synthetic.mjs";

// The nodes receive only public JoyID contract queries. All signing and
// execution use a newly generated key and synthetic inputs offline.
async function contracts(rpc) {
  const deps = await joyIdDependencies(rpc);
  return Promise.all(deps.map(async (cell_dep, id) => {
    const response = await fetch(rpc, {
      method: "POST", headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(20_000), redirect: "error",
      body: JSON.stringify({ id, jsonrpc: "2.0", method: "get_live_cell", params: [cell_dep.out_point, true, true] }),
    });
    const body = await response.json();
    expect(body.id).toBe(id);
    expect(body.result.status).toBe("live");
    const { output, data } = body.result.cell;
    expect(ccc.hashCkb(data.content)).toBe(data.hash);
    return { cell_dep, output, data: data.content };
  }));
}

test.runIf(process.env.FIBERNUTS_JOYID_VM === "1")("Pudge JoyID lock verifies the wallet group in CKB-VM", async () => {
  const [codes, second] = await Promise.all(["https://testnet.ckb.dev", "https://testnet.ckbapp.dev"].map(contracts));
  expect(codes.length).toBe(5);
  expect(codes.every((c, i) => JSON.stringify(c) === JSON.stringify(second[i]))).toBe(true);
  const provider = await simulatedJoyId();
  const owner = await account("0x" + provider.pubkey);
  const { lock } = provider.wallet;
  const { inputs, proposal, complete } = await syntheticChannel({ lock, deps: codes.map(c => c.cell_dep) });
  const binding = { channel_id: proposal.channel_id, funding_tx_hash: complete.channel_outpoint.slice(0, -8) };
  const request = await signingRequest(owner, binding, proposal.unsigned_funding_tx, inputs);
  const tx = await signedFunding(owner, request, provider.witness(request.challenge));
  const mock_info = {
    inputs: inputs.map(({ output, data }, i) => ({ input: tx.inputs[i], output, data })),
    header_deps: [],
    // The RUSD and peer dependencies are synthetic and never executed.
    cell_deps: tx.cell_deps.map(cell_dep => codes.find(({ cell_dep: d }) =>
      d.out_point.tx_hash === cell_dep.out_point.tx_hash && d.out_point.index === cell_dep.out_point.index) ??
      { cell_dep, data: "0x", output: { capacity: "0x773594000", lock, type: null } }),
  };
  function verify() {
    const result = spawnSync("ckb-debugger", ["--mode", "fast", "--script", "input.0.lock", "--tx-file", "-"],
      { input: JSON.stringify({ mock_info, tx }), encoding: "utf8", timeout: 20_000 });
    if (result.error) throw result.error;
    return { status: result.status, code: /Run result: (\d+)/.exec(result.stdout + result.stderr)?.[1] };
  }
  expect(verify()).toEqual({ status: 0, code: "0" });
  const changed = ccc.bytesFrom(ccc.WitnessArgs.fromBytes(tx.witnesses[0]).lock);
  changed[65] ^= 1;
  tx.witnesses[0] = ccc.hexFrom(ccc.WitnessArgs.from({ lock: changed }).toBytes());
  expect(verify().code).toBe("11");
}, 120_000);
