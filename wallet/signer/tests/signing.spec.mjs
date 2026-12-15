import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";

// Generate a new synthetic binding and independently verified signatures for each run.
// Keep signer bytes out of files, command arguments, logs and the product's WASM interface.
async function syntheticChannel() {
  const dir = mkdtempSync("/tmp/fibernuts-v2-");
  const path = join(dir, "fixture");
  const server = createServer();
  try {
    server.listen(path);
    await once(server, "listening");
    const read = once(server, "connection").then(async ([socket]) => {
      const chunks = [];
      for await (const chunk of socket) chunks.push(chunk);
      return JSON.parse(Buffer.concat(chunks).toString());
    });
    const run = promisify(execFile)("cargo", [
      "test", "--locked", "--lib", "tests::v2::verifies_both_v2_lanes_and_replays_only_the_committed_receipt", "--", "--exact",
    ], { cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: { ...process.env, FIBERNUTS_SYNTHETIC_SIGNER_SOCKET: path }, timeout: 90_000 });
    const [fixture] = await Promise.all([read, run]);
    return fixture;
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("Chrome commits and recovers both V2 commitment signatures against native MuSig2 vectors", async ({ page }) => {
  test.setTimeout(120_000);
  const fixture = await syntheticChannel();
  await page.goto("/signer/tests/browser.html");
  const outcome = await page.evaluate(async ({ snapshot, vectors, now }) => {
    let row = vectors[0].row;
    const { HostedSigner } = await import("/src/hosted/client.ts");
    const { RUSD, PUDGE, utf8 } = await import("/src/hosted/profile.ts");
    const lock = { codeHash: "0x" + "aa".repeat(32), hashType: "type", args: "0x1234" };
    const profile = { chain: PUDGE, mint: "https://mint.fibernuts.xyz", unit: "rusd", node: row.pubkey,
      origin: "https://synthetic.invalid", wallet: lock, shutdown: lock, asset: RUSD };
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
    Date.now = () => now;
    let status, watchHead, hideAfter;
    const channel = row.channel_id;
    window.fetch = async (url, init) => {
      if (url !== profile.origin + "/v1/tenant") throw new Error("Unexpected destination");
      const body = JSON.parse(atob(init.body.split(".")[1].replaceAll("-", "+").replaceAll("_", "/")));
      let result;
      if (body.method === "list_channels") result = { channels: [row] };
      else if (body.method === "get_channel_signing_status") {
        result = hideAfter && --hideAfter === 0
          ? { channel_id: channel, status: { type: "NoSignatureRequired" } } : status;
      } else if (body.method === "get_watchtower_signing_status") {
        watchHead = body.id;
        result = { channel_id: channel, status: { type: "NoSignatureRequired" } };
      } else throw new Error("Unexpected method");
      return Response.json({ id: body.id, result: JSON.stringify(result) });
    };
    let client = await HostedSigner.restore(profile, id);
    const results = [];
    for (const [index, vector] of vectors.entries()) {
      row = vector.row;
      status = vector.status;
      const stale = await client.reviewOpening(channel);
      row = { ...row, remote_balance: "0x1" };
      const changed = await client.confirmOpening(stale.ticket).then(() => "released", e => e.reason);
      row = vector.row;
      const reused = await Promise.resolve().then(() => client.confirmOpening(stale.ticket))
        .then(() => "released", e => e.reason);
      const interrupted = await client.reviewOpening(channel);
      const save = IDBObjectStore.prototype.put;
      if (index === 0) {
        // The first write acknowledges the final poll. Abort the signature
        // transaction at the same cursor, before any response may escape.
        let acknowledged;
        IDBObjectStore.prototype.put = function (value, key) {
          if (this.name === "profiles" && value.head === watchHead && value.pending === null) {
            if (acknowledged === watchHead) { this.transaction.abort(); return; }
            acknowledged = watchHead;
          }
          return save.call(this, value, key);
        };
      } else {
        // Simulate the request disappearing immediately after a successful commit.
        hideAfter = 2;
      }
      const failure = await client.confirmOpening(interrupted.ticket).then(() => "released", e => e.reason);
      IDBObjectStore.prototype.put = save;
      await client.close();
      client = await HostedSigner.restore(profile, id);
      const review = await client.reviewOpening(channel);
      const response = await client.confirmOpening(review.ticket);
      await client.close();
      client = await HostedSigner.restore(profile, id);
      const retry = await client.reviewOpening(channel);
      const saved = await client.confirmOpening(retry.ticket);
      results.push({ failure, changed, reused, savedBeforeRetry: review.signed,
        matches: response.partial_signature === vector.partial, signed: retry.signed,
        identical: JSON.stringify(response) === JSON.stringify(saved) });
    }
    row = vectors[0].row;
    status = vectors[0].status;
    const rewind = await client.reviewOpening(channel).then(() => "allowed", e => e.reason);
    await client.close();
    return { results, rewind };
  }, fixture);
  expect(outcome.rewind).toBe("RecoveryRequired");
  const verified = { matches: true, signed: true, identical: true, changed: "RecoveryRequired", reused: "SignerConflict" };
  expect(outcome.results).toEqual([
    { failure: "StorageFailure", savedBeforeRetry: false, ...verified },
    { failure: "RecoveryRequired", savedBeforeRetry: true, ...verified },
  ]);
});
