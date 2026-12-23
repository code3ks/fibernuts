import { test, expect } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Wallet, getBytes } from "ethers";
import { initialize, selfService } from "../../../deploy/lsp/self-service.mjs";
import { simulatedJoyId } from "./joyid.mjs";
import { simulatedExtension } from "./native-wallet.mjs";
import { layouts, mint } from "./setup.mjs";

const origin = "https://lsp.fibernuts.xyz";
const button = (page, name) => page.getByRole("button", { name, exact: true });

async function evmAccount() {
  const wallet = Wallet.createRandom();
  const account = { name: "MetaMask", signIns: 0 };
  account.install = async page => {
    await page.exposeFunction("signTestMessage", async hex => {
      account.signIns++;
      await account.beforeSignIn?.();
      return wallet.signMessage(getBytes(hex));
    });
    await page.addInitScript(address => {
      const provider = {
        isMetaMask: true, on() {}, removeListener() {},
        async request({ method, params }) {
          if (["eth_accounts", "eth_requestAccounts"].includes(method)) return [address];
          if (method !== "personal_sign" || params[1] !== address) throw new Error("Unexpected EVM request");
          return window.signTestMessage(params[0]);
        },
      };
      window.ethereum = provider;
      window.addEventListener("eip6963:requestProvider", () => {
        window.dispatchEvent(new CustomEvent("eip6963:announceProvider", {
          detail: { info: { uuid: "test-provider", name: "MetaMask", icon: "/favicon.svg" }, provider },
        }));
      });
    }, wallet.address);
  };
  return account;
}

