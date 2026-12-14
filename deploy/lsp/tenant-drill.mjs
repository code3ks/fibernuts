// A throwaway registration against a fresh, unfunded installation. Never print RPC data.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { BiscuitBuilder, PrivateKey } from "@biscuit-auth/biscuit-wasm";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { blake2b } from "@noble/hashes/blake2.js";

const hex = (data) => Buffer.from(data).toString("hex");
const ckbHash = (data) => blake2b(data, { dkLen: 32, personalization: Buffer.from("ckb-default-hash") });
const read = (path) => readFileSync(path, "utf8").trim();
let step = "initialization";

function check(ok, description) {
  step = description;
  if (!ok) throw new Error();
}

async function call(token, method, params = [], denied = false) {
  step = method;
  const result = await fetch("http://127.0.0.1:8227", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const data = await result.json();
  check(result.ok && data.id === 1 && (denied ? data.error && !data.result : data.result && !data.error), method);
  return data.result;
}

async function run() {
  check(read("/issuer/disposable") === "test", "disposable installation");
  const mode = process.argv[2];
  check(["register", "check"].includes(mode), "drill mode");
  const reader = read("/probe/token");
  const { public_node_id: pubkey } = await call(reader, "lsp_get_status");
  check(pubkey === read("/probe/identity"), "node identity");
  const expires = new Date(Date.now() + 60_000).toISOString().replace(/\.\d+Z$/, "Z");
  const builder = new BiscuitBuilder();
  builder.addCode('write("lsp"); check if time($t), $t < ' + expires + ';');
  const admin = builder.build(PrivateKey.fromString(read("/issuer/private"))).toBase64();

  if (mode === "register") {
    check((await call(reader, "lsp_list_tenants")).tenants.length === 0, "fresh registry");
    const { secretKey, publicKey } = secp256k1.keygen();
    const request = randomBytes(32);
    const timestamp = Buffer.alloc(8);
    timestamp.writeBigUInt64BE(BigInt(Date.now()));
    const digest = ckbHash(Buffer.concat([
      Buffer.from("fiber-hosted-lsp-tenant-registry/v2"), Buffer.from(pubkey, "hex"),
      publicKey, request, timestamp,
    ]));
    const params = [{
      root_signer_pubkey: hex(publicKey), request_id: "0x" + hex(request),
      signed_at: "0x" + timestamp.readBigUInt64BE().toString(16),
      signature: hex(secp256k1.sign(digest, secretKey, { prehash: false })),
    }];
    await call(reader, "lsp_register_tenant", params, true);
    const registration = await call(admin, "lsp_register_tenant", params);
    const expected = ckbHash(Buffer.concat([Buffer.from("fiber-hosted-lsp-tenant-id/v1"), publicKey]));
    check(registration.tenant.tenant_id === hex(expected), "derived tenant");
    const ttl = Number(registration.expires_at_ms) - Date.now();
    check(ttl > 86_340_000 && ttl <= 86_400_000, "token expiry");
    await call(admin, "lsp_register_tenant", params, true);
    await call(registration.access_token, "lsp_get_status", [], true);
    const channels = await call(registration.access_token, "list_channels", [{}]);
    check(channels.channels.length === 0, "unfunded channel list");
  }
  const { tenants } = await call(reader, "lsp_list_tenants");
  check(tenants.length === 1, "one registered tenant");
  const { tenant_id, invoice_pubkey } = tenants[0];
  const tenant = await call(admin, "lsp_ensure_tenant", [{ tenant_id }]);
  check(tenant.invoice_pubkey === invoice_pubkey && tenant.channels.length === 0, "restored tenant");
  check(readdirSync("/tenants/tenants").includes(tenant_id), "tenant volume");
  console.log(createHash("sha256").update(pubkey + tenant_id + invoice_pubkey).digest("hex"));
}

run().catch(() => {
  console.error("Tenant drill failed at " + step);
  process.exitCode = 1;
});
