// Opt in with: node deploy/lsp/devnet/refunds.mjs /path/to/fiber-forge
// Use newly created RC2 nodes and a disposable UDT. No external RPC, signer or mint.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual as equal } from "node:util";
import { acknowledged, noLockedTransfers } from "../tenant-scope.mjs";

if (process.argv.length !== 3) throw new Error("Specify the built Fiber Forge checkout");
const source = realpathSync(process.argv[2]);
const version = execFileSync("git", ["-C", source, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
if (version !== "2b05165fe32e5e0d8791419e749e813b8f9ad392") throw new Error("Use Fiber Forge revision 2b05165");
const { createFiberForge, line } = await import(pathToFileURL(join(source, "dist/sdk.js")));
const { DevChain } = await import(pathToFileURL(join(source, "dist/ckb.js")));

function check(value) { if (!value) throw new Error(); }
function loopback(port) {
  check(Number.isInteger(port) && port > 0 && port < 65536);
  return "http://127.0.0.1:" + port;
}
async function rpc(url, method, request, probing = false) {
  const response = await fetch(url, {
    method: "POST", redirect: "error", headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params: request ? [request] : [] }),
  });
  const body = await response.json();
  check(response.ok && body.jsonrpc === "2.0" && body.id === 1);
  if (probing && method === "send_payment" && request.dry_run && body.error) return null;
  check(!body.error);
  return body.result;
}
async function until(read) {
  const deadline = Date.now() + 60_000;
  do {
    const result = await read();
    if (result) return result;
    await delay(200);
  } while (Date.now() < deadline);
  throw new Error();
}

const topology = { ...line(3), name: "refund" + randomBytes(4).toString("hex") };
const stateDir = mkdtempSync(join(tmpdir(), "fibernuts-refund-"));
const forge = createFiberForge({ stateDir });
let stage = "provisioning", layout;
try {
  layout = await forge.up(topology, {
    fnnImage: "nervos/fiber:0.11.0-rc2@sha256:825825143a5a36e4fc745ba3f52613e3ca32e44114f8aa175a3f6d20e5db25ec",
    ckbImage: "nervos/ckb:v0.207.0@sha256:f83ee4c4fc61ddb9b069d33da0a3e336b2b2ff2f84ca519c95a1d8ab226acde4",
    requireClean: true, udtPerNode: 5000,
  });
  const [sender, , recipient] = layout.nodes.map(n => loopback(n.rpcHostPort));
  const asset = await new DevChain(loopback(layout.ckbHostPort)).udtScript();
  const rows = async () => Promise.all([sender, recipient].map(async url => {
    const all = await rpc(url, "list_channels", { include_closed: false });
    const channels = all.channels.filter(c => equal(c.funding_udt_type_script, asset));
    check(channels.length === 1 && channels[0].state.state_name === "ChannelReady");
    return channels[0];
  }));
  stage = "baseline";
  const baseline = await rows();
  const payment_hash = "0x" + randomBytes(32).toString("hex");
  const terms = { amount: "0x5f5e100", currency: "Fibd", udt_type_script: asset };
  const held = await rpc(recipient, "new_invoice", { ...terms, payment_hash });
  stage = "route discovery";
  await until(() => rpc(sender, "send_payment", { invoice: held.invoice_address, dry_run: true }, true));
  stage = "hold";
  await rpc(sender, "send_payment", { invoice: held.invoice_address });
  await until(async () => (await rpc(recipient, "get_invoice", { payment_hash })).status === "Received");
  check((await rows()).every(row => !noLockedTransfers(row)));
  stage = "cancellation";
  await rpc(recipient, "cancel_invoice", { payment_hash });
  await until(async () => (await rpc(sender, "get_payment", { payment_hash })).status === "Failed");
  stage = "refund";
  const refunded = await until(async () => {
    const pair = await rows();
    return pair.every(noLockedTransfers) && pair;
  });
  for (const [index, row] of refunded.entries()) {
    check(row.local_balance === baseline[index].local_balance && row.remote_balance === baseline[index].remote_balance);
    check(row.pending_tlcs.length === 1 && row.pending_tlcs.every(t => t.payment_hash === payment_hash && acknowledged(t) &&
      t.status[index ? "Inbound" : "Outbound"] === "RemoveAckConfirmed"));
  }
  console.log("Confirmed both refunds with retained outbound and inbound removals.");
  stage = "subsequent payment";
  const next = await rpc(recipient, "new_invoice", terms);
  const sent = await rpc(sender, "send_payment", { invoice: next.invoice_address });
  const result = await until(async () => {
    const payment = await rpc(sender, "get_payment", { payment_hash: sent.payment_hash });
    return payment.status === "Success" && payment;
  });
  const amount = BigInt(terms.amount);
  await until(async () => {
    const pair = await rows();
    return pair.every(noLockedTransfers) &&
      BigInt(baseline[0].local_balance) - BigInt(pair[0].local_balance) === amount + BigInt(result.fee) &&
      BigInt(pair[1].local_balance) - BigInt(baseline[1].local_balance) === amount;
  });
  console.log("Checked the next payment against both balances and the actual routing fee.");
} catch {
  console.error("Disposable refund check failed during " + stage + ".");
  process.exitCode = 1;
} finally {
  if (layout) await forge.down(topology.name, { purge: true });
  rmSync(stateDir, { recursive: true, force: true });
}