// Use the real registration verifier, device database and RC2 browser signer.
// Only the test accounts, upstream RPC and mint are synthetic.
async function exercise(browser, baseURL, run) {
  const dir = mkdtempSync(join(tmpdir(), "fiber-sign-in-"));
  initialize(dir);
  const devices = new Map();
  const evictions = [];
  const credentials = new Set();
  const contexts = [];
  let dispatches = 0;
  const rpc = async (method, params, token) => {
    if (method === "lsp_list_tenants") return { tenants: [...devices].map(([root_signer_pubkey, tenant_id], i) => ({
      tenant_id, root_signer_pubkey, channels: i === 1 ? ["active-channel"] : [], runtime_status: "active",
    })) };
    if (method === "lsp_evict_tenant") {
      evictions.push(params.tenant_id);
      return;
    }
    if (method === "lsp_register_tenant") {
      const tenant_id = devices.get(params.root_signer_pubkey);
      if (!tenant_id || token !== null) throw new Error("Unexpected tenant");
      const access_token = randomBytes(48).toString("base64url");
      credentials.add(access_token);
      dispatches++;
      return { tenant: { tenant_id, root_signer_pubkey: params.root_signer_pubkey,
        invoice_pubkey: "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5",
        created_at: "0x1", runtime_status: "cold", channels: [] },
        access_token, expires_at_ms: "0x" + (Date.now() + 3_600_000).toString(16) };
    }
    if (method !== "list_channels" || !credentials.has(token)) throw new Error("Unexpected operation");
    return { channels: [] };
  };
  let server = selfService({ dir, site: baseURL, rpc });
  const restart = () => {
    server.close();
    server = selfService({ dir, site: baseURL, rpc });
  };
  async function open(account, { loseReply = false, expired = false, others = [], offline = false, suffix = "" } = {}) {
    const context = await browser.newContext({ viewport: { width: 375, height: 850 } });
    contexts.push(context);
    const page = await context.newPage();
    await page.goto(baseURL + "/signer/tests/browser.html");
    await account.install(page);
    for (const other of others) await other.install(page);
    await mint(page, "mint.fibernuts.xyz", "rusd");
    if (offline) await page.route("https://mint.fibernuts.xyz/v1/info", route =>
      route.fulfill({ status: 503, json: {} }));
    await page.route("https://testnet.ckb.dev/**", route => route.abort());
    let failures = 0;
    await page.route(origin + "/**", async route => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      const headers = { "Access-Control-Allow-Origin": baseURL };
      if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
      try {
        if (path === "/v1/challenge") {
          const json = server.challenge(req.postDataJSON(), Date.now() - (expired ? 181_000 : 0));
          expired = false;
          return route.fulfill({ json, headers });
        }
        if (path === "/v1/sign-in") {
          const request = req.postDataJSON();
          for (const invalid of [
            { ...request, deviceSignature: "00".repeat(64) },
            { ...request, proof: { ...request.proof, signature: "00".repeat(64) } },
            { ...request, account: { ...request.account, signature: "00".repeat(65) } },
            { ...request, approval: { ...request.approval, profile: "00".repeat(32) } },
          ]) expect(() => server.signIn(invalid)).toThrow("Request rejected");
          const result = server.signIn(request);
          devices.set(request.approval.root, request.approval.tenant);
          // A replay cannot silently replace a registered device or its cursor.
          expect(() => server.signIn(request)).toThrow("Request rejected");
          if (loseReply) { loseReply = false; return route.abort(); }
          return route.fulfill({ json: result, headers });
        }
        if (path !== "/v1/tenant") throw new Error("Unexpected path");
        const result = await server.handle(req.postData(), req.headers().authorization?.slice(7) ?? null);
        return route.fulfill({ json: result, headers });
      } catch (error) {
        failures++;
        return route.fulfill({ status: error.status ?? 503, json: {}, headers });
      }
    });
    await page.goto(baseURL + "/hosted.html" + suffix);
    const choose = async (selected = account, action = "Connect wallet") => {
      const name = selected.name ?? "JoyID";
      await button(page, action).click();
      const dialog = page.getByRole("dialog", { name: "Connect wallet" });
      const choice = name === "JoyID" ? "JoyID Passkey" : selected.id === "utxoGlobal" ? "UTXO Global Wallet" : name;
      const connect = dialog.getByRole("button", { name: new RegExp(choice) });
      await expect(connect).toHaveCount(1);
      if (choice === "MetaMask") await expect(dialog.getByRole("link", { name: choice })).toBeHidden();
      await connect.click();
    };
    await choose();
    return { page, choose, failures: () => failures };
  }
  try { await run({ open, restart, devices, dispatches: () => dispatches, idle: now => server.idle(now), evictions }); }
  finally {
    await Promise.all(contexts.map(c => c.close()));
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("cancelling the keyboard picker preserves the connected channel and its draft", async ({ browser, baseURL }) => {
  await exercise(browser, baseURL, async ({ open, devices }) => {
    const account = await simulatedExtension("rei");
    const { page } = await open(account, { suffix: "?source=test#account" });
    const input = page.getByLabel("Channel amount");
    await input.fill("2.25");
    const toggle = button(page, "Switch wallet");
    await toggle.press("Enter");
    const picker = page.getByRole("dialog", { name: "Connect wallet" });
    const close = picker.getByRole("button", { name: "Close wallet picker" });
    await expect(close).toBeVisible();
    await expect(picker.getByRole("link", { name: "MetaMask" })).toBeVisible();
    await page.keyboard.press("Shift+Tab");
    await expect(close).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(picker.getByRole("button", { name: /JoyID Passkey/ })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(picker).toHaveCount(0);
    await expect(toggle).toBeFocused();
    await expect(input).toHaveValue("2.25");
    expect(devices.size).toBe(1);
    expect(account.signIns).toBe(1);
  });
});

test("an offline mint can reconnect on the sign-in screen without a pending transfer", async ({ browser, baseURL }) => {
  await exercise(browser, baseURL, async ({ open }) => {
    const account = await simulatedExtension("rei");
    const { page } = await open(account, { offline: true });
    await expect(button(page, "Retry mint connection")).toBeVisible();
    await expect(page.getByText(/Approve the sign-in message/)).toHaveCount(0);
    expect(account.signIns ?? 0).toBe(0);
    await page.unroute("https://mint.fibernuts.xyz/v1/info");
    await button(page, "Retry mint connection").click();
    await expect(page.getByLabel("Channel amount")).toBeEditable();
    expect(account.signIns).toBe(1);
  });
});

test("switching wallets in one browser restores each account without another sign-in", async ({ browser, baseURL }) => {
  await exercise(browser, baseURL, async ({ open, devices, dispatches }) => {
    const first = await simulatedJoyId(), second = await simulatedExtension("rei"), third = await evmAccount();
    const { page, choose, failures } = await open(first, { others: [second, third] });
    const amount = page.getByLabel("Channel amount");
    const terms = page.getByRole("region", { name: "Channel terms" });
    const saved = () => page.evaluate(async () => (await import("/src/hosted/vault.ts")).Vault.savedWallets());
    const expectAccount = async account => {
      await expect(amount).toBeEditable();
      await expect(terms.getByText(account.address, { exact: true })).toHaveCount(1);
      await expect(page.getByText("Check your wallet", { exact: true })).toHaveCount(0);
    };
    await expectAccount(first);
    const original = await saved();
    await amount.fill("1.25");
    await choose(second, "Switch wallet");
    await expectAccount(second);
    await expect(amount).toHaveValue("");
    await expect(terms.getByText(first.address)).toHaveCount(0);
    await button(page, "Home").click();
    await choose(third, "Switch wallet");
    await expect(amount).toBeEditable();
    await expect(terms.getByText("MetaMask account")).toBeVisible();
    expect(devices.size).toBe(3);
    const records = await saved();
    expect(records).toHaveLength(3);
    expect(records).toEqual(expect.arrayContaining(original));
    await page.reload();
    await button(page, /Fiber channel setup/).click();
    const accounts = page.getByRole("region", { name: "Saved accounts" });
    await expect(accounts.getByRole("button")).toHaveCount(3);
    await layouts(page, "saved wallets");
    await accounts.getByRole("button", { name: new RegExp(second.address.slice(-12)) }).press("Enter");
    await expect(page.getByText(new RegExp(second.address.slice(-12)))).toBeVisible();
    await choose(first);
    await expectAccount(first);
    await button(page, "Disconnect JoyID").click();
    await choose(second);
    await expectAccount(second);
    expect(await saved()).toEqual(records);
    expect([first.signIns, second.signIns, third.signIns]).toEqual([1, 1, 1]);
    expect([first.prompts, second.prompts]).toEqual([0, 0]);
    expect(dispatches()).toBe(3);
    expect(failures()).toBe(0);
  });
});

test("two JoyID addresses in the same picker use different signers", async ({ browser, baseURL }) => {
  await exercise(browser, baseURL, async ({ open, devices, dispatches }) => {
    const first = await simulatedJoyId(), second = await simulatedJoyId();
    const { page, choose } = await open(first);
    const terms = page.getByRole("region", { name: "Channel terms" });
    await expect(terms.getByText(first.address)).toHaveCount(1);
    for (const wallet of [second, first]) {
      await wallet.install(page);
      await choose(wallet, "Switch wallet");
      await expect(terms.getByText(wallet.address)).toHaveCount(1);
      await expect(page.getByLabel("Channel amount")).toBeEditable();
    }
    expect(devices.size).toBe(2);
    expect(dispatches()).toBe(2);
    expect([first.signIns, second.signIns]).toEqual([1, 1]);
  });
});

test("Rei and UTXO Global reuse one signer for the same funding address", async ({ browser, baseURL }) => {
  await exercise(browser, baseURL, async ({ open, devices, dispatches }) => {
    const rei = await simulatedExtension("rei");
    const same = { id: "utxoGlobal", name: "UTXO Global", install: page => page.addInitScript(() => {
      window.utxoGlobal = { ckbSigner: {
        on() {}, removeListener() {}, connect: async () => {}, isConnected: async () => true,
        getNetwork: async () => "nervos_testnet", getAccount: async () => [await window.readSyntheticAccount()],
        signMessage: message => window.signSyntheticLogin(message),
      } };
    }) };
    const { page, choose } = await open(rei, { others: [same] });
    await expect(page.getByLabel("Channel amount")).toBeEditable();
    await choose(same, "Switch wallet");
    await expect(button(page, "Disconnect UTXO Global")).toBeEnabled();
    await expect(page.getByLabel("Channel amount")).toBeEditable();
    expect(rei.signIns).toBe(1);
    expect(devices.size).toBe(1);
    expect(dispatches()).toBe(1);
  });
});

test("a stale wallet hint leaves unrelated, matching accounts available", async ({ browser, baseURL }) => {
  await exercise(browser, baseURL, async ({ open, devices }) => {
    const a = await simulatedJoyId(), b = await simulatedExtension("rei");
    const { page, choose } = await open(a, { others: [b] });
    await expect(page.getByLabel("Channel amount")).toBeEditable();
    await choose(b, "Switch wallet");
    // The picker can show the new address before its signer is registered.
    await expect(page.getByRole("region", { name: "Channel terms" }).getByText(b.address, { exact: true })).toHaveCount(1);
    await expect(page.getByLabel("Channel amount")).toBeEditable();
    expect(devices.size).toBe(2);
    await page.reload();
    const changed = await page.evaluate(async args => {
      let updated = false;
      const db = await new Promise(resolve => {
        const req = indexedDB.open("fibernuts.hosted-signer");
        req.onsuccess = () => resolve(req.result);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction("profiles", "readwrite");
        tx.onabort = reject;
        tx.oncomplete = resolve;
        const req = tx.objectStore("profiles").openCursor();
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) return;
          const entry = cursor.value;
          if (entry.device.wallet.args !== args) return cursor.continue();
          entry.device.wallet.args = "0x" + "ab".repeat(20);
          cursor.update(entry);
          updated = true;
        };
      });
      db.close();
      return updated;
    }, b.wallet.lock.args);
    expect(changed).toBe(true);
    await button(page, /Fiber channel setup/).click();
    await expect(page.getByText(/device or channel records disagree/)).toBeVisible();
    const saved = page.getByRole("region", { name: "Saved accounts" });
    await expect(saved.getByRole("button")).toHaveCount(1);
    await saved.getByRole("button", { name: new RegExp(a.address.slice(-12)) }).click();
    await expect(page.getByText(new RegExp("Channel account.*" + a.address.slice(-12)))).toBeVisible();
    expect(devices.size).toBe(2);
  });
});

