import { readFileSync } from "node:fs";
import { deriveKeysetId, getPubKeyFromPrivKey } from "@cashu/cashu-ts";
import { expect } from "@playwright/test";
import { simulatedPayments } from "./payments.mjs";

// Public mint identities only. No Cashu operation should be attempted during setup.
async function mint(page, host, unit) {
  const keys = Object.fromEntries(Array.from({ length: 10 }, (_, i) => {
    const key = new Uint8Array(32);
    key[31] = i + 1;
    return [String(2 ** i), Buffer.from(getPubKeyFromPrivKey(key)).toString("hex")];
  }));
  const id = deriveKeysetId(keys, { unit, input_fee_ppk: 0 });
  const methods = [{ method: "fiber", unit, min_amount: 1, max_amount: 10000 }];
  await page.route("https://" + host + "/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/v1/info") return route.fulfill({ json: { name: "Synthetic " + unit, version: "test/1",
      pubkey: keys["1"], nuts: { 4: { methods }, 5: { methods }, 7: { supported: true }, 9: { supported: true },
        19: { ttl: 60, cached_endpoints: ["/v1/mint/fiber", "/v1/melt/fiber"].map(path => ({ method: "POST", path })) },
      } } });
    if (path === "/v1/keysets") return route.fulfill({ json: { keysets: [{ id, unit, active: true, input_fee_ppk: 0 }] } });
    if (path.startsWith("/v1/keys")) return route.fulfill({ json: { keysets: [{ id, unit, keys }] } });
    return route.abort();
  });
}

const btn = (page, name) => page.getByRole("button", { name, exact: typeof name === "string" });
const press = async (page, name) => {
  const target = btn(page, name);
  await expect(target).toBeEnabled({ timeout: 15_000 });
  await target.focus();
  await page.keyboard.press("Enter");
};
const title = (page, name) => expect(page.getByRole("heading", { name, exact: true })).toBeVisible({ timeout: 15_000 });

async function layouts(page, stage) {
  for (const width of [375, 768, 1280]) {
    await page.setViewportSize({ width, height: 860 });
    await page.evaluate(() => document.fonts.ready);
    const issues = await page.evaluate(() => {
      const blocked = [...document.querySelectorAll("main :is(button, input, summary)")].flatMap(item => {
        if (!item.checkVisibility()) return [];
        item.scrollIntoView({ block: "center" });
        const rect = item.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return rect.width < 40 || rect.height < 40 || rect.right > innerWidth + 1 || rect.left < -1 || !item.contains(hit)
          ? [{ control: item.tagName, height: rect.height, top: rect.top, hit: hit?.tagName }] : [];
      });
      window.scrollTo(0, 0);
      return { overflow: document.documentElement.scrollWidth > innerWidth, blocked };
    });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    expect(issues, stage + " at " + width).toEqual({ overflow: false, blocked: [] });
    await expect(btn(page, "Home")).toBeInViewport();
    if (stage === "home") await expect(btn(page, /Fiber channel setup/)).toBeInViewport({ ratio: 1 });
    if (stage === "wallet" && await page.getByRole("radio").count()) {
      await expect(btn(page, /^Connect /)).toBeInViewport({ ratio: 1 });
    }
  }
}

