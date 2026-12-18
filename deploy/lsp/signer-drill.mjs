// Disposable container only. Read one request from the test runner on stdin.
// The operator token is short-lived and never leaves this network namespace.
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { BiscuitBuilder, PrivateKey } from "@biscuit-auth/biscuit-wasm";
import { fiberRpc } from "./tenant-gateway.mjs";
import { checkProvider, Denied } from "./tenant-registry.mjs";
import { asset } from "./tenant-scope.mjs";

// Exercise RC2's tenant invoice wire format without a channel, payer or
// preimage. The invoice stays inside this disposable installation.
async function checkHold(node, payee, token) {
  const payment_hash = "0x" + randomBytes(32).toString("hex");
  const request = { payment_hash, amount: "0xf4240", currency: "Fibt", hash_algorithm: "ckb_hash",
    allow_mpp: false, expiry: "0x384", final_expiry_delta: "0x5265c00",
    udt_type_script: { code_hash: asset.codeHash, hash_type: "type", args: asset.args } };
  const created = await fiberRpc("new_invoice", request, token);
  const { invoice, invoice_address, status } = await fiberRpc("get_invoice", { payment_hash }, token);
  const attrs = Object.assign({}, ...invoice.data.attrs);
  return status === "Open" && invoice_address === created.invoice_address && invoice_address.startsWith("fibt10000001") &&
    JSON.stringify(invoice) === JSON.stringify(created.invoice) && !!invoice.signature &&
    invoice.amount === request.amount && invoice.currency === request.currency && invoice.data.payment_hash === payment_hash &&
    attrs.payee_public_key === payee && attrs.trampoline_route_hint === node && attrs.hash_algorithm === request.hash_algorithm &&
    attrs.expiry_time === request.expiry && attrs.final_htlc_minimum_expiry_delta === request.final_expiry_delta &&
    !!attrs.udt_script && !attrs.payment_secret;
}

const read = path => readFileSync(path, "utf8").trim();
let step = "installation";
try {
  if (read("/issuer/disposable") !== "test") throw new Error();
  step = "input";
  const { node, method, params, token } = JSON.parse(read(0));
  step = "identity";
  const info = await fetch("http://127.0.0.1:8093/v1/info");
  if (!info.ok || node !== read("/probe/identity")) throw new Error();
  checkProvider(await info.json(), node);
  step = "operator";
  const builder = new BiscuitBuilder();
  const until = new Date(Date.now() + 60_000).toISOString().replace(/\.\d+Z$/, "Z");
  builder.addCode('write("lsp"); check if time($t), $t < ' + until + ';');
  const operator = builder.build(PrivateKey.fromString(read("/issuer/private"))).toBase64();
  step = "rpc";
  const result = method === "check_hold" ? await checkHold(node, params.payee, token) : method === "revoke"
    ? await fiberRpc("lsp_revoke_tenant_tokens", params, operator)
    : await fiberRpc(method, params, token, operator);
  console.log(JSON.stringify({ result }));
} catch (e) {
  console.log(JSON.stringify({ step, status: e instanceof Denied ? e.status : 503 }));
}
