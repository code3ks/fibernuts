import { expect, test } from "@playwright/test";
import { withProvider } from "./provider.mjs";

test("a tab resuming after the request deadline discards the reply and reconciles first", async ({ baseURL }) => {
  await withProvider(baseURL, async ({ page, restore, control }) => {
    const result = await page.evaluate(async () => {
      const clock = Date.now;
      const send = window.fetch;
      window.fetch = async (...args) => {
        const reply = await send(...args);
        Date.now = () => clock() + 31_000;
        window.fetch = send;
        return reply;
      };
      try {
        const fault = await window.client.register().then(() => "accepted", e => e.reason);
        return [fault, window.client.status.expires];
      } finally {
        Date.now = clock;
        window.fetch = send;
      }
    });
    expect(result).toEqual(["Unavailable", null]);
    await restore();
    expect(await page.evaluate(() => window.client.status.phase)).toBe("RegistrationPending");
    await page.evaluate(() => window.client.register());
    expect(control.registered).toBe(2);
  });
});

test("a lost registration reply requires a fresh proof under the original root", async ({ baseURL }) => {
  test.setTimeout(60_000);
  await withProvider(baseURL, async ({ page, restore, approval, control }) => {
    const first = await page.evaluate(async () => {
      const send = window.fetch;
      window.fetch = async (...args) => {
        const reply = await send(...args);
        window.fetch = send;
        if (!reply.ok) throw new Error();
        await reply.body.cancel();
        throw new TypeError("lost");
      };
      return window.client.register().then(() => "allowed", e => e.reason);
    });
    expect(first).toBe("Unavailable");
    expect(control.registered).toBe(1);
    expect(await restore()).toEqual(approval);
    expect(await page.evaluate(() => window.client.status.phase)).toBe("RegistrationPending");
    await page.evaluate(() => window.client.register());
    expect(control.registered).toBe(2);
    expect(await page.evaluate(() => window.client.status.phase)).toBe("SignerReady");
  }, process.env.FIBERNUTS_DRILL_NODE);
});

test("signing out aborts a delayed response, rejects duplicate work and retains the root", async ({ baseURL }) => {
  await withProvider(baseURL, async ({ page, restore, approval }) => {
    const outcome = await page.evaluate(async () => {
      const send = window.fetch;
      const arrived = Promise.withResolvers();
      const wait = Promise.withResolvers();
      window.fetch = async (...args) => {
        const reply = await send(...args);
        arrived.resolve();
        await wait.promise;
        return reply;
      };
      const pending = window.client.register().then(() => "allowed", e => e.reason);
      await arrived.promise;
      let duplicate;
      try { await window.client.register(); } catch (e) { duplicate = e.reason; }
      const logout = window.client.logout();
      wait.resolve();
      await logout;
      return [await pending, duplicate, window.client.status.phase];
    });
    expect(outcome).toEqual(["SignedOut", "Busy", "SignedOut"]);
    expect(await restore()).toEqual(approval);
    expect(await page.evaluate(() => window.client.status.expires)).toBeNull();
    const offline = await page.evaluate(async () => {
      const send = window.fetch;
      let dispatched = false;
      window.fetch = () => { dispatched = true; throw new Error("offline"); };
      try {
        const resume = await window.client.resume().then(() => "allowed", e => e.reason);
        const prepare = await window.client.prepareOpening(window.intent).then(() => "allowed", e => e.reason);
        return [resume, prepare, dispatched, window.client.status.phase, window.client.needsRenewal()];
      } finally { window.fetch = send; }
    });
    expect(offline).toEqual(["SignedOut", "SignedOut", false, "SignedOut", false]);
    await page.evaluate(() => window.client.register());
    expect(await page.evaluate(() => window.client.status.phase)).toBe("SignerReady");
  });
});