export async function exerciseSetup(baseURL, provider, withChannel, method, closeWhileRecovering = false) {
  const name = provider.name ?? "JoyID";
  const connect = "Connect " + name;
  const sign = "Sign with " + name;
  const payments = method === "popup" ? simulatedPayments(provider.wallet) : undefined;
  let covered = false, changedMonitor = false, invalidProfile = "asset";
  const enroll = async (page, settings, install) => {
    await mint(page, "mint.fibernuts.xyz", "rusd");
    await mint(page, "susd.fibernuts.xyz", "susd");
    await provider.install(page);
    const profile = await page.evaluate(async ({ origin, node, policy, lock }) => {
      const { PUDGE, RUSD } = await import("/src/hosted/profile.ts");
      return { chain: PUDGE, mint: "https://mint.fibernuts.xyz", unit: "rusd", node, origin,
        wallet: lock, shutdown: lock, asset: RUSD, funding: { rpc: "https://chain.invalid", policy, monitor: "https://protection.invalid" } };
    }, settings);
    await page.context().route("**/channel-profile.json", route => {
      const selected = structuredClone(profile);
      const account = provider.profiles ? { wallets: provider.profiles(selected) } : { profile: selected };
      if (invalidProfile === "asset") selected.asset.args = "0x00";
      if (invalidProfile === "funding") selected.funding = null;
      if (invalidProfile === "monitor") selected.funding.monitor = selected.origin;
      if (changedMonitor) selected.funding.monitor = "https://wrong.invalid";
      if (changedMonitor && account.wallets) {
        for (const option of Object.values(account.wallets)) option.funding.monitor = selected.funding.monitor;
      }
      return route.fulfill({ json: { ...account, preview: true, mintNode: payments?.mintNode } });
    });
    await page.route(profile.funding.monitor + "/v1/protection", route => covered
      ? route.fulfill({ json: { ...route.request().postDataJSON(), protected_until: Date.now() + 60_000 } })
      : route.fulfill({ status: 503 }));
    await page.route("https://chain.invalid/**", route => route.abort());
    await page.goto(baseURL + "/hosted.html");
    await install(page, "submit_signed_funding_tx");
    await expect(page.getByText("RUSD ecash - stored in this browser")).toBeVisible();
    await layouts(page, "home");
    await press(page, /Fiber channel setup/);
    for (const next of ["funding", "monitor", null]) {
      await expect(page.getByText(/Check the approved Pudge network/)).toBeVisible();
      await expect(btn(page, "Connect JoyID")).toHaveCount(0);
      invalidProfile = next;
      await press(page, "Retry setup");
    }
    await title(page, "Connect your wallet");
    await page.keyboard.press("Tab");
    if (provider.id) {
      const radio = label => page.getByRole("radio", { name: new RegExp("^" + label) });
      const address = page.getByText("Funding and return address", { exact: true }).locator("+ dd");
      await expect(radio("JoyID")).toBeFocused();
      const initial = await address.textContent();
      const absent = provider.id === "rei" ? "UTXO Global" : "Rei Wallet";
      await radio(absent).check();
      await press(page, "Connect " + absent);
      await expect(page.getByText(/Enable the selected CKB wallet/)).toBeVisible();
      await radio("JoyID").check();
      await page.keyboard.press("ArrowDown");
      if (provider.id === "utxoGlobal") await page.keyboard.press("ArrowDown");
      await expect(radio(name)).toBeChecked();
      await expect(radio(name)).toBeFocused();
      expect(await address.textContent()).not.toBe(initial);
      await expect(address).toHaveText(provider.address);
      await expect(btn(page, connect)).toBeEnabled();
      await expect(btn(page, "Connect JoyID")).toHaveCount(0);
      await page.keyboard.press("Tab");
      await expect(btn(page, connect)).toBeFocused();
      provider.mode = "wrongAccount";
      await press(page, connect);
      await expect(page.getByText(/does not match the funding address/)).toBeVisible();
    } else await expect(page.locator("summary").first()).toBeFocused();
    await layouts(page, "wallet");
    provider.mode = "unavailable";
    await press(page, connect);
    await expect(page.getByText(provider.id ? /Reconnect the approved account/ : /JoyID did not connect/)).toBeVisible();
    provider.mode = "wrongNetwork";
    await press(page, connect);
    await expect(page.getByRole("alert")).toBeVisible();
    provider.mode = "approve";
    await press(page, connect);
    await page.evaluate(() => { window.stale = true; });
    await press(page, "Create device signer");
    await expect(page.getByText(/chain data has changed/)).toBeVisible();
    await expect(btn(page, "Download public enrollment")).toHaveCount(0);
    await page.evaluate(() => { window.stale = false; });
    await press(page, "Create device signer");
    const file = page.waitForEvent("download");
    await press(page, "Download public enrollment");
    const approval = JSON.parse(readFileSync(await (await file).path(), "utf8"));
    expect(Object.keys(approval).sort()).toEqual(["context", "device", "node", "origin", "profile", "root", "tenant"]);
    const other = await page.context().newPage();
    await mint(other, "mint.fibernuts.xyz", "rusd");
    await other.goto(baseURL + "/hosted.html");
    await press(other, /Fiber channel setup/);
    await expect(other.getByText(/Close the other tab/)).toBeVisible();
    await other.close();
    return approval;
  };

  await withChannel(baseURL, async ({ page, install, restart, counts, goOnline, submitted, observeClose }) => {
    await page.evaluate(() => { window.unreachable = true; });
    await press(page, "Register device");
    await expect(page.getByText(/LSP or chain service is unreachable/)).toBeVisible();
    await layouts(page, "unavailable");
    await page.evaluate(() => { window.unreachable = false; });
    await press(page, "Register device");
    await title(page, "Choose channel funds");
    const input = page.getByLabel("Channel amount");
    await input.fill("1");
    await press(page, "Check funds");
    await expect(page.getByText(/Insufficient on-chain RUSD/)).toBeVisible();
    await input.fill("0.01");
    await page.evaluate(() => { window.lowCapacity = true; });
    await press(page, "Check funds");
    await expect(page.getByText(/Insufficient CKB/)).toBeVisible();
    await page.evaluate(() => { window.lowCapacity = false; });
    if (provider.id) {
      await page.evaluate(() => { window.changeDuringEstimate = true; });
      await press(page, "Check funds");
      await expect(btn(page, connect)).toBeEnabled();
      await press(page, connect);
      await title(page, "Choose channel funds");
      await expect(btn(page, "Request proposal")).toHaveCount(0);
      expect(counts().opens).toBe(0);
    }
    await press(page, "Check funds");
    await title(page, "Review the estimate");
    await press(page, "Request proposal");
    await title(page, "Review channel funding");
    await expect(page.getByText("181.00004 CKB")).toBeVisible();
    await expect(page.getByText("0.00004 CKB")).toHaveCount(2);
    await page.locator("summary").first().click();
    await expect(page.getByText("RUSD code hash")).toBeVisible();
    await layouts(page, "terms");
    await page.locator("summary").first().click();
    await press(page, "Check proposal");
    await press(page, "Approve my commitment");
    await press(page, "Approve peer commitment");
    await title(page, "Approve in " + name);
    if (provider.id) {
      await expect(btn(page, "Sign in the same tab")).toHaveCount(0);
      await page.evaluate(() => window.replaceWallet("accountsChanged"));
      await expect(btn(page, sign)).toHaveCount(0);
      await expect(page.getByRole("radio")).toHaveCount(0);
      await press(page, connect);
      await press(page, "Check proposal");
    }
    expect(provider.prompts).toBe(0);
    provider.mode = "reject";
    await press(page, sign);
    await expect(page.getByText(new RegExp(name + " declined"))).toBeVisible();
    expect(counts()).toMatchObject({ opens: 1, signatures: 2, submissions: 0 });
    provider.mode = "approve";
    await press(page, "Check proposal");
    if (provider.id) {
      await page.evaluate(() => { window.changeDuringApproval = true; });
      await press(page, sign);
      await expect(btn(page, connect)).toBeEnabled();
      await expect(btn(page, "Submit saved funding to Fiber")).toHaveCount(0);
      expect(counts().submissions).toBe(0);
      await press(page, connect);
      await press(page, "Check proposal");
    }
    if (method === "redirect") {
      await press(page, "Sign in the same tab");
      await title(page, "Check the wallet reply");
      expect(page.url()).toBe(baseURL + "/hosted.html");
      await install("submit_signed_funding_tx");
      await press(page, "Check JoyID return again");
    } else {
      await press(page, sign);
    }
    await title(page, "Funding signed");
    await press(page, "Submit saved funding to Fiber");
    await expect(page.getByText(/Independent protection is unavailable/)).toBeVisible();
    expect(counts().submissions).toBe(0);
    covered = true;
    await press(page, "Check status");
    await press(page, "Submit saved funding to Fiber");
    await expect(page.getByText(/LSP or chain service is unreachable/)).toBeVisible();
    expect(counts().submissions).toBe(1);
    await restart();
    if (provider.id) provider.mode = "unavailable";
    await press(page, "Home");
    await press(page, /^SUSD/);
    await expect(btn(page, /Fiber channel/)).toHaveCount(0);
    await expect(page.getByText("SUSD ecash - stored in this browser")).toBeVisible();
    await page.reload();
    await press(page, /^RUSD/);
    await press(page, /Fiber channel setup/);
    await title(page, "Signed funding saved");
    await install();
    await press(page, "Check status");
    await expect(btn(page, "Check status")).toBeEnabled();
    await expect(btn(page, "Submit saved funding to Fiber")).toHaveCount(0);
    await page.evaluate(tx => {
      window.signed = tx;
      window.signed.witnesses[2] = "0x4455";
      window.inPool = true;
    }, submitted());
    await press(page, "Check status");
    await title(page, "Waiting for confirmations");
    await page.evaluate(() => { window.mined = true; });
    await press(page, "Check status");
    await title(page, "Waiting for the peer");
    await layouts(page, "waiting");
    goOnline();
    covered = false;
    await press(page, "Check status");
    await expect(page.getByText(/Independent protection is unavailable/)).toBeVisible();
    covered = true;
    await press(page, "Check status");
    await title(page, "Channel ready");
    await layouts(page, "ready");
    if (payments) await payments.run({ page, press, layouts, install, submitted, restart,
      close: closeWhileRecovering ? observeClose : undefined,
      coverage: value => { covered = value; } });
    await page.context().setOffline(true);
    await expect(page.getByText("You’re offline")).toBeVisible();
    await title(page, closeWhileRecovering ? "Channel closed" : "Check channel readiness");
    await expect(btn(page, closeWhileRecovering ? "Start another setup" : "Check status")).toBeDisabled();
    await layouts(page, "offline");
    await page.context().setOffline(false);
    await page.reload();
    await press(page, /Fiber channel setup/);
    await title(page, closeWhileRecovering ? "Channel closed" : "Check channel readiness");
    changedMonitor = true;
    await page.reload();
    await press(page, /Fiber channel setup/);
    await expect(page.getByText(/device or channel records disagree/)).toBeVisible();
    await expect(btn(page, "Create device signer")).toHaveCount(0);
    expect(counts()).toEqual({ opens: 1, signatures: 2, submissions: 1, closes: 0, closingPolls: 0 });
    expect(provider.prompts).toBe(provider.id ? 3 : 2);
  }, provider.wallet, enroll, payments);
}