test("a busy saved account leaves the other account available in a second tab", async ({ browser, baseURL }) => {
  await exercise(browser, baseURL, async ({ open }) => {
    const a = await simulatedJoyId(), b = await simulatedExtension("rei");
    const { page, choose } = await open(a, { others: [b] });
    await expect(page.getByLabel("Channel amount")).toBeEditable();
    await choose(b, "Switch wallet");
    await expect(page.getByRole("region", { name: "Channel terms" }).getByText(b.address, { exact: true })).toHaveCount(1);
    await expect(page.getByLabel("Channel amount")).toBeEditable();
    const tab = await page.context().newPage();
    await mint(tab, "mint.fibernuts.xyz", "rusd");
    await tab.route(origin + "/**", route => route.abort());
    await tab.goto(baseURL + "/hosted.html");
    await button(tab, /Fiber channel setup/).click();
    await button(tab, new RegExp(b.address.slice(-12))).click();
    await expect(tab.getByText(/open in another tab/)).toBeVisible();
    await button(tab, "Saved accounts").click();
    await button(tab, new RegExp(a.address.slice(-12))).click();
    await expect(tab.getByText(new RegExp("Channel account.*" + a.address.slice(-12)))).toBeVisible();
    await expect(page.getByLabel("Channel amount")).toBeEditable();
  });
});

