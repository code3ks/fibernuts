import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
// Generate a new synthetic binding and independently verified signatures for each run.
// Keep signer bytes out of files, command arguments, logs and the product's WASM interface.
export async function syntheticChannel(wallet, opening, check) {
  const dir = mkdtempSync("/tmp/fibernuts-v2-");
  const path = join(dir, "fixture");
  const server = createServer();
  try {
    server.listen(path);
    await once(server, "listening");
    const read = once(server, "connection").then(async ([socket]) => {
      if (opening) socket.end(JSON.stringify({ opening, check }));
      const chunks = [];
      for await (const chunk of socket) chunks.push(chunk);
      return JSON.parse(Buffer.concat(chunks).toString());
    });
    const name = opening ? "peer_uses_only_the_requested_public_nonces" :
      "verifies_both_v2_lanes_and_replays_only_the_committed_receipt";
    const run = promisify(execFile)("cargo", [
      "test", "--locked", "--lib", "tests::v2::" + name, "--", "--exact",
    ], { cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: { ...process.env, FIBERNUTS_SYNTHETIC_SIGNER_SOCKET: path,
        FIBERNUTS_SYNTHETIC_WALLET: JSON.stringify(wallet) }, timeout: 90_000 });
    const [fixture] = await Promise.all([read, run]);
    return fixture;
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function seed(page, snapshot, node, policy, origin = "https://synthetic.invalid") {
  if (origin === "https://synthetic.invalid") await page.goto("/signer/tests/browser.html");
  return page.evaluate(async ({ snapshot, node, policy, origin }) => {
    const { HostedSigner } = await import("/src/hosted/client.ts");
    const { RUSD, PUDGE, utf8 } = await import("/src/hosted/profile.ts");
    const { code_hash: codeHash, hash_type: hashType, args } = snapshot.channel.policy.wallet;
    const lock = { codeHash, hashType, args };
    const profile = { chain: PUDGE, mint: "https://mint.fibernuts.xyz", unit: "rusd", node,
      origin, wallet: lock, shutdown: lock, asset: RUSD };
    if (policy) profile.funding = { rpc: "https://chain.invalid", policy };
    const fresh = await HostedSigner.create(profile);
    const id = fresh.approval.profile;
    await fresh.close();

    // Seed this isolated test browser's vault directly. The simulated channel never
    // passes through registration or an unverified network binding.
    const db = await new Promise(resolve => {
      const request = indexedDB.open("fibernuts.hosted-signer");
      request.onsuccess = () => resolve(request.result);
    });
    const record = await new Promise(resolve => {
      const request = db.transaction("profiles").objectStore("profiles").get(fresh.approval.context);
      request.onsuccess = () => resolve(request.result);
    });
    const { device, revision, tag, head, pending, checkedAt } = record;
    snapshot.profile = device.context;
    snapshot.channel.point.profile = "0x" + id;
    const additionalData = utf8.encode(JSON.stringify([
      "fiber-signer-v1", device.id, device.context, device.publicKey, revision, tag, head, pending, checkedAt,
    ]));
    record.iv = crypto.getRandomValues(new Uint8Array(12));
    record.ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv: record.iv, additionalData },
      device.seal, utf8.encode(JSON.stringify(snapshot)));
    await new Promise(resolve => {
      const tx = db.transaction("profiles", "readwrite");
      tx.objectStore("profiles").put(record, device.context);
      tx.oncomplete = resolve;
    });
    db.close();
    window.profile = profile;
    window.client = await HostedSigner.restore(profile, id);
    return window.client.approval;
  }, { snapshot, node, policy, origin });
}
