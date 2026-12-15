// Disposable container only. Read one request from the test runner on stdin.
// The operator token is short-lived and never leaves this network namespace.
import { readFileSync } from "node:fs";
import { BiscuitBuilder, PrivateKey } from "@biscuit-auth/biscuit-wasm";
import { fiberRpc } from "./tenant-gateway.mjs";
import { checkProvider, Denied } from "./tenant-registry.mjs";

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
  const result = method === "revoke"
    ? await fiberRpc("lsp_revoke_tenant_tokens", params, operator)
    : await fiberRpc(method, params, token, operator);
  console.log(JSON.stringify({ result }));
} catch (e) {
  console.log(JSON.stringify({ step, status: e instanceof Denied ? e.status : 503 }));
}
