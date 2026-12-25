// Test-only RC2 signer. Only the generated project's loopback ports are accepted.
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual as equal } from "node:util";
import { acceptor } from "../acceptor.mjs";
import { absentSession } from "../tenant-gateway.mjs";
import { waitForSigning } from "../signing-events.mjs";

const { DRILL_DIR: dir, DRILL_FORGE: forge, DRILL_AGENT: agent } = process.env;
const wallet = createRequire(new URL("../../../wallet/package.json", import.meta.url));
const { ccc } = wallet("@ckb-ccc/ccc");
const { JsonRpcTransformers: wire, TESTNET_SCRIPTS } = wallet("@ckb-ccc/core/advanced");
const { DEPLOYER_PRIVATE_KEY, SIMPLE_UDT_CODE_HASH } = await import(pathToFileURL(forge + "/dist/ckb.js"));
const read = file => readFileSync(dir + "/" + file, "utf8").trim();
const compose = (...args) => execFileSync("docker", ["compose", ...args], {
  encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20_000,
}).trim();
const amount = 100_000_000n;
const principal = "0x" + amount.toString(16);
let stage = "initialization";

function check(condition) {
  if (!condition) throw new Error();
}

function local(address) {
  check(/^127\.0\.0\.1:\d+$/.test(address));
  return "http://" + address;
}

async function until(readStatus) {
  const deadline = Date.now() + 60_000;
  do {
    const result = await readStatus();
    if (result) return result;
    await delay(500);
  } while (Date.now() < deadline);
  throw new Error();
}

async function rpc(url, method, params = [], token, expectMissing = false) {
  const response = await fetch(url, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(12_000),
    headers: { "Content-Type": "application/json", ...(token && { Authorization: "Bearer " + token }) },
    body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }),
  });
  const body = await response.json();
  check(response.ok && body.jsonrpc === "2.0" && body.id === 1);
  if (expectMissing) return check(method === "get_payment" && absentSession(params[0], body.error));
  check(!body.error);
  return body.result;
}

// The issuer stays in the disposable offline container. Keep its short-lived
// registration credential out of arguments, logs, and the saved channel comparison.
function operator() {
  return compose("run", "--rm", "-T", "--no-deps", "--entrypoint", "node", "provision", "--input-type=module", "-e", `
    import { readFileSync } from "node:fs";
    import { BiscuitBuilder, PrivateKey } from "@biscuit-auth/biscuit-wasm";
    const read = name => readFileSync("/issuer/" + name, "utf8");
    if (read("disposable") !== "test") process.exit(1);
    const until = new Date(Date.now() + 180_000).toISOString().split(".")[0] + "Z";
    const b = new BiscuitBuilder();
    b.addCode('read("lsp"); write("lsp"); read("node"); read("channels"); write("channels"); check if time($t), $t < ' + until + ';');
    console.log(b.build(PrivateKey.fromString(read("private"))).toBase64());
  `).split("\n").at(-1);
}

async function chainFixture() {
  stage = "local dev chain";
  const url = local(read("chain"));
  const call = (method, ...args) => rpc(url, method, args);
  await until(() => call("get_tip_block_number").catch(() => null));
  check((await call("get_blockchain_info")).chain === "ckb_dev");
  const genesis = await call("get_block_by_number", "0x0");
  const [cellbase, depGroup] = genesis.transactions;
  check(ccc.hashCkb(cellbase.outputs_data[8]) === SIMPLE_UDT_CODE_HASH);
  const dep = { out_point: { tx_hash: cellbase.hash, index: "0x8" }, dep_type: "code" };
  const mine = async count => {
    for (let i = 0; i < count; i++) await call("generate_block");
  };
  // Use only the dev chain and its genesis dep group, with no public RPC fallback.
  const secp = ccc.KnownScript.Secp256k1Blake160;
  const client = ccc.ClientPublicTestnet.new({
    transport: { async request({ id, method, params }) {
      return { id, jsonrpc: "2.0", result: await rpc(url, method, params) };
    } },
    scripts: {
      ...TESTNET_SCRIPTS,
      [secp]: { ...TESTNET_SCRIPTS[secp],
        cellDeps: [{ cellDep: { outPoint: { txHash: depGroup.hash, index: 0 }, depType: "depGroup" } }],
      },
    },
  });
  const deployer = new ccc.SignerCkbPrivateKey(client, DEPLOYER_PRIVATE_KEY);
  const asset = { code_hash: SIMPLE_UDT_CODE_HASH, hash_type: "data2",
    args: (await deployer.getRecommendedAddressObj()).script.hash() };
  return { url, call, mine, client, deployer, asset, dep, genesis: genesis.header.hash };
}