test("a failed cursor write stops the request or recovers its receipt on reload", async ({ baseURL }) => {
  await withProvider(baseURL, async ({ page, restore, approval, control }) => {
    await page.evaluate(() => window.client.register());
    for (const afterSend of [false, true]) {
      const result = await page.evaluate(async afterSend => {
        const send = window.fetch, put = IDBObjectStore.prototype.put;
        let requests = 0;
        window.fetch = (...args) => { requests++; return send(...args); };
        IDBObjectStore.prototype.put = function (value, key) {
          if (this.name === "profiles" && (value.pending === null) === afterSend) {
            return this.transaction.abort();
          }
          return put.call(this, value, key);
        };
        try {
          const fault = await window.client.resume().then(() => "accepted", e => e.reason);
          return { fault, requests };
        } finally {
          window.fetch = send;
          IDBObjectStore.prototype.put = put;
        }
      }, afterSend);
      expect(result).toEqual({ fault: "StorageFailure", requests: Number(afterSend) });
      expect(await restore()).toEqual(approval);
      await page.evaluate(() => window.client.resume());
      expect(await page.evaluate(() => window.client.status.phase)).toBe("SignerReady");
      expect(control.registered).toBe(1);
    }
  });
});

test("a rolled-back browser record cannot acquire signing authority after reload", async ({ baseURL }) => {
  await withProvider(baseURL, async ({ page, restore }) => {
    await page.evaluate(async () => {
      await window.client.register();
      const db = await new Promise(resolve => {
        const req = indexedDB.open("fibernuts.hosted-signer");
        req.onsuccess = () => resolve(req.result);
      });
      const old = await new Promise(resolve => {
        const req = db.transaction("profiles").objectStore("profiles").getAll();
        req.onsuccess = () => resolve(req.result[0]);
      });
      await window.client.prepareOpening(window.intent);
      await window.client.close();
      await new Promise(resolve => {
        const tx = db.transaction("profiles", "readwrite");
        tx.objectStore("profiles").put(old, old.device.context);
        tx.oncomplete = resolve;
      });
      db.close();
    });
    await restore();
    const result = await page.evaluate(async () => {
      const resume = await window.client.resume().then(() => "allowed", e => e.reason);
      const retry = await window.client.register().then(() => "allowed", e => e.reason);
      return [resume, retry, window.client.status.phase];
    });
    expect(result).toEqual(["SignerConflict", "SignerConflict", "RecoveryRequired"]);
  });
});

test("an aborted secret-nonce commit never advertises public material", async ({ baseURL }) => {
  await withProvider(baseURL, async ({ page, restore }) => {
    const result = await page.evaluate(async () => {
      await window.client.register();
      const send = window.fetch;
      let posted = false;
      let failed = false;
      const save = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value, key) {
        if (this.name === "profiles" && value.ciphertext.byteLength > 8192) {
          failed = true;
          this.transaction.abort();
          return;
        }
        return save.call(this, value, key);
      };
      window.fetch = (...args) => {
        if (failed) posted = true;
        return send(...args);
      };
      const result = await window.client.prepareOpening(window.intent).then(() => "allowed", e => e.reason);
      return { result, failed, posted };
    });
    expect(result).toEqual({ result: "StorageFailure", failed: true, posted: false });
    await restore();
    expect(await page.evaluate(() => window.client.pendingOpening)).toBeNull();
    expect(await page.evaluate(async () => (await window.client.prepareOpening(window.intent)).v2_nonces.length)).toBe(64);
  });
});

test("replayed and altered authorizations fail at the provider before the RPC", async ({ baseURL }) => {
  await withProvider(baseURL, async ({ page, control }) => {
    const results = await page.evaluate(async () => {
      const send = window.fetch;
      const codes = [];
      window.fetch = async (url, init) => {
        const [header, payload, signature] = init.body.split(".");
        const request = JSON.parse(atob(payload.replaceAll("-", "+").replaceAll("_", "/")));
        if (request.method === "reserve_opening") {
          for (const change of [
            { amount: "2000000" }, { operation: "00".repeat(16) }, { asset: null },
            { expires: Date.now() - 1000 }, { counterparty: "03" + "00".repeat(32) },
            { tenant: "11".repeat(32) }, { chain: "0x" + "00".repeat(32) },
          ]) {
            const altered = structuredClone(request);
            Object.assign(altered.params.intent, change);
            const data = btoa(JSON.stringify(altered)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
            codes.push((await send(url, { ...init, body: [header, data, signature].join(".") })).status);
          }
        }
        const response = await send(url, init);
        if (["register", "reserve_opening"].includes(request.method)) codes.push((await send(url, init)).status);
        return response;
      };
      await window.client.register();
      await window.client.prepareOpening(window.intent);
      return codes;
    });
    expect(results).toEqual([409, 403, 403, 403, 403, 403, 403, 403, 409]);
    expect(control.registered).toBe(1);
  });
});
