import { expect, test } from "@playwright/test";

async function setup() {
  const path = "/src/hosted/";
  const { Vault }: typeof import("../../src/hosted/vault") = await import(path + "vault.ts");
  const { PUDGE, RUSD, bindProfile }: typeof import("../../src/hosted/profile") = await import(path + "profile.ts");
  const lock = { codeHash: "0x" + "ab".repeat(32), hashType: "type" as const, args: "0x0123" };
  const profile = bindProfile({
    origin: "https://private.example", chain: PUDGE, mint: "https://mint.fibernuts.xyz", unit: "rusd",
    node: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
    asset: RUSD, wallet: lock, shutdown: lock,
  });
  Object.assign(window, { Vault, profile });
}

test("seals the SDK identity and enforces one device writer across tabs", async ({ page, context }) => {
  const other = await context.newPage();
  await Promise.all([page.goto("/signer/tests/browser.html"), other.goto("/signer/tests/browser.html")]);
  await page.evaluate(setup);
  await other.evaluate(setup);
  const handle = await page.evaluate(async () => {
    const { Vault, profile } = window as unknown as Fixture;
    const { vault, identity } = await Vault.open(profile);
    Object.assign(window, { current: vault });
    return { id: vault.device.id, root: identity.root,
      extractable: vault.device.seal.extractable || vault.device.signer.extractable };
  });
  expect(handle.extractable).toBe(false);
  const restore = async (id: string) => {
    const { Vault, profile } = window as unknown as Fixture;
    try {
      const { vault, identity } = await Vault.open(profile, id);
      vault.close();
      return identity.root;
    } catch (e) {
      return (e as Error).message;
    }
  };
  expect(await other.evaluate(restore, handle.id)).toBe("Busy");
  await page.reload();
  expect(await other.evaluate(restore, handle.id)).toBe(handle.root);
  expect(await other.evaluate(restore, "00".repeat(32))).toBe("SignerConflict");
});

test("two tabs that loaded different profiles cannot strand the first device", async ({ page, context }) => {
  const second = await context.newPage();
  for (const tab of [page, second]) {
    await tab.goto("/signer/tests/browser.html");
    await tab.evaluate(setup);
  }
  const load = async (origin: string) => {
    const { Vault, profile } = window as unknown as Fixture;
    const selected = { ...profile, origin };
    Object.assign(window, { profile: selected });
    return Vault.profileId(selected);
  };
  const create = async () => {
    const { Vault, profile } = window as unknown as Fixture;
    try {
      const { vault } = await Vault.open(profile);
      vault.close();
      return vault.device.id;
    } catch (error) { return (error as Error).message; }
  };
  expect(await page.evaluate(load, "https://first.invalid")).toBeNull();
  expect(await second.evaluate(load, "https://second.invalid")).toBeNull();
  const id = await page.evaluate(create);
  expect(id).toMatch(/^[0-9a-f]{64}$/);
  expect(await second.evaluate(create)).toBe("SignerConflict");
  await page.reload();
  await page.evaluate(setup);
  expect(await page.evaluate(load, "https://first.invalid")).toBe(id);
  await page.evaluate(async id => {
    const { Vault, profile } = window as unknown as Fixture;
    const { vault } = await Vault.open(profile, id);
    vault.close();
  }, id);
});

test("creating a profile returns its restore ID without another fallible read after commit", async ({ page }) => {
  await page.goto("/signer/tests/browser.html");
  await page.evaluate(setup);
  const result = await page.evaluate(async () => {
    const { profile } = window as unknown as Fixture;
    const path = "/src/hosted/";
    const { HostedSigner } = await import(path + "client.ts");
    const put = IDBObjectStore.prototype.put;
    const get = IDBObjectStore.prototype.get;
    let saved = false;
    IDBObjectStore.prototype.put = function (...args) {
      saved = true;
      return put.apply(this, args);
    };
    IDBObjectStore.prototype.get = function (...args) {
      if (saved) throw new Error("Postcommit read unavailable");
      return get.apply(this, args);
    };
    try {
      const signer = await HostedSigner.create(profile);
      const id = signer.approval.profile;
      await signer.close();
      return saved && /^[a-f0-9]{64}$/.test(id);
    } catch { return false; }
    finally {
      IDBObjectStore.prototype.put = put;
      IDBObjectStore.prototype.get = get;
    }
  });
  expect(result).toBe(true);
});

test("restore rejects a missing cursor or a substituted non-exportable device key", async ({ page }) => {
  await page.goto("/signer/tests/browser.html");
  await page.evaluate(setup);
  const result = await page.evaluate(async () => {
    const { profile } = window as unknown as Fixture;
    const path = "/src/hosted/";
    const { HostedSigner } = await import(path + "client.ts");
    const signer = await HostedSigner.create(profile);
    const { context, profile: id } = signer.approval;
    await signer.close();
    const db = await new Promise<IDBDatabase>(resolve => {
      const req = indexedDB.open("fibernuts.hosted-signer");
      req.onsuccess = () => resolve(req.result);
    });
    const original = await new Promise<Record<string, unknown>>(resolve => {
      const req = db.transaction("profiles").objectStore("profiles").get(context);
      req.onsuccess = () => resolve(req.result);
    });
    const other = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
    const results = [];
    for (const field of ["head", "pending", "checkedAt", "signer", "original"]) {
      const record = structuredClone(original);
      if (field === "signer") (record.device as { signer: CryptoKey }).signer = other.privateKey;
      else if (field !== "original") delete record[field];
      await new Promise<void>(resolve => {
        const tx = db.transaction("profiles", "readwrite");
        tx.objectStore("profiles").put(record, context);
        tx.oncomplete = () => resolve();
      });
      try {
        const restored = await HostedSigner.restore(profile, id);
        await restored.close();
        results.push("restored");
      } catch (error) { results.push((error as Error).message); }
    }
    db.close();
    return results;
  });
  expect(result).toEqual([...Array(4).fill("SignerConflict"), "restored"]);
});

interface Fixture {
  Vault: typeof import("../../src/hosted/vault").Vault;
  profile: import("../../src/hosted/profile").HostedProfile;
}
