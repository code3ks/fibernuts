// One-time offline provisioning for an existing testnet installation.
import { chmodSync, chownSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { BiscuitBuilder, PrivateKey } from "@biscuit-auth/biscuit-wasm";
import { initialize } from "./self-service.mjs";
import { openHistory } from "./protection.mjs";
import { provider } from "../../wallet/src/hosted/provider.ts";

process.umask(0o077);
const read = file => readFileSync(file, "utf8").trim();
const roles = {
  service: 'write("lsp");',
  observer: 'read("channels");',
  acceptor: 'read("channels"); write("channels");',
};
const volumes = ["accounts", "history", ...Object.keys(roles)];
if (read("/issuer/identity") !== provider.node || volumes.some(dir => readdirSync("/" + dir).length)) {
  throw new Error("Expected the pinned provider and empty service volumes");
}
const issuer = PrivateKey.fromString(read("/issuer/private"));
for (const dir of volumes) {
  chmodSync("/" + dir, 0o700);
  chownSync("/" + dir, 10001, 10001);
}
for (const [role, rights] of Object.entries(roles)) {
  const builder = new BiscuitBuilder();
  builder.addCode(rights);
  const path = "/" + role + "/token";
  writeFileSync(path, builder.build(issuer).toBase64(), { flag: "wx", mode: 0o400, flush: true });
  chownSync(path, 10001, 10001);
}
initialize("/accounts");
chownSync("/accounts/accounts.sqlite", 10001, 10001);
openHistory("/history/monitor.sqlite").close();
chownSync("/history/monitor.sqlite", 10001, 10001);