async function configure({ mine, asset, dep }) {
  await mine(10);
  const config = {
    fiber: { chain: "dev.toml", auto_announce_node: false, announce_listening_addr: false },
    rpc: { listening_addr: "0.0.0.0:8227", ws_listening_addr: "0.0.0.0:8229" },
    ckb: { rpc_url: "http://chain:8114", tx_tracing_polling_interval_ms: 300,
      udt_whitelist: [{ name: "simple_udt", script: asset, auto_accept_amount: null, cell_deps: [{ cell_dep: dep }] }] },
    services: ["fiber", "rpc", "ckb", "lsp"],
  };
  const file = dir + "/config/config.yml";
  writeFileSync(file, JSON.stringify(config), { flag: "wx" });
  // Only the public chain configuration is mounted under the provider's UID.
  chmodSync(file, 0o644);
}

async function confirm(chain, hash) {
  await until(async () => {
    await chain.mine(2);
    const receipt = await chain.call("get_transaction", hash);
    return receipt?.tx_status.status === "committed";
  });
  await chain.mine(10);
}

async function fund(chain, provider) {
  stage = "synthetic UDT issuance";
  const { client, deployer, asset, dep } = chain;
  const signer = new ccc.SignerCkbPrivateKey(client, randomBytes(32));
  const { script: lock } = await signer.getRecommendedAddressObj();
  const tx = ccc.Transaction.from({
    outputs: [
      { lock: wire.scriptTo(provider), capacity: ccc.fixedPointFrom(2000) },
      { lock, capacity: ccc.fixedPointFrom(2000) },
      { lock, type: wire.scriptTo(asset), capacity: ccc.fixedPointFrom(200) },
    ],
    outputsData: ["0x", "0x", ccc.hexFrom(ccc.numLeToBytes(amount, 16))],
    cellDeps: [wire.cellDepTo(dep)],
  });
  await tx.completeInputsByCapacity(deployer);
  await tx.completeFeeBy(deployer, 1000);
  await confirm(chain, await deployer.sendTransaction(tx));
  return {
    lock: wire.scriptFrom(lock),
    async sign(raw) {
      const tx = wire.transactionTo(raw);
      await tx.prepareSighashAllWitness(lock, 65, client);
      const signed = await signer.signOnlyTransaction(tx);
      return { ...raw, witnesses: signed.witnesses };
    },
  };
}

