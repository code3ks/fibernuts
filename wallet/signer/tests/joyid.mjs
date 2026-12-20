import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { ccc } from "@ckb-ccc/ccc";
import { decodeSearch, encodeSearch } from "@joyid/common";

// An isolated passkey for the simulated account only. No provider or CKB calls.
export async function simulatedJoyId() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const pubkey = Buffer.concat([jwk.x, jwk.y].map(x => Buffer.from(x, "base64url"))).toString("hex");
  const client = ccc.ClientPublicTestnet.new({ transport: { async request() { throw new Error("Unexpected RPC"); } } });
  const known = await client.getKnownScript(ccc.KnownScript.JoyId);
  const args = "0x0001" + ccc.hashCkb("0x" + pubkey).slice(2, 42);
  const address = ccc.Address.fromScript({ ...known, args }, client).toString();
  const wallet = {
    lock: { code_hash: known.codeHash, hash_type: known.hashType, args },
    types: known.cellDeps.map(({ type }) => ({ code_hash: type.codeHash, hash_type: type.hashType, args: type.args })),
    deps: known.cellDeps.map((_, i) => ({
      out_point: { tx_hash: "0x" + String(70 + i).repeat(32), index: "0x0" }, dep_type: "code",
    })),
  };
  const provider = "https://testnet.joyid.dev";
  const sha = data => createHash("sha256").update(data).digest();
  const auth = Buffer.concat([sha("testnet.joyid.dev"), Buffer.from([5, 0, 0, 0, 1])]);
  const identity = { pubkey, keyType: "main_key", alg: -7, address };
  function assertion(challenge, dsaEncoding) {
    const client = Buffer.from(JSON.stringify({
      type: "webauthn.get", origin: provider, challenge: Buffer.from(challenge).toString("base64url"),
    }));
    const signature = sign("sha256", Buffer.concat([auth, sha(client)]), { key: privateKey, dsaEncoding });
    return { message: Buffer.concat([auth, client]), signature };
  }

  const test = {
    wallet, address, pubkey, mode: "approve", prompts: 0, requests: 0,
    witness(challenge) {
      const { message, signature } = assertion(challenge, "ieee-p1363");
      if (test.mode === "wrongSignature") signature[0] ^= 1;
      return "0x01" + pubkey + signature.toString("hex") + message.toString("hex");
    },
    async install(page) {
      const app = new URL(page.url()).origin;
      await page.context().route(provider + "/**", async route => {
        const url = new URL(route.request().url());
        if (!url.searchParams.has("_data_")) return route.abort();
        const payload = decodeSearch(url.searchParams.get("_data_"));
        const html = script => route.fulfill({ contentType: "text/html", body: "<script>" + script + "</script>" });
        const send = value => html("opener.postMessage(" + JSON.stringify(value) + "," + JSON.stringify(app) + ")");
        if (url.pathname === "/auth") {
          test.requests++;
          if (test.mode === "unavailable") return send({ type: "Auth", error: "Synthetic provider unavailable" });
          if (test.mode === "subkey") return send({ type: "Auth", data: { ...identity, keyType: "sub_key" } });
          const data = test.mode === "wrongNetwork" ? { ...identity, address: "ckb" + address.slice(3) } : identity;
          return send({ type: "Auth", data });
        }
        if (url.pathname === "/sign-message" && payload.address === address && url.searchParams.get("type") === "popup") {
          test.signIns = (test.signIns ?? 0) + 1;
          const type = "SignMessage";
          if (test.mode === "reject") return send({ type, error: "Declined" });
          const { signature, message } = assertion(test.mode === "wrongChallenge" ? "other" : payload.challenge, "der");
          return send({ type, data: { ...identity, challenge: payload.challenge,
            signature: signature.toString("base64url"), message: message.toString("base64url") } });
        }
        test.prompts++;
        if (url.pathname === "/sign-message" && payload.address === address && url.searchParams.get("type") === "redirect") {
          const { signature, message } = assertion(payload.challenge, "der");
          const data = { ...identity, state: payload.state, challenge: payload.challenge,
            signature: signature.toString("base64url"), message: message.toString("base64url") };
          const next = new URL(payload.redirectURL);
          next.searchParams.set("_data_", encodeSearch({ type: "SignMessage", data }));
          return html("location.replace(" + JSON.stringify(next.href) + ")");
        }
        const type = "SignCkbRawTx";
        if (url.pathname !== "/sign-ckb-raw-tx" || payload.signerAddress !== address ||
            JSON.stringify(payload.witnessIndexes) !== "[0,1]" || payload.tx.inputs.some(i => i.cellOutput || i.outputData)) {
          return send({ type, error: "Unexpected wallet request" });
        }
        if (test.mode === "reject") return send({ type, error: "User declined synthetic request" });
        const tx = ccc.Transaction.from(payload.tx);
        const dummy = ccc.WitnessArgs.from({ lock: new Uint8Array(129) }).toBytes();
        const hash = ccc.hashCkb(tx.hash(), ccc.numLeToBytes(dummy.length, 8), dummy, ccc.numLeToBytes(0, 8)).slice(2);
        const lock = test.witness(test.mode === "wrongChallenge" ? "0".repeat(64) : hash);
        tx.setWitnessArgs(0, { lock, ...(test.mode === "extraField" && { inputType: "0x01" }) });
        if (test.mode === "peerWitness") tx.witnesses[2] = "0x0123";
        if (test.mode === "reorder") tx.cellDeps.reverse();
        return send({ type, data: { tx: JSON.parse(tx.stringify()) } });
      });
    },
  };
  return test;
}
