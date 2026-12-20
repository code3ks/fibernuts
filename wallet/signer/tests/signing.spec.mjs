import { expect, test } from "@playwright/test";

import { seed, syntheticChannel } from "./synthetic.mjs";

test("Chrome commits and recovers both V2 commitment signatures against native MuSig2 vectors", async ({ page }) => {
  test.setTimeout(120_000);
  const fixture = await syntheticChannel();
  const { wallet, shutdown, ...policy } = fixture.policy;
  await seed(page, fixture.snapshot, fixture.vectors[0].row.pubkey, policy);
  const outcome = await page.evaluate(async ({ vectors, now }) => {
    let row = vectors[0].row;
    const { HostedSigner } = await import("/src/hosted/client.ts");
    const { profile } = window;
    const id = window.client.approval.profile;
    Date.now = () => now;
    let status, watchHead, hideAfter;
    const channel = row.channel_id;
    window.fetch = async (url, init) => {
      if (url !== profile.origin + "/v1/tenant") throw new Error("Unexpected destination");
      const body = JSON.parse(atob(init.body.split(".")[1].replaceAll("-", "+").replaceAll("_", "/")));
      if (body.method !== "get_opening_status" || body.params.channel_id !== channel ||
          body.params.operation !== client.channel.checkpoint.operation || body.params.signing !== true) {
        throw new Error("Unexpected opening request");
      }
      watchHead = body.id;
      const idle = { channel_id: channel, status: { type: "NoSignatureRequired" } };
      const result = { all: { channels: [row] }, pending: { channels: [row] },
        signing: hideAfter && --hideAfter === 0 ? idle : status, tower: idle };
      return Response.json({ id: body.id, result: JSON.stringify(result) });
    };
    let client = window.client;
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
  }, { vectors: fixture.vectors, now: fixture.now });
  expect(outcome.rewind).toBe("RecoveryRequired");
  const verified = { matches: true, signed: true, identical: true, changed: "RecoveryRequired", reused: "SignerConflict" };
  expect(outcome.results).toEqual([
    { failure: "StorageFailure", savedBeforeRetry: false, ...verified },
    { failure: "RecoveryRequired", savedBeforeRetry: true, ...verified },
  ]);
});