test("a cancelled wallet switch keeps the original signer and creates no new account", async ({ browser, baseURL }) => {
  await exercise(browser, baseURL, async ({ open, devices, dispatches }) => {
    const first = await simulatedExtension("rei"), second = await simulatedJoyId();
    second.mode = "reject";
    const { page, choose } = await open(first, { others: [second] });
    await expect(page.getByLabel("Channel amount")).toBeEditable();
    await choose(second, "Switch wallet");
    await expect(page.getByText(/Sign-in cancelled/)).toBeVisible();
    await choose(first, "Switch wallet");
    await expect(page.getByLabel("Channel amount")).toBeEditable();
    expect(devices.size).toBe(1);
    expect(dispatches()).toBe(1);
    expect(first.signIns).toBe(1);
    expect(second.signIns).toBe(1);
  });
});

test("different CCC wallets sign into independent accounts without an operator", async ({ browser, baseURL }) => {
  test.setTimeout(60_000);
  await exercise(browser, baseURL, async ({ open, devices, dispatches, idle, evictions }) => {
    const providers = await Promise.all([simulatedJoyId(), evmAccount(), simulatedExtension("rei"), simulatedExtension("utxoGlobal")]);
    const clients = await Promise.all(providers.map(p => open(p)));
    await Promise.all(clients.map(async client => {
      await expect(client.page.getByRole("heading", { name: "Choose channel funds" })).toBeVisible({ timeout: 10_000 });
      await expect(client.page.getByLabel("Channel amount")).toHaveValue("");
      expect(client.failures()).toBe(0);
    }));
    expect(providers.map(p => p.signIns)).toEqual([1, 1, 1, 1]);
    expect(devices.size).toBe(4);
    expect(new Set(devices.values()).size).toBe(4);
    expect(dispatches()).toBe(4);
    await button(clients[0].page, "Home").click();
    await button(clients[0].page, /Fiber channel setup/).click();
    await expect(clients[0].page.getByLabel("Channel amount")).toBeVisible();
    await clients[0].page.reload();
    await clients[0].choose();
    await expect(clients[0].page.getByLabel("Channel amount")).toBeVisible();
    expect(providers[0].signIns).toBe(1);
    expect(providers[0].prompts).toBe(0);
    await idle(Date.now());
    expect(evictions).toEqual([]);
    await idle(Date.now() + 901_000);
    expect(evictions).toEqual([...devices.values()].filter((_, i) => i !== 1));
    await layouts(clients[1].page, "funding");
  });
});

