import { createPublicKey, verify } from "node:crypto";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { blake2b } from "@noble/hashes/blake2.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { joyId, native, omni, publicProfile, registrationBinding, signInMessage } from "../../wallet/src/hosted/provider.ts";
import { deviceKey } from "./tenant-registry.mjs";
import { Denied, digest, fields, hash, requireThat } from "./tenant-scope.mjs";

const bytes = hex => Buffer.from(hex, "hex");
const hex = data => Buffer.from(data).toString("hex");
const ckbHash = data => blake2b(data, { dkLen: 32, personalization: Buffer.from("ckb-default-hash") });

function verifyRoot(approval, proof, message, now) {
  fields(proof, "root_signer_pubkey request_id signed_at signature");
  const { root_signer_pubkey, request_id, signed_at, signature } = proof;
  const at = Number(signed_at);
  requireThat(root_signer_pubkey === approval.root && request_id === "0x" + digest("FiberNuts root\n" + message) &&
    Number.isSafeInteger(at) && signed_at === "0x" + at.toString(16) && at >= now - 300_000 && at <= now + 30_000 &&
    typeof signature === "string" && /^[a-f0-9]{128}$/.test(signature));
  const root = bytes(approval.root);
  const tenant = ckbHash(Buffer.concat([Buffer.from("fiber-hosted-lsp-tenant-id/v1"), root]));
  requireThat(hex(tenant) === approval.tenant);
  // RC2 TenantRegistryPayload uses compressed keys and a big-endian millisecond timestamp.
  const time = Buffer.alloc(8);
  time.writeBigUInt64BE(BigInt(at));
  const payload = Buffer.concat([Buffer.from("fiber-hosted-lsp-tenant-registry/v2"), bytes(approval.node),
    root, bytes(request_id.slice(2)), time]);
  requireThat(secp256k1.verify(bytes(signature), ckbHash(payload), root, { prehash: false }));
}

function verifyPasskey(args, proof, message) {
  fields(proof, "key assertion signature");
  const { key, assertion, signature } = proof;
  requireThat(typeof key === "string" && /^[a-f0-9]{128}$/.test(key) &&
    args === "0x0001" + hex(ckbHash(bytes(key))).slice(0, 40) &&
    typeof signature === "string" && /^[a-f0-9]{128}$/.test(signature) &&
    typeof assertion === "string" && /^(?:[a-f0-9]{2}){38,4096}$/.test(assertion));
  const publicKey = createPublicKey({ format: "jwk", key: {
    kty: "EC", crv: "P-256", x: bytes(key.slice(0, 64)).toString("base64url"), y: bytes(key.slice(64)).toString("base64url"),
  } });
  const data = bytes(assertion);
  const auth = data.subarray(0, 37);
  const client = data.subarray(37);
  const json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(client));
  requireThat((auth[32] & 5) === 5 &&
    [digest("testnet.joyid.dev"), digest("joyid.dev")].includes(hex(auth.subarray(0, 32))) &&
    json?.type === "webauthn.get" && json.origin === "https://testnet.joyid.dev" &&
    (json.crossOrigin === false || json.crossOrigin === undefined) &&
    json.challenge === Buffer.from(message).toString("base64url"));
  requireThat(verify("sha256", Buffer.concat([auth, bytes(digest(client))]),
    { key: publicKey, dsaEncoding: "ieee-p1363" }, bytes(signature)));
}

function verifyAccount({ codeHash, args }, proof, message) {
  if (codeHash === joyId) return verifyPasskey(args, proof, message);
  fields(proof, "signature");
  requireThat(typeof proof.signature === "string" && /^[a-f0-9]{130}$/.test(proof.signature));
  const signature = bytes(proof.signature);
  const evm = codeHash === omni;
  const payload = evm
    ? keccak_256(Buffer.from("\x19Ethereum Signed Message:\n" + Buffer.byteLength(message) + message))
    : ckbHash(Buffer.from("Nervos Message:" + message));
  const v = signature[64];
  const recovery = evm && v >= 27 ? v - 27 : v;
  requireThat(recovery <= (evm ? 1 : 3));
  const compact = signature.subarray(0, 64);
  const key = secp256k1.recoverPublicKey(Buffer.concat([Buffer.from([recovery]), compact]), payload, { prehash: false });
  requireThat(secp256k1.verify(compact, payload, key, { prehash: false }));
  if (evm) {
    const uncompressed = secp256k1.Point.fromBytes(key).toBytes(false);
    requireThat(args === "0x12" + hex(keccak_256(uncompressed.subarray(1))).slice(-40) + "00");
  } else requireThat(codeHash === native && args === "0x" + hex(ckbHash(key)).slice(0, 40));
}

export function verifySignIn(site, request, challenge, now = Date.now()) {
  try {
    fields(request, "approval wallet nonce proof deviceSignature account");
    const { approval, wallet, nonce, proof, deviceSignature, account } = request;
    const key = deviceKey(approval);
    fields(wallet, "codeHash hashType args");
    const profile = publicProfile(wallet);
    const binding = digest(registrationBinding(site, approval));
    requireThat(challenge.binding === binding && hash(nonce) && nonce === challenge.nonce && challenge.expires > now &&
      approval.origin === profile.origin && approval.node === profile.node && approval.context === digest(JSON.stringify(profile)) &&
      typeof deviceSignature === "string" && /^[a-f0-9]{128}$/.test(deviceSignature));
    const message = signInMessage(site, binding, nonce, challenge.expires);
    requireThat(verify("sha256", Buffer.from("FiberNuts browser\n" + message),
      { key, dsaEncoding: "ieee-p1363" }, bytes(deviceSignature)));
    verifyRoot(approval, proof, message, now);
    verifyAccount(wallet, account, message);
    return { binding, profile };
  } catch { throw new Denied(403); }
}