async function open(chain, info, { endpoint, admin, args }) {
  const owner = await fund(chain, info.default_funding_lock_script);
  writeFileSync(dir + "/shutdown", JSON.stringify(owner.lock), { flag: "wx" });
  stage = "SDK registration";
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const control = "127.0.0.1:" + server.address().port;
  server.close();
  const ws = local(compose("port", "lsp-node", "8229")).replace("http:", "ws:");
  const child = spawn(agent, [...args, "--ws-rpc", ws, "--control-addr", control], {
    env: { FIBER_LSP_SDK_AGENT_OPERATOR_TOKEN: admin }, stdio: "ignore", timeout: 120_000,
  });
  const exited = once(child, "exit");
  try {
    const status = await until(async () => {
      check(child.exitCode === null && child.signalCode === null);
      if (!existsSync(dir + "/signer.json")) return;
      const result = JSON.parse(read("signer.json"));
      return result?.channel_open_signer_material && result;
    });
    stage = "SDK opening";
    const params = { pubkey: info.pubkey, public: false, funding_amount: principal, commitment_fee_rate: "0x3e8",
      commitment_delay_epoch: "0x10000000001", shutdown_script: owner.lock, funding_lock_script: owner.lock,
      external_channel_signer: status.channel_open_signer_material, funding_udt_type_script: chain.asset };
    const accept = acceptor({
      limit: 1, script: chain.asset,
      rpc: (method, data) => rpc(endpoint, method, [data], admin),
      async registered(tenant) {
        const { tenants } = await rpc(endpoint, "lsp_list_tenants", [], admin);
        const row = tenants.find(t => t.tenant_id === tenant);
        return { peer: row.invoice_pubkey, expires: Date.now() + 30_000 };
      },
    });
    const [reply] = await Promise.all([fetch(local(control) + "/open-channel", {
      method: "POST", headers: { "Content-Type": "application/json" }, redirect: "error",
      body: JSON.stringify({ params }), signal: AbortSignal.timeout(45_000),
    }), accept({ tenant: status.tenant_id, operation: randomBytes(16).toString("hex"),
      key: params.external_channel_signer.base_public_keys.tlc_base_key, amount: principal }, AbortSignal.timeout(20_000))]);
    check(reply.ok);
    const { channel_id, unsigned_funding_tx } = (await reply.json()).result;
    stage = "funding confirmation";
    const signed_funding_tx = await owner.sign(unsigned_funding_tx);
    const { funding_tx_hash } = await rpc(endpoint, "submit_signed_funding_tx",
      [{ channel_id, signed_funding_tx }], status.tenant_token);
    check(wire.transactionTo(unsigned_funding_tx).hash() === funding_tx_hash);
    await confirm(chain, funding_tx_hash);
    await until(async () => {
      const { channels } = await rpc(endpoint, "list_channels", [{ include_closed: true }], status.tenant_token);
      return channels.length === 1 && channels[0].channel_id === channel_id &&
        channels[0].state.state_name === "ChannelReady";
    });
    return funding_tx_hash;
  } finally {
    child.kill();
    await exited;
  }
}

async function compare(chain, { endpoint, admin, args }, expectedFunding) {
  stage = "tenant restoration";
  const saved = JSON.parse(read("signer.json"));
  const { tenant_id, tenant_token, bound_channel_ids } = saved;
  const query = (method, params = [], token = admin) => rpc(endpoint, method, params, token);
  const tenants = async () => {
    const { tenants: rows } = await query("lsp_list_tenants");
    check(rows.length === 1 && rows[0].tenant_id === tenant_id && rows[0].root_signer_pubkey === saved.root_signer_pubkey);
    return rows[0];
  };
  await tenants();
  await query("lsp_ensure_tenant", [{ tenant_id }]);
  const tenant = await until(async () => {
    const row = await tenants();
    return row.channels[0]?.online && row;
  });
  const [{ channel_id, funding_udt_type_script }] = tenant.channels;
  check(tenant.channels.length === 1 && equal(bound_channel_ids, [channel_id]) &&
    equal(funding_udt_type_script, chain.asset));
  stage = "channel comparison";
  const state = [tenant_id, tenant.root_signer_pubkey, tenant.invoice_pubkey, tenant.created_at, channel_id, chain.asset];
  for (const side of ["tenant", "provider"]) {
    const local = side === "tenant";
    const { channels } = await query("list_channels", [{ include_closed: true }], local ? tenant_token : admin);
    const [row] = channels;
    check(channels.length === 1 && row.channel_id === channel_id && row.state.state_name === "ChannelReady" &&
      row.is_public === false && row.enabled && row.is_acceptor === !local &&
      row.pubkey === (local ? read("node") : tenant.invoice_pubkey) &&
      equal(row.funding_udt_type_script, chain.asset) && row.pending_tlcs.length === 0 &&
      row.received_tlc_balance === "0x0" && row.offered_tlc_balance === "0x0" &&
      row.local_balance === (local ? principal : "0x0") && row.remote_balance === (local ? "0x0" : principal) &&
      /^0x[0-9a-f]{64}$/.test(row.latest_commitment_transaction_hash));
    check(row.channel_outpoint === expectedFunding + "00000000");
    state.push(row.channel_outpoint, row.latest_commitment_transaction_hash);
  }
  const live = await chain.call("get_live_cell", { tx_hash: expectedFunding, index: "0x0" }, true);
  check(live.status === "live" && equal(live.cell.output.type, chain.asset) &&
    live.cell.data.content === ccc.hexFrom(ccc.numLeToBytes(amount, 16)));
  stage = "signer recovery";
  for (const method of ["get_channel_signing_status", "get_watchtower_signing_status"]) {
    const reply = await query(method, [{ channel_id }], tenant_token);
    check(reply.channel_id === channel_id && reply.status.type === "NoSignatureRequired");
  }
  stage = "missing payment receipt";
  await rpc(endpoint, "get_payment", [{ payment_hash: "0x" + randomBytes(32).toString("hex") }], tenant_token, true);
  stage = "signer recovery";
  const digest = createHash("sha256").update(JSON.stringify(state)).digest("hex");
  if (process.argv[2] === "open") {
    writeFileSync(dir + "/baseline", digest, { flag: "wx" });
  } else {
    check(read("baseline") === digest);
    // Resume the original local signer without registration authority.
    execFileSync(agent, [...args, "--once"], {
      env: { FIBER_LSP_SDK_AGENT_OPERATOR_TOKEN: "disabled" }, timeout: 20_000, stdio: "ignore",
    });
    const resumed = JSON.parse(read("signer.json"));
    check(resumed.tenant_id === tenant_id && resumed.root_signer_pubkey === saved.root_signer_pubkey &&
      equal(resumed.bound_channel_ids, bound_channel_ids) && equal(resumed.revoked_commitments, saved.revoked_commitments));
  }
  console.log("Matched both channel views, live funding, balances, commitments and signer queues.");
}