test("a CCC discovery refresh keeps the selected wallet's pending sign-in", async ({ browser, baseURL }) => {
  await exercise(browser, baseURL, async ({ open, dispatches }) => {
    const account = await evmAccount();
    const pending = Promise.withResolvers();
    account.beforeSignIn = () => pending.promise;
    const { page } = await open(account);
    try {
      await expect.poll(() => account.signIns).toBe(1);
      // Changing the connector icon triggers the same discovery pass as its startup timer.
      await page.evaluate(async () => {
        const connector = document.querySelector("ccc-connector");
        connector.icon = location.origin + "/favicon.svg";
        await connector.updateComplete;
      });
      await layouts(page, "pending MetaMask sign-in");
    } finally { pending.resolve(); }
    await expect(page.getByLabel("Channel amount")).toBeVisible();
    expect(account.signIns).toBe(1);
    expect(dispatches()).toBe(1);
  });
});

test("one sign-in request per selection discards a reply after the account changes", async ({ browser, baseURL }) => {
  await exercise(browser, baseURL, async ({ open, devices, dispatches }) => {
    const account = await simulatedExtension("rei");
    const pending = Promise.withResolvers();
    account.beforeSignIn = () => pending.promise;
    const { page } = await open(account);
    try {
      await expect.poll(() => account.signIns).toBe(1);
      await expect(page.getByRole("heading", { name: "Check Rei Wallet" })).toBeVisible();
      await expect(page.getByRole("region", { name: "CKB testnet wallet" }).locator("code")).toHaveText(account.address);
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await layouts(page, "sign in");
      await expect(page.getByRole("button", { name: /sign.in|sign in|sign message/i })).toHaveCount(0);
      await page.evaluate(() => window.replaceWallet("accountsChanged"));
    } finally { pending.resolve(); }
    await expect(button(page, "Connect wallet")).toBeEnabled();
    expect(account.signIns).toBe(1);
    expect(account.prompts).toBe(0);
    expect(devices.size).toBe(0);
    expect(dispatches()).toBe(0);
  });
});

