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
    const add = IDBObjectStore.prototype.add;
    const get = IDBObjectStore.prototype.get;
    let saved = false;
    IDBObjectStore.prototype.add = function (...args) {
      saved = true;
      return add.apply(this, args);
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
      IDBObjectStore.prototype.add = add;
      IDBObjectStore.prototype.get = get;
    }
  });
  expect(result).toBe(true);
});

test("restore rejects a missing cursor, replaced key or changed funding address", async ({ page }) => {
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
    for (const field of ["head", "pending", "checkedAt", "signer", "wallet", "original"]) {
      const record = structuredClone(original);
      if (field === "signer") (record.device as { signer: CryptoKey }).signer = other.privateKey;
      else if (field === "wallet") (record.device as { wallet: { args: string } }).wallet.args = "0x9876";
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
  expect(result).toEqual([...Array(5).fill("SignerConflict"), "restored"]);
});

test("distinct wallets enroll concurrently, while a changed policy cannot duplicate one lock", async ({ page, context }) => {
  const other = await context.newPage();
  for (const tab of [page, other]) {
    await tab.goto("/signer/tests/browser.html");
    await tab.evaluate(setup);
  }
  const stage = async ({ args, origin }: { args: string; origin: string }) => {
    const { Vault, profile } = window as unknown as Fixture;
    const wallet = { ...profile.wallet, args };
    const selected = { ...profile, origin, wallet, shutdown: wallet };
    const { vault, identity } = await Vault.open(selected, undefined, true);
    Object.assign(window, { selected, vault });
    return { id: vault.device.id, root: identity.root };
  };
  const save = async () => {
    const { vault } = window as unknown as { vault: import("../../src/hosted/vault").Vault };
    try { await vault.persist(); return "stored"; }
    catch (error) { return (error as Error).message; }
    finally { vault.close(); }
  };
  const load = async () => {
    const { Vault, selected } = window as unknown as Fixture & { selected: Fixture["profile"] };
    try {
      const id = await Vault.profileId(selected);
      if (!id) return null;
      const { vault, identity } = await Vault.open(selected, id);
      vault.close();
      return { id, root: identity.root };
    } catch (error) { return (error as Error).message; }
  };
  const origin = "https://private.example";
  const a = await page.evaluate(stage, { args: "0xaa", origin });
  const b = await other.evaluate(stage, { args: "0xbb", origin });
  expect(a.id).not.toBe(b.id);
  expect(a.root).not.toBe(b.root);
  expect(await Promise.all([page.evaluate(save), other.evaluate(save)])).toEqual(["stored", "stored"]);
  expect(await page.evaluate(load)).toEqual(a);
  expect(await other.evaluate(load)).toEqual(b);
  await page.evaluate(stage, { args: "0xcc", origin });
  await other.evaluate(stage, { args: "0xcc", origin: "https://changed.example" });
  const result = await Promise.all([page.evaluate(save), other.evaluate(save)]);
  expect(result.sort()).toEqual(["SignerConflict", "stored"]);
  const recovered = await Promise.all([page.evaluate(load), other.evaluate(load)]);
  expect(recovered.filter(record => record === "SignerConflict")).toHaveLength(1);
  expect(recovered.filter(record => record && typeof record === "object")).toHaveLength(1);
});

test("an interrupted second enrollment keeps the first wallet recoverable", async ({ page }) => {
  await page.goto("/signer/tests/browser.html");
  await page.evaluate(setup);
  const result = await page.evaluate(async () => {
    const { Vault, profile } = window as unknown as Fixture;
    const first = await Vault.open(profile);
    const original = first.identity.root;
    first.vault.close();
    const lock = { ...profile.wallet, args: "0x4321" };
    const second = { ...profile, wallet: lock, shutdown: lock };
    const draft = await Vault.open(second, undefined, true);
    const add = IDBObjectStore.prototype.add;
    let error;
    IDBObjectStore.prototype.add = function (...args) {
      const result = add.apply(this, args);
      this.transaction.abort();
      return result;
    };
    try { await draft.vault.persist(); }
    catch (e) { error = (e as Error).message; }
    finally { IDBObjectStore.prototype.add = add; draft.vault.close(); }
    const id = await Vault.profileId(profile);
    const restored = await Vault.open(profile, id!);
    const unchanged = restored.identity.root === original;
    restored.vault.close();
    return { error, unchanged, second: await Vault.profileId(second) };
  });
  expect(result).toEqual({ error: "StorageFailure", unchanged: true, second: null });
});

interface Fixture {
  Vault: typeof import("../../src/hosted/vault").Vault;
  profile: import("../../src/hosted/profile").HostedProfile;
}
