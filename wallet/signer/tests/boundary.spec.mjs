import { expect, test } from "@playwright/test";
import { withProvider } from "./provider.mjs";

test("wrong profiles and altered opening terms fail before any signed request", async ({ baseURL }) => {
  await withProvider(baseURL, async ({ page }) => {
    const results = await page.evaluate(async () => {
      const { HostedSigner } = await import("/src/hosted/client.ts");
      const intent = window.intent;
      const approval = window.client.approval;
      const lock = { codeHash: "0x" + "aa".repeat(32), hashType: "type", args: "0x1234" };
      const profile = { chain: intent.chain, asset: intent.asset, mint: "https://mint.fibernuts.xyz", unit: "rusd",
        origin: approval.origin, node: approval.node, wallet: lock, shutdown: lock };
      let requests = 0;
      window.fetch = () => { requests++; throw new Error(); };
      const failures = [];
      const denied = async action => {
        try { await action(); failures.push("allowed"); } catch (e) { failures.push(e.reason); }
      };
      for (const change of [
        { tenant: "00".repeat(32) }, { operation: "short" }, { amount: "01" }, { amount: "0" },
        { amount: (1n << 128n).toString() }, { amount: 42 }, { asset: { ...intent.asset, args: "0x00" } },
        { chain: "mainnet" }, { counterparty: approval.root }, { expires: Date.now() }, { public: true },
      ]) await denied(() => window.client.prepareOpening({ ...intent, ...change }));
      await window.client.close();
      for (const change of [
        { origin: "http://private.example" }, { origin: approval.origin + "/rpc" }, { chain: "mainnet" },
        { mint: "https://susd.fibernuts.xyz" }, { unit: "susd" }, { wallet: { ...lock, extra: true } },
        { asset: { ...intent.asset, hashType: "data" } }, { asset: null }, { extra: true },
      ]) await denied(() => HostedSigner.restore({ ...profile, ...change }, approval.profile));
      const invalid = failures.splice(0);
      for (const change of [
        { origin: "https://other.example" }, { node: approval.root },
        { wallet: { ...lock, args: "0x01" } }, { shutdown: { ...lock, args: "0x02" } },
      ]) await denied(() => HostedSigner.restore({ ...profile, ...change }, approval.profile));
      await denied(() => HostedSigner.create(profile));
      return { invalid, failures, requests };
    });
    expect(results).toEqual({ invalid: Array(20).fill("ScopeMismatch"),
      failures: Array(5).fill("SignerConflict"), requests: 0 });
  });
});

test("expired access is scrubbed before dispatch and malformed renewals never expose a credential", async ({ baseURL }) => {
  await withProvider(baseURL, async ({ page, control, restore }) => {
    await page.evaluate(() => window.client.register());
    const outcome = await page.evaluate(async () => {
      const expires = window.client.status.expires;
      const send = window.fetch;
      const clock = Date.now;
      let posted = false;
      try {
        window.fetch = () => { posted = true; throw new Error(); };
        Date.now = () => expires;
        const failure = await window.client.resume().then(() => "allowed", e => e.reason);
        return [posted, failure, window.client.needsRenewal(), window.client.status.expires];
      } finally {
        Date.now = clock;
        window.fetch = send;
      }
    });
    expect(outcome).toEqual([false, "AuthExpired", true, null]);
    await restore();
    for (const mutate of [
      reply => { reply.tenant.invoice_pubkey = reply.tenant.root_signer_pubkey; },
      reply => { reply.expires_at_ms = "0x1"; },
      reply => { reply.extra = "synthetic-sensitive-value"; },
    ]) {
      control.beforeReply = mutate;
      const message = await page.evaluate(() => window.client.register().then(() => "allowed", e => e.message));
      expect(message).toBe("UnknownData");
      await restore();
      expect(await page.evaluate(() => window.client.status.phase)).toBe("RegistrationPending");
    }
    control.beforeReply = undefined;
    await page.evaluate(() => window.client.register());
    control.channels = [{ channel_id: "0x" + "11".repeat(32) }];
    expect(await page.evaluate(() => window.client.resume().then(() => "allowed", e => e.reason))).toBe("UnknownData");
    expect(await page.evaluate(() => window.client.status.phase)).toBe("RecoveryRequired");
  });
});