test("an expired message waits for a refresh and only requests the fresh signature", async ({ browser, baseURL }) => {
  await exercise(browser, baseURL, async ({ open, dispatches }) => {
    const account = await simulatedExtension("utxoGlobal");
    const { page } = await open(account, { expired: true });
    const refresh = button(page, "Refresh sign-in");
    await expect(refresh).toBeEnabled();
    expect(account.signIns ?? 0).toBe(0);
    await refresh.click();
    await expect(page.getByLabel("Channel amount")).toBeVisible();
    expect(account.signIns).toBe(1);
    expect(dispatches()).toBe(1);
  });
});

test("a blocked JoyID popup can be retried from the keyboard without reconnecting", async ({ browser, baseURL }) => {
  await exercise(browser, baseURL, async ({ open, dispatches }) => {
    const account = await simulatedJoyId();
    const install = account.install;
    account.install = async page => {
      await install(page);
      await page.addInitScript(() => {
        const open = window.open.bind(window);
        let calls = 0;
        window.open = (...args) => ++calls === 2 ? null : open(...args);
      });
    };
    const { page } = await open(account);
    await expect(page.getByText(/browser blocked JoyID/)).toBeVisible();
    expect(account.signIns ?? 0).toBe(0);
    expect(dispatches()).toBe(0);
    const retry = button(page, "Retry sign-in with JoyID");
    await retry.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByLabel("Channel amount")).toBeVisible();
    expect(account.requests).toBe(1);
    expect(account.signIns).toBe(1);
    expect(account.prompts).toBe(0);
    expect(dispatches()).toBe(1);
  });
});

test("cancelled sign-in leaves no durable account, a lost reply survives reload", async ({ browser, baseURL }) => {
  await exercise(browser, baseURL, async ({ open, restart, devices, dispatches }) => {
    const account = await simulatedJoyId();
    account.mode = "reject";
    const { page, choose, failures } = await open(account, { loseReply: true });
    await expect(page.getByText(/Sign-in cancelled/)).toBeVisible();
    await button(page, "Home").click();
    await button(page, /Fiber channel setup/).click();
    await expect(button(page, "Retry sign-in with JoyID")).toBeEnabled();
    expect(account.signIns).toBe(1);
    await button(page, "Disconnect").click();
    account.mode = "wrongChallenge";
    await choose();
    await expect(page.getByText(/wallet reply could not be verified/)).toBeVisible();
    expect(devices.size).toBe(0);
    expect(await page.evaluate(async () => (await import("/src/hosted/vault.ts")).Vault.savedWallets())).toEqual([]);
    account.mode = "approve";
    await button(page, "Retry sign-in with JoyID").click();
    await expect(page.getByText(/LSP or chain service is unreachable/)).toBeVisible();
    expect(devices.size).toBe(1);
    expect(dispatches()).toBe(0);
    restart();
    await page.reload();
    await button(page, /Fiber channel setup/).click();
    await button(page, "Reconnect channel").click();
    await expect(page.getByRole("heading", { name: "Connect your wallet" })).toBeVisible();
    expect(dispatches()).toBe(1);
    expect(account.signIns).toBe(3);
    expect(failures()).toBe(0);
  });
});
