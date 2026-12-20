import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { Wallet, getBytes } from "ethers";
import { ccc } from "@ckb-ccc/ccc";
import { JsonRpcTransformers } from "@ckb-ccc/ccc/advanced";
import { expect, test } from "vitest";
import { signingRequest as prepare, testnet, walletResult } from "../src/hosted/funding-transaction";
import { nativeDependencies, nativeFunding } from "../src/hosted/native-wallet";
import { omniDependencies, omniFunding } from "../src/hosted/evm-wallet";
import { publicProfile } from "../src/hosted/provider";
import { account, joyIdDependencies, signedFunding, signingRequest } from "../src/hosted/joyid-transaction";
import { simulatedJoyId } from "./tests/joyid.mjs";
import { syntheticChannel } from "./tests/synthetic.mjs";

// The nodes receive only public contract queries. All signing and
// execution use a newly generated key and synthetic inputs offline.
const endpoints = ["https://testnet.ckb.dev", "https://testnet.ckbapp.dev"];
async function contracts(rpc, deps) {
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
  const [codes, second] = await Promise.all(endpoints.map(async rpc => contracts(rpc, await joyIdDependencies(rpc))));
  expect(codes.length).toBe(5);
  expect(codes.every((c, i) => JSON.stringify(c) === JSON.stringify(second[i]))).toBe(true);
  const provider = await simulatedJoyId();
  const owner = await account("0x" + provider.pubkey);
  expect(publicProfile(owner.wallet).funding.policy.wallet_deps).toEqual(codes.map(c => c.cell_dep));
  const { lock } = provider.wallet;
  const { inputs, proposal, complete } = await syntheticChannel({ lock, deps: codes.map(c => c.cell_dep) });
  const binding = { channel_id: proposal.channel_id, funding_tx_hash: complete.channel_outpoint.slice(0, -8) };
  const request = await signingRequest(owner, binding, proposal.unsigned_funding_tx, inputs);
  const tx = await signedFunding(owner, request, provider.witness(request.challenge));
  checkLock(tx, inputs, codes, 65, "11");
}, 120_000);

test.runIf(process.env.FIBERNUTS_NATIVE_VM === "1")("Pudge CKB lock verifies a CCC funding signature in CKB-VM", async () => {
  const [codes, second] = await Promise.all(endpoints.map(async rpc => {
    const [group] = await contracts(rpc, await nativeDependencies(rpc));
    const points = ccc.mol.vector(ccc.OutPoint).decode(group.data);
    expect(points).toHaveLength(2);
    const deps = points.map(point => ({ dep_type: "code", out_point: JsonRpcTransformers.outPointFrom(point) }));
    return [group, ...await contracts(rpc, deps)];
  }));
  expect(codes.every((c, i) => JSON.stringify(c) === JSON.stringify(second[i]))).toBe(true);
  const signer = new ccc.SignerCkbPrivateKey(testnet, randomBytes(32));
  const { script } = await signer.getAddressObjSecp256k1();
  const lock = JsonRpcTransformers.scriptFrom(script);
  const { inputs, proposal, complete } = await syntheticChannel({ lock, deps: [codes[0].cell_dep] });
  const binding = { channel_id: proposal.channel_id, funding_tx_hash: complete.channel_outpoint.slice(0, -8) };
  const request = await prepare(script, binding, proposal.unsigned_funding_tx, inputs, 65);
  const signed = await signer.signOnlyTransaction(request.tx);
  const tx = await nativeFunding(script, request, walletResult(request, signed));
  checkLock(tx, inputs, codes, 64, "-31");
}, 120_000);

test.runIf(process.env.FIBERNUTS_EVM_VM === "1")("Pudge OmniLock verifies CCC personal_sign in CKB-VM", async () => {
  const [codes, second] = await Promise.all(endpoints.map(async rpc => {
    const [group, script] = await contracts(rpc, await omniDependencies(rpc));
    const points = ccc.mol.vector(ccc.OutPoint).decode(group.data);
    const deps = points.map(point => ({ dep_type: "code", out_point: JsonRpcTransformers.outPointFrom(point) }));
    return [group, script, ...await contracts(rpc, deps)];
  }));
  expect(codes.every((c, i) => JSON.stringify(c) === JSON.stringify(second[i]))).toBe(true);
  const account = Wallet.createRandom();
  const signer = new ccc.Eip6963.Signer(testnet, {
    request: async ({ method, params }) => {
      if (method === "eth_accounts") return [account.address];
      if (method === "personal_sign" && params[1] === account.address) return account.signMessage(getBytes(params[0]));
      throw new Error("Unexpected EVM request");
    },
  });
  const { script } = await signer.getRecommendedAddressObj();
  const lock = JsonRpcTransformers.scriptFrom(script);
  const deps = codes.slice(0, 2).map(c => c.cell_dep);
  expect(publicProfile(script).funding.policy.wallet_deps).toEqual(deps);
  const { inputs, proposal, complete } = await syntheticChannel({ lock, deps });
  const binding = { channel_id: proposal.channel_id, funding_tx_hash: complete.channel_outpoint.slice(0, -8) };
  const request = await prepare(script, binding, proposal.unsigned_funding_tx, inputs, 85);
  const signed = await signer.signOnlyTransaction(request.tx);
  const tx = await omniFunding(script, request, walletResult(request, signed));
  checkLock(tx, inputs, codes, 21);
}, 120_000);

function checkLock(tx, inputs, codes, signatureOffset, rejected) {
  const lock = inputs[0].output.lock;
  const mock_info = {
    inputs: inputs.map(({ output, data }, i) => ({ input: tx.inputs[i], output, data })),
    header_deps: [],
    // The RUSD and peer dependencies are synthetic and never executed.
    cell_deps: [...codes, ...tx.cell_deps.filter(cell_dep => !codes.some(({ cell_dep: d }) =>
      d.out_point.tx_hash === cell_dep.out_point.tx_hash && d.out_point.index === cell_dep.out_point.index))
      .map(cell_dep => ({ cell_dep, data: "0x", output: { capacity: "0x773594000", lock, type: null } }))],
  };
  function verify() {
    const result = spawnSync("ckb-debugger", ["--mode", "fast", "--script", "input.0.lock", "--tx-file", "-"],
      { input: JSON.stringify({ mock_info, tx }), encoding: "utf8", timeout: 20_000 });
    if (result.error) throw result.error;
    return { status: result.status, code: /Run result: (-?\d+)/.exec(result.stdout + result.stderr)?.[1] };
  }
  expect(verify()).toEqual({ status: 0, code: "0" });
  const changed = ccc.bytesFrom(ccc.WitnessArgs.fromBytes(tx.witnesses[0]).lock);
  changed[signatureOffset] ^= 1;
  tx.witnesses[0] = ccc.hexFrom(ccc.WitnessArgs.from({ lock: changed }).toBytes());
  if (rejected) expect(verify().code).toBe(rejected);
  else expect(verify().code).toMatch(/^-?[1-9]\d*$/);
}