test("transport sends credentials only to the pinned HTTPS origin and refuses a redirected response", async ({ baseURL }) => {
  await withProvider(baseURL, async ({ page, origin }) => {
    const scope = await page.evaluate(async origin => {
      const send = window.fetch;
      const calls = [];
      window.fetch = (url, init) => {
        calls.push([url === origin + "/v1/tenant", init.credentials, init.redirect, init.cache,
          init.referrerPolicy, Boolean(init.headers.Authorization)]);
        return send(url, init);
      };
      await window.client.register();
      return calls;
    }, origin);
    expect(scope).toEqual([false, true, true].map(auth => [true, "omit", "error", "no-store", "no-referrer", auth]));
    let followed = false;
    await page.route(origin + "/redirected", route => { followed = true; return route.abort(); });
    await page.route(origin + "/v1/tenant", route => route.fulfill({
      status: 307, headers: { Location: origin + "/redirected", "Access-Control-Allow-Origin": baseURL },
    }));
    const error = await page.evaluate(() => window.client.resume().then(() => "allowed", e => e.message));
    expect(error).toBe("Unavailable");
    expect(followed).toBe(false);
  });
});

test("tampering with encrypted state prevents restore and never generates a replacement", async ({ baseURL }) => {
  await withProvider(baseURL, async ({ page, restore }) => {
    await page.evaluate(async () => {
      await window.client.register();
      await window.client.close();
      const db = await new Promise(resolve => {
        const req = indexedDB.open("fibernuts.hosted-signer");
        req.onsuccess = () => resolve(req.result);
      });
      await new Promise(resolve => {
        const tx = db.transaction("profiles", "readwrite");
        const store = tx.objectStore("profiles");
        const request = store.openCursor();
        request.onsuccess = () => {
          const cursor = request.result;
          const record = cursor.value;
          new Uint8Array(record.ciphertext)[0] ^= 1;
          cursor.update(record);
        };
        tx.oncomplete = resolve;
      });
      db.close();
    });
    await expect(restore()).rejects.toThrow("StorageFailure");
    await expect(restore()).rejects.toThrow("StorageFailure");
  });
});

test("independent signers survive a missing wallet hint and require a choice for multiple matches", async ({ baseURL }) => {
  await withProvider(baseURL, async ({ page }) => {
    const result = await page.evaluate(async () => {
      const { HostedSigner } = await import("/src/hosted/client.ts");
      const { Vault } = await import("/src/hosted/vault.ts");
      const first = window.client.channel.profile;
      const original = window.client.approval;
      await window.client.close();
      const legacy = async abort => {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open("fibernuts.hosted-signer");
          request.onsuccess = () => resolve(request.result);
          request.onerror = reject;
        });
        try {
          await new Promise((resolve, reject) => {
            const tx = db.transaction("profiles", "readwrite");
            tx.oncomplete = resolve;
            tx.onabort = abort ? resolve : reject;
            const store = tx.objectStore("profiles");
            const request = store.get(original.context);
            request.onsuccess = () => {
              const record = request.result;
              delete record.device.wallet;
              store.put(record, original.context);
              if (abort) tx.abort();
            };
          });
        } finally { db.close(); }
      };
      await legacy(true);
      const unchanged = (await Vault.savedWallets()).length;
      await legacy(false);
      const other = { ...first.wallet, args: "0x5678" };
      const second = { ...first, wallet: other, shutdown: other };
      const signer = await HostedSigner.create(second);
      const alternate = signer.approval;
      await signer.close();
      const visible = (await Vault.savedWallets()).length;
      const reason = async task => {
        try { await task; return "accepted"; } catch (e) { return e.reason; }
      };
      const ambiguous = await reason(HostedSigner.existing([second, first]));
      const restored = await HostedSigner.existing([first, second], original.profile);
      const same = restored.approval.root === original.root;
      await restored.close();
      const account = await HostedSigner.existing([first, second], alternate.profile);
      const separate = original.root !== account.approval.root && alternate.root === account.approval.root;
      await account.close();
      const wrong = await reason(HostedSigner.create({ ...first, origin: "https://other.invalid" }));
      return { unchanged, visible, ambiguous, same, separate, wrong, count: (await Vault.savedWallets()).length };
    });
    expect(result).toEqual({ unchanged: 1, visible: 1, ambiguous: "SelectAccount", same: true,
      separate: true, wrong: "SignerConflict", count: 2 });
  });
});
