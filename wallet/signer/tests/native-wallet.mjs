import { randomBytes } from "node:crypto";
import { ccc } from "@ckb-ccc/ccc";
import { JsonRpcTransformers } from "@ckb-ccc/ccc/advanced";
import { simulatedJoyId } from "./joyid.mjs";

// Only synthetic transactions and accounts. Keep the test key outside the page.
export async function simulatedExtension(id) {
  const client = ccc.ClientPublicTestnet.new({ transport: { async request() { throw new Error("Unexpected RPC"); } } });
  const signer = new ccc.SignerCkbPrivateKey(client, randomBytes(32));
  const address = await signer.getAddressObjSecp256k1();
  const wrongNetwork = ccc.Address.from({ script: address.script, prefix: "ckb" }).toString();
  const lock = JsonRpcTransformers.scriptFrom(address.script);
  const known = await client.getKnownScript(ccc.KnownScript.Secp256k1Blake160);
  const deps = known.cellDeps.map(({ cellDep }) => JsonRpcTransformers.cellDepFrom(cellDep));
  const secondary = await new ccc.SignerCkbPrivateKey(client, randomBytes(32)).getAddressObjSecp256k1();
  const joyid = (await simulatedJoyId()).wallet;
  const test = {
    id, name: id === "rei" ? "Rei Wallet" : "UTXO Global", address: address.toString(),
    wallet: { lock, deps, types: [null] }, mode: "approve", prompts: 0, requests: 0,
    profiles(profile) {
      const alternate = (lock, walletDeps) => {
        const copy = structuredClone(profile);
        copy.wallet = copy.shutdown = { codeHash: lock.code_hash, hashType: lock.hash_type, args: lock.args };
        const policy = copy.funding.policy;
        policy.funding_deps.splice(-policy.wallet_deps.length, policy.wallet_deps.length, ...walletDeps);
        policy.wallet_deps = walletDeps;
        return copy;
      };
      const other = alternate(JsonRpcTransformers.scriptFrom(secondary.script), deps);
      return { joyid: alternate(joyid.lock, joyid.deps), rei: id === "rei" ? profile : other,
        utxoGlobal: id === "utxoGlobal" ? profile : other };
    },
    async install(page) {
      await page.exposeFunction("readSyntheticAccount", () => {
        test.requests++;
        if (test.mode === "unavailable") throw new Error("Synthetic wallet unavailable");
        if (test.mode === "wrongNetwork") return wrongNetwork;
        return (test.mode === "wrongAccount" ? secondary : address).toString();
      });
      await page.exposeFunction("signSyntheticOpening", async data => {
        test.prompts++;
        if (test.mode === "reject") throw new Error("Synthetic rejection");
        const tx = id === "rei" ? JsonRpcTransformers.transactionTo(data) : ccc.Transaction.from(data);
        const placeholder = ccc.WitnessArgs.from({ lock: new Uint8Array(65) }).toBytes();
        if (tx.witnesses[0] !== ccc.hexFrom(placeholder)) throw new Error("Wrong witness size");
        // The synthetic channel has wallet inputs zero and one and a peer at two.
        const digest = ccc.hashCkb(tx.hash(), ccc.numLeToBytes(placeholder.length, 8), placeholder, ccc.numLeToBytes(0, 8));
        const signature = ccc.signMessageSecp256k1(digest, signer.privateKey);
        tx.setWitnessArgs(0, { lock: signature });
        return id === "rei" ? JsonRpcTransformers.transactionFrom(tx) : JSON.parse(tx.stringify());
      });
      await page.exposeFunction("signSyntheticLogin", async text => {
        test.signIns = (test.signIns ?? 0) + 1;
        await test.beforeSignIn?.();
        if (test.mode === "reject") throw new Error("Declined");
        return ccc.signMessageSecp256k1(ccc.messageHashCkbSecp256k1(text), signer.privateKey);
      });
      await page.addInitScript(id => {
        const events = new Map();
        const on = (name, fn) => {
          if (!events.has(name)) events.set(name, new Set());
          events.get(name).add(fn);
        };
        const off = (name, fn) => events.get(name)?.delete(fn);
        window.replaceWallet = event => [...(events.get(event) ?? [])].forEach(fn => fn());
        const sign = async data => {
          const result = await window.signSyntheticOpening(data);
          if (window.changeDuringApproval) {
            window.changeDuringApproval = false;
            window.replaceWallet(id === "rei" ? "chainChanged" : "networkChanged");
          }
          return result;
        };
        if (id === "rei") {
          window.rei = { ckb: { on, off, isConnected: async () => true,
            request: ({ method, data }) => {
              if (method === "ckb_requestAccounts") return window.readSyntheticAccount();
              if (method === "ckb_signMessage") return window.signSyntheticLogin(data.message);
              if (method === "ckb_signTransaction") return sign(data.txSkeleton);
              throw new Error("Unexpected Rei request");
            } } };
        } else {
          window.utxoGlobal = { ckbSigner: { on, removeListener: off, connect: async () => {},
            getAccount: async () => [await window.readSyntheticAccount()], isConnected: async () => true,
            getNetwork: async () => "nervos_testnet",
            signMessage: message => window.signSyntheticLogin(message),
            signTransaction: tx => sign(JSON.parse(tx.stringify())) } };
        }
      }, id);
    },
  };
  return test;
}
