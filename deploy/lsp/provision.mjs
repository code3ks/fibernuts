import { createECDH, randomBytes } from "node:crypto";
import { chmodSync, chownSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { BiscuitBuilder, PrivateKey, SignatureAlgorithm } from "@biscuit-auth/biscuit-wasm";

const volumes = ["/state", "/tenants", "/issuer", "/probe"];
const uid = 10001;

function save(path, value, mode = 0o400) {
  writeFileSync(path, value, { flag: "wx", mode, flush: true });
  chownSync(path, uid, uid);
}

function provision() {
  if ([...volumes, "/backups"].some((dir) => readdirSync(dir).length !== 0)) {
    throw new Error("Expected an entirely new installation");
  }
  for (const dir of [...volumes, "/backups", "/state/ckb", "/state/fiber"]) {
    if (dir.startsWith("/state/")) mkdirSync(dir);
    chmodSync(dir, 0o700);
    chownSync(dir, uid, uid);
  }

  const issuer = new PrivateKey(SignatureAlgorithm.Ed25519);
  const health = new BiscuitBuilder();
  health.addCode('read("node"); read("lsp");');
  save("/issuer/private", issuer.toString());
  save("/issuer/public", issuer.getPublicKey().toString());
  if (process.argv[2] === "--disposable") save("/issuer/disposable", "test");
  save("/probe/token", health.build(issuer).toBase64());
  save("/issuer/password", randomBytes(32).toString("hex"));

  // RC2 expects raw network key bytes and encrypts a hex CKB key on first load.
  const network = createECDH("secp256k1");
  const identity = network.generateKeys("hex", "compressed");
  // OpenSSL can omit high zero bytes. Both Fiber secrets must be exactly 32 bytes.
  save("/state/fiber/sk", Buffer.from(network.getPrivateKey("hex").padStart(64, "0"), "hex"));
  const ckb = createECDH("secp256k1");
  ckb.generateKeys();
  save("/state/ckb/key", ckb.getPrivateKey("hex").padStart(64, "0"), 0o600);
  save("/state/first-start", "new");
  for (const dir of volumes) save(dir + "/identity", identity);
}

try {
  process.umask(0o077);
  provision();
  console.log("Created a fresh, unfunded testnet node. Back up the complete installation.");
} catch {
  console.error("Provisioning refused. Check for existing or partially initialized volumes.");
  process.exitCode = 1;
}