try {
  const mode = process.argv[2];
  check(["configure", "open", "check", "notify"].includes(mode));
  const chain = await chainFixture();
  if (mode === "configure") await configure(chain);
  else {
    stage = "provider identity";
    const endpoint = local(compose("port", "lsp-node", "8227"));
    const admin = operator();
    const info = await rpc(endpoint, "node_info", [], admin);
    check(info.version === "0.11.0-rc2" && info.chain_hash === chain.genesis &&
      info.pubkey === compose("exec", "-T", "lsp-node", "cat", "/state/identity"));
    const args = ["--rpc", endpoint, "--ckb-rpc", chain.url, "--lsp-node-id", info.pubkey,
      "--store", dir + "/signer", "--status-file", dir + "/signer.json", "--contracts-dir", forge + "/assets/contracts"];
    const provider = { endpoint, admin, args };
    if (mode === "open") {
      check((await rpc(endpoint, "lsp_list_tenants", [], admin)).tenants.length === 0);
      writeFileSync(dir + "/node", info.pubkey, { flag: "wx" });
      writeFileSync(dir + "/funding", await open(chain, info, provider), { flag: "wx" });
    }
    check(read("node") === info.pubkey);
    await compare(chain, provider, read("funding"));
    if (mode === "notify") {
      // This is the disposable restored copy, immediately before teardown.
      // A close creates a real pending request without another funded channel.
      stage = "tenant signing subscription";
      const { tenant_token, bound_channel_ids: [channel_id] } = JSON.parse(read("signer.json"));
      const port = Number(new URL(local(compose("port", "lsp-node", "8229"))).port);
      await rpc(endpoint, "shutdown_channel", [{ channel_id, force: false, fee_rate: "0x3e8",
        close_script: JSON.parse(read("shutdown")) }], tenant_token);
      check(await waitForSigning(channel_id, tenant_token, port));
      const current = await rpc(endpoint, "get_channel_signing_status", [{ channel_id }], tenant_token);
      check(current.status.type === "SignatureRequired" && current.status.transition === "SendClosingSigned");
      console.log("Received a tenant-scoped signing event and confirmed the request by RPC.");
    }
  }
} catch {
  // SDK and RPC errors can include tenant credentials, witnesses and signing material.
  console.error("Disposable channel check failed during " + stage + ".");
  process.exitCode = 1;
}
