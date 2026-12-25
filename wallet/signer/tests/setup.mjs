import { randomBytes } from "node:crypto";
import { deriveKeysetId, getPubKeyFromPrivKey } from "@cashu/cashu-ts";
import { expect } from "@playwright/test";
import { simulatedJoyId } from "./joyid.mjs";
import { simulatedPayments } from "./payments.mjs";
import { watchAction } from "./action.mjs";

// Public mint identities only. No Cashu operation should be attempted during setup.
export async function mint(page, host, unit) {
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

export async function layouts(page, stage) {
  const primary = {
    "home": "Add cash", "closed terms": "Continue to wallet", "hosted add budget": "Review transfer",
    "hosted add review": "Confirm add cash", "hosted cash out review": "Confirm cash out",
    "hosted add interrupted": "Check transfer",
  }[stage];
  for (const width of [375, 768, 1280]) {
    await page.setViewportSize({ width, height: width === 375 ? 812 : 860 });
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
    if (primary) {
      const action = btn(page, primary);
      await expect(action).toBeInViewport({ ratio: 1 });
      expect(await action.evaluate(button => {
        const { left, width, top, bottom } = button.getBoundingClientRect();
        return [top + 2, bottom - 2].every(y => button.contains(document.elementFromPoint(left + width / 2, y)));
      }), stage + " unobscured at " + width).toBe(true);
    }
    if (stage === "home") await expect(btn(page, /Fiber channel setup/)).toBeInViewport({ ratio: 1 });
    if (stage === "wallet") {
      await expect(btn(page, /^Connect /)).toBeInViewport({ ratio: 1 });
    }
  }
}

export async function exerciseSetup(baseURL, provider, withChannel, method, { closeWhileRecovering = false, refund = false, benchmark } = {}) {
  const name = provider.name ?? "JoyID";
  const connect = "Connect wallet";
  const choice = provider.id === "rei" ? "Rei Wallet" : provider.id ? "UTXO Global Wallet" : "JoyID Passkey";
  const chooseWallet = async page => {
    await press(page, connect);
    const modal = page.getByRole("dialog", { name: connect });
    await expect(modal).toBeVisible();
    await expect(modal.getByText("JoyID Passkey", { exact: true })).toBeVisible();
    const absent = provider.id === "rei" ? "UTXO Global Wallet" : "Rei Wallet";
    await expect(modal.getByRole("button", { name: new RegExp(absent) })).toHaveCount(0);
    await expect(modal.getByRole("link", { name: "MetaMask" })).toBeVisible();
    await modal.getByRole("button", { name: new RegExp(choice) }).click();
  };
  const closePicker = async page => {
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: connect })).toHaveCount(0);
  };
  const sign = "Sign and fund with " + name;
  const payments = method === "popup" || refund ? simulatedPayments(provider.wallet, refund, benchmark) : undefined;
  let covered = false, changedMonitor = false, invalidProfile = null;
  const enroll = async (page, settings, install) => {
    await mint(page, "mint.fibernuts.xyz", "rusd");
    await mint(page, "susd.fibernuts.xyz", "susd");
    await provider.install(page);
    const profile = await page.evaluate(async ({ origin, node, policy, lock }) => {
      const { PUDGE, RUSD } = await import("/src/hosted/profile.ts");
      return { chain: PUDGE, mint: "https://mint.fibernuts.xyz", unit: "rusd", node, origin,
        wallet: lock, shutdown: lock, asset: RUSD, funding: { rpc: "https://chain.invalid", policy, monitor: "https://protection.invalid" } };
    }, settings);
    // Replace the deployment pins in this isolated browser only. The
    // production bundle never fetches a per-user config or an approval file.
    await page.context().route("**/src/hosted/provider.ts*", async route => {
      const original = await route.fetch();
      const selected = structuredClone(profile);
      if (invalidProfile === "asset") selected.asset.args = "0x00";
      if (invalidProfile === "funding") selected.funding = null;
      if (invalidProfile === "monitor") selected.funding.monitor = selected.origin;
      if (invalidProfile === "missing") selected.node = "02" + "ac".repeat(32);
      if (changedMonitor) selected.funding.monitor = "https://wrong.invalid";
      const pins = { origin: profile.origin, node: selected.node, mintNode: payments?.mintNode, rpc: profile.funding.rpc };
      const mock = "Object.assign(provider," + JSON.stringify(pins) + ");" +
        "publicProfile = lock => ({..." + JSON.stringify(selected) + ",wallet:lock,shutdown:lock});";
      await route.fulfill({ response: original, body: await original.text() + "\n" + mock });
    });
    let approval;
    await page.route(profile.origin + "/v1/challenge", route => route.fulfill({
      json: { ...route.request().postDataJSON(), expires: Date.now() + 180_000, nonce: randomBytes(32).toString("hex") },
    }));
    await page.route(profile.origin + "/v1/sign-in", async route => {
      const body = route.request().postDataJSON();
      approval = body.approval;
      const { registrationBinding } = await import("../../src/hosted/provider.ts");
      const { createHash } = await import("node:crypto");
      const binding = createHash("sha256").update(registrationBinding(baseURL, approval)).digest("hex");
      await route.fulfill({ json: { binding, registered: true } });
    });
    await page.route(profile.funding.monitor + "/v1/liquidity", route =>
      route.fulfill({ json: { outbound: "2000000000", inbound: "300000000" } }));
    await page.route(profile.funding.monitor + "/v1/protection", route => covered
      ? route.fulfill({ json: { ...route.request().postDataJSON(), protected_until: Date.now() + 60_000 } })
      : route.fulfill({ status: 503 }));
    await page.route("https://chain.invalid/**", route => route.abort());
    await page.goto(baseURL + "/hosted.html");
    await install(page, "submit_signed_funding_tx");
    await expect(page.getByText("RUSD ecash - stored in this browser")).toBeVisible();
    await layouts(page, "home");
    await page.context().setOffline(true);
    await expect(btn(page, connect)).toBeDisabled();
    await press(page, /Fiber channel setup/);
    await expect(page.getByText("You’re offline")).toBeVisible();
    await expect(page.getByText(/your saved setup|your saved channel/i)).toHaveCount(0);
    await press(page, "Home");
    await page.context().setOffline(false);
    await expect(btn(page, connect)).toBeEnabled();
    await press(page, /Fiber channel setup/);
    await expect(btn(page, connect)).toBeEnabled();
    expect(provider.requests).toBe(0);
    await title(page, "Connect your wallet");
    await page.keyboard.press("Tab");
    await expect(btn(page, connect)).toBeFocused();
    await layouts(page, "wallet");
    await press(page, connect);
    await expect(page.getByRole("dialog", { name: connect })).toBeVisible();
    await page.keyboard.press("Tab");
    const joyId = page.getByRole("button", { name: /JoyID Passkey/ });
    await expect(joyId).toBeFocused();
    await expect(joyId).toHaveCSS("outline-style", "solid");
    await page.keyboard.press("Shift+Tab");
    await expect(btn(page, "Close wallet picker")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(joyId).toBeFocused();
    await closePicker(page);
    await expect(btn(page, connect)).toBeFocused();
    expect(provider.requests).toBe(0);
    if (provider.id) {
      provider.mode = "wrongAccount";
      await chooseWallet(page);
      await expect(page.getByText(/wallet reply could not be verified/)).toBeVisible();
      expect(provider.signIns).toBe(1);
      await expect(btn(page, "Create device signer")).toHaveCount(0);
      await press(page, "Disconnect");
    } else {
      provider.mode = "subkey";
      await chooseWallet(page);
      await expect(page.getByText("Use your JoyID main key")).toBeVisible();
      await expect(btn(page, "Create device signer")).toHaveCount(0);
      await press(page, "Disconnect");
    }
    for (const mode of ["unavailable", "wrongNetwork"]) {
      provider.mode = mode;
      await chooseWallet(page);
      if (mode === "wrongNetwork" && !provider.id) {
        await expect(page.getByText(/Choose a CKB testnet account/)).toBeVisible();
      } else {
        await expect(page.getByText(/Failed to open/)).toBeVisible();
        await expect(page.getByText(/Synthetic (provider|wallet) unavailable/)).toHaveCount(0);
        await closePicker(page);
      }
      await expect(btn(page, "Create device signer")).toHaveCount(0);
    }
    provider.mode = "approve";
    await press(page, "Home");
    expect(provider.signIns ?? 0).toBe(provider.id ? 1 : 0);
    await page.evaluate(() => { window.unreachable = true; });
    await chooseWallet(page);
    await expect(page.getByText(/LSP or chain service is unreachable/)).toBeVisible();
    expect(provider.signIns).toBe(provider.id ? 2 : 1);
    expect(provider.prompts).toBe(0);
    await expect(btn(page, "Download public enrollment")).toHaveCount(0);
    await expect(page.getByRole("region", { name: "Channel terms" }).getByText(provider.address)).toHaveCount(1);
    expect(Object.keys(approval).sort()).toEqual(["context", "device", "node", "origin", "profile", "root", "tenant"]);
    const other = await page.context().newPage();
    await mint(other, "mint.fibernuts.xyz", "rusd");
    await other.goto(baseURL + "/hosted.html");
    await press(other, /Fiber channel setup/);
    await expect(other.getByText(/open in another tab/)).toBeVisible();
    await other.close();
    return approval;
  };

  await withChannel(baseURL, async ({ page, install, restart, counts, goOnline, submitted, observeClose,
    abortOpening, nearDeadline, watchCount, delayCommitments }) => {
    // A second saved signer with no channel. It must never receive the first
    // account's JoyID reply, funding transaction or unfinished payment.
    let alternate;
    const saveOther = async () => {
      const { address, wallet } = await simulatedJoyId();
      await page.evaluate(async lock => {
        const { publicProfile } = await import("/src/hosted/provider.ts");
        const { bindProfile } = await import("/src/hosted/profile.ts");
        const { Vault } = await import("/src/hosted/vault.ts");
        const profile = bindProfile(publicProfile({ codeHash: lock.code_hash, hashType: lock.hash_type, args: lock.args }));
        const { vault } = await Vault.open(profile, undefined, true);
        try { await vault.persist(); } finally { vault.close(); }
      }, wallet.lock);
      alternate = address;
      return address;
    };
    const reopen = async () => {
      await press(page, /Fiber channel setup/);
      if (alternate) await press(page, new RegExp(provider.address.slice(-12)));
    };
    await layouts(page, "unavailable");
    await page.evaluate(() => { window.unreachable = false; });
    await press(page, "Reconnect channel");
    await title(page, "Choose channel funds");
    const input = page.getByLabel("Channel amount");
    await input.fill("1");
    await page.evaluate(() => { window.stale = true; });
    await press(page, "Check funds");
    await expect(page.getByText(/chain data has changed/)).toBeVisible();
    await page.evaluate(() => { window.stale = false; });
    await press(page, "Check funds");
    await expect(page.getByText(/Insufficient on-chain RUSD/)).toBeVisible();
    await input.fill(payments ? "0.014" : "0.01");
    await page.evaluate(() => { window.lowCapacity = true; });
    await press(page, "Check funds");
    await expect(page.getByText(/Insufficient CKB/)).toBeVisible();
    await page.evaluate(() => { window.lowCapacity = false; window.lowRecovery = true; });
    await press(page, "Check funds");
    await expect(page.getByText(/Keep at least 200 CKB/)).toBeVisible();
    expect(counts().opens).toBe(0);
    await page.evaluate(() => { window.lowRecovery = false; });
    if (provider.id) {
      await page.evaluate(() => { window.changeDuringEstimate = true; });
      await press(page, "Check funds");
      await expect(btn(page, connect)).toBeEnabled();
      await chooseWallet(page);
      await title(page, "Choose channel funds");
      await expect(btn(page, "Request proposal")).toHaveCount(0);
      expect(counts().opens).toBe(0);
    }
    if (method === "close") {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.evaluate(() => { window.pauseChain = Promise.withResolvers(); });
      const end = await watchAction(page, "Check funds", "Request proposal");
      await press(page, "Check funds");
      const checking = btn(page, "Check funds");
      await expect(checking).toHaveAttribute("aria-busy", "true");
      await expect(checking.locator(".button__spinner")).toHaveCSS("animation-iteration-count", "1");
      await page.keyboard.press("Enter");
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
        window.pauseChain.resolve();
        resolve();
      }))));
      await title(page, "Review the estimate");
      await end();
    } else {
      await press(page, "Check funds");
      await title(page, "Review the estimate");
    }
    await page.evaluate(outages => {
      if (outages) window.proposalOutages = outages;
      else window.losePayment = "open_channel_with_external_funding";
    }, method === "aborted" ? 5 : method === "interrupted" ? 2 : 0);
    if (method === "interrupted") await page.evaluate(() => { window.proposalTimeout = true; });
    await press(page, "Request proposal");
    if (method === "interrupted") {
      await expect(page.getByText(/couldn’t prepare the funding transaction/)).toBeVisible();
      await expect(page.getByText(/Check the CKB testnet network/)).toHaveCount(0);
      expect(await page.evaluate(() => window.proposalOutages)).toBe(2);
      expect(counts()).toMatchObject({ opens: 1, signatures: 0, submissions: 0 });
      await press(page, "Resume proposal");
      await title(page, "Checking your proposal");
      await expect(page.getByText(/couldn’t prepare the funding transaction/)).toHaveCount(0);
    }
    if (method === "aborted") {
      await expect(page.getByText(/Resume to check the same request/)).toBeVisible({ timeout: 15_000 });
      expect(await page.evaluate(() => window.proposalOutages)).toBe(1);
      expect(counts()).toMatchObject({ opens: 1, signatures: 0, submissions: 0 });
      await press(page, "Resume proposal");
    }
    await title(page, "Review channel funding");
    if (method === "interrupted" || method === "aborted") {
      expect(await page.evaluate(() => window.proposalOutages)).toBe(0);
    }
    expect(counts().opens).toBe(1);
    await expect(page.getByText("181.00004 CKB")).toBeVisible();
    await expect(page.getByText("0.00004 CKB")).toHaveCount(2);
    await layouts(page, "closed terms");
    await page.locator("summary").first().click();
    await expect(page.getByText("RUSD code hash")).toBeVisible();
    await expect(page.getByText("Funding output", { exact: false })).toBeVisible();
    await page.getByText("Raw funding transaction", { exact: true }).click();
    const transaction = page.locator(".channel-transaction");
    await expect(transaction).toBeVisible();
    expect(await transaction.evaluate(element => {
      const tx = JSON.parse(element.textContent);
      return tx.inputs.length > 0 && tx.outputs.length === tx.outputs_data.length &&
        tx.cell_deps.length > 0 && !("witnesses" in tx);
    })).toBe(true);
    await layouts(page, "terms");
    await page.locator("summary").first().click();
    if (method === "aborted" || method === "interrupted") {
      const retry = async () => {
        await title(page, "Funding stopped");
        await expect(btn(page, "Continue to wallet")).toHaveCount(0);
        await expect(page.getByText("Funding transaction and inputs")).toHaveCount(0);
        await expect(page.getByText(/work pending|records disagree/)).toHaveCount(0);
        await layouts(page, "unsigned rejection");
        await press(page, "Start another setup");
        if (await btn(page, connect).isVisible()) await chooseWallet(page);
        await title(page, "Choose channel funds");
        await expect(btn(page, "Switch wallet")).toBeEnabled();
        await expect(btn(page, "Check funds")).toBeEnabled();
        await input.fill("0.01");
        await expect(input).toHaveValue("0.01");
        await btn(page, "Check funds").press("Enter");
        await press(page, "Request proposal");
        await title(page, "Review channel funding");
      };
      if (method === "interrupted") {
        await page.evaluate(() => { window.chainUnavailable = true; });
        await press(page, "Continue to wallet");
        await expect(page.getByText(/CKB testnet check was interrupted/)).toBeVisible();
        expect(watchCount()).toBe(0);
        await page.evaluate(() => { window.chainUnavailable = false; window.stopBeforeSignature = true; });
        await press(page, "Continue to wallet");
        await expect(page.getByText(/Fiber didn’t confirm/)).toBeVisible();
        expect(watchCount()).toBe(1);
        expect(counts()).toMatchObject({ opens: 1, signatures: 0, submissions: 0 });
        abortOpening();
        await restart();
        await page.reload();
        await install();
        await reopen();
        await retry();
        await page.evaluate(() => { window.loseStatusAfter = 3; window.losePayment = "submit_channel_signature"; });
        await press(page, "Continue to wallet");
        await expect(page.getByText(/Fiber didn’t confirm/)).toBeVisible();
        expect(await page.evaluate(() => window.loseStatusAfter)).toBe(0);
        expect(counts()).toMatchObject({ opens: 2, signatures: 1, submissions: 0 });
        await press(page, "Continue to wallet");
        await title(page, "Approve in " + name);
        expect(counts()).toMatchObject({ opens: 2, signatures: 2, submissions: 0 });
        expect(watchCount()).toBe(2);
        expect(provider.prompts).toBe(0);
        // The peer cancels between the two buttons. A stale ticket must
        // stop before bringing up the funding wallet, including after reload.
        abortOpening();
        await press(page, sign);
        await title(page, "Funding stopped");
        expect(provider.prompts).toBe(0);
        await restart();
        await page.reload();
        await install();
        await reopen();
        await retry();
        expect(counts()).toMatchObject({ opens: 3, signatures: 2, submissions: 0 });
        // Both commitments reached Fiber, but the second reply was lost
        // before this browser could advance to wallet approval.
        await page.evaluate(() => { window.skipBeforeLoss = 1; window.losePayment = "submit_channel_signature"; });
        await press(page, "Continue to wallet");
        await expect(page.getByText(/Fiber didn’t confirm/)).toBeVisible();
        abortOpening();
        await press(page, "Continue to wallet");
        await title(page, "Funding stopped");
        expect(counts()).toMatchObject({ opens: 3, signatures: 4, submissions: 0 });
        expect(provider.prompts).toBe(0);
        return;
      }
      await page.evaluate(() => { window.watchOutages = 2; });
      await press(page, "Continue to wallet");
      await expect(page.getByText(/Fiber didn’t confirm/)).toBeVisible();
      expect(await page.evaluate(() => window.watchOutages)).toBe(0);
      expect(watchCount()).toBe(1);
      abortOpening();
      await page.evaluate(() => { window.altered = true; });
      await press(page, "Continue to wallet");
      await expect(page.getByText(/chain data has changed/)).toBeVisible();
      await expect(btn(page, "Start another setup")).toHaveCount(0);
      await page.evaluate(() => { window.altered = false; });
      await press(page, "Continue to wallet");
      await retry();
      abortOpening();
      await restart();
      await page.reload();
      await install();
      await reopen();
      await retry();
      abortOpening();
      // Expired access is rejected before the gateway advances its cursor.
      await page.route("**/v1/tenant", route => route.fulfill({ status: 401 }), { times: 1 });
      await press(page, "Continue to wallet");
      await press(page, "Reconnect channel");
      await retry();
      expect(counts()).toMatchObject({ opens: 4, signatures: 0, submissions: 0 });
      expect(watchCount()).toBe(1);
      expect(provider.prompts).toBe(0);
      // An idle queue before each commitment and a delayed final snapshot
      // must not force a second click or release an extra signature.
      delayCommitments();
      await page.evaluate(() => { window.statusOutages = 2; window.watchOutages = 1; });
      await press(page, "Continue to wallet");
      await title(page, "Approve in " + name);
      expect(await page.evaluate(() => window.statusOutages)).toBe(0);
      expect(await page.evaluate(() => window.watchOutages)).toBe(0);
      expect(counts()).toMatchObject({ opens: 4, signatures: 2, submissions: 0 });
      expect(watchCount()).toBe(2);
      // A saved signature that never left the signer can be retired only
      // after the peer's exact abort and fresh chain and gateway checks.
      await press(page, sign);
      await expect(page.getByText(/Independent protection is unavailable/)).toBeVisible();
      expect(provider.prompts).toBe(1);
      abortOpening();
      await page.route("**/v1/tenant", route => route.fulfill({ status: 401 }), { times: 1 });
      await press(page, "Check status");
      await press(page, "Reconnect channel");
      await retry();
      expect(counts()).toMatchObject({ opens: 5, signatures: 2, submissions: 0 });
      expect(provider.prompts).toBe(1);
      return;
    }
    if (method === "deadline") nearDeadline();
    const approvalFrames = method === "close" && await watchAction(page, "Continue to wallet", sign);
    await press(page, "Continue to wallet");
    await title(page, "Approve in " + name);
    if (approvalFrames) await approvalFrames();
    if (method === "deadline") {
      await expect(page.getByText(/Fiber can cancel this proposal around/)).toBeVisible();
      abortOpening();
      await title(page, "Funding stopped");
      await expect(btn(page, "Start another setup")).toBeEnabled();
      expect(provider.prompts).toBe(0);
      expect(counts()).toMatchObject({ opens: 1, signatures: 2, submissions: 0 });
      return;
    }
    if (provider.id) {
      await expect(btn(page, "Sign in the same tab")).toHaveCount(0);
      await page.evaluate(() => window.replaceWallet("accountsChanged"));
      await expect(btn(page, sign)).toHaveCount(0);
      await chooseWallet(page);
      await press(page, "Continue to wallet");
    }
    expect(provider.prompts).toBe(0);
    provider.mode = "reject";
    await press(page, sign);
    await expect(page.getByText(new RegExp(name + " declined"))).toBeVisible();
    await expect(page.locator("main button[aria-busy=true]")).toHaveCount(0);
    expect(counts()).toMatchObject({ opens: 1, signatures: 2, submissions: 0 });
    provider.mode = "approve";
    await press(page, "Continue to wallet");
    if (provider.id) {
      await page.evaluate(() => { window.changeDuringApproval = true; });
      await press(page, sign);
      await expect(btn(page, connect)).toBeEnabled();
      await expect(btn(page, "Submit saved funding to Fiber")).toHaveCount(0);
      expect(counts().submissions).toBe(0);
      await chooseWallet(page);
      await press(page, "Continue to wallet");
    }
    if (method === "redirect" || method === "late") {
      await saveOther();
      // Another tab can change the stored mint while the passkey app is open.
      await page.evaluate(() => localStorage.setItem("fibernuts:active-mint", "https://susd.fibernuts.xyz"));
      await press(page, "Sign in the same tab");
      await title(page, "Check the wallet reply");
      expect(page.url()).toBe(baseURL + "/hosted.html");
      await install("submit_signed_funding_tx");
      if (method === "late") abortOpening();
      await press(page, "Check JoyID return again");
      if (method === "late") {
        await title(page, "Funding stopped");
        await expect(btn(page, "Submit saved funding to Fiber")).toHaveCount(0);
        await expect(btn(page, "Check JoyID return again")).toHaveCount(0);
        expect(counts()).toMatchObject({ opens: 1, signatures: 2, submissions: 0 });
        return;
      }
      await title(page, "Signed funding saved");
      await expect(btn(page, "Submit saved funding to Fiber")).toHaveCount(0);
    } else {
      await press(page, sign);
    }
    await expect(page.getByText(/Independent protection is unavailable/)).toBeVisible();
    expect(counts().submissions).toBe(0);
    covered = true;
    await press(page, "Check status");
    await press(page, "Submit saved funding to Fiber");
    await expect(page.getByText(/LSP or chain service is unreachable/)).toBeVisible();
    expect(counts().submissions).toBe(1);
    await restart();
    let requests = provider.requests;
    if (provider.id) provider.mode = "unavailable";
    await press(page, "Home");
    await press(page, /^SUSD/);
    await expect(btn(page, /Fiber channel/)).toHaveCount(0);
    await expect(page.getByText("SUSD ecash - stored in this browser")).toBeVisible();
    await expect.poll(() => page.evaluate(async () => (await navigator.locks.query()).held
      .filter(lock => lock.name.startsWith("fibernuts-signer:")).length)).toBe(0);
    await page.reload();
    await press(page, /^RUSD/);
    await reopen();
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
    const monitoring = page.getByRole("status").filter({ hasText: "Checking automatically" });
    await expect(monitoring).toBeVisible();
    await page.evaluate(() => { window.mined = true; });
    await press(page, "Check status");
    await title(page, "Waiting for the peer");
    await expect(monitoring).toBeVisible();
    await layouts(page, "waiting");
    goOnline();
    covered = false;
    await press(page, "Check status");
    await expect(page.getByText(/Independent protection is unavailable/)).toBeVisible();
    covered = true;
    await press(page, "Check status");
    await title(page, "Channel ready");
    await expect(monitoring).toHaveCount(0);
    await layouts(page, "ready");
    if (method === "close") {
      await press(page, "Close channel");
      await title(page, "Return funds to your wallet");
      await expect(page.getByRole("region", { name: "Wallet payout" })).toBeVisible();
      await layouts(page, "close review");
      await press(page, "Cancel");
      await title(page, "Channel ready");
      expect(counts().closes).toBe(0);
      await press(page, "Close channel");
      await title(page, "Return funds to your wallet");
      const end = await watchAction(page, "Confirm close", "Waiting for settlement");
      await press(page, "Confirm close");
      await expect.poll(() => counts().closingPolls).toBeGreaterThan(1);
      await expect(btn(page, "Confirm close")).toHaveAttribute("aria-busy", "true");
      await expect(page.getByRole("region", { name: "Channel payments" })).toHaveCount(0);
      await page.keyboard.press("Enter");
      await observeClose();
      await title(page, "Waiting for settlement");
      await end();
      await press(page, "Check status");
      await title(page, "Channel closed");
      expect(counts().closes).toBe(1);
      await expect(page.locator("main button[aria-busy=true]")).toHaveCount(0);
      return;
    }
    if (payments && provider.id) {
      expect(provider.requests).toBe(requests);
      provider.mode = "approve";
      await chooseWallet(page);
      await expect(btn(page, "Switch wallet")).toBeVisible();
      await title(page, "Channel ready");
      requests = provider.requests;
    }
    if (payments) await payments.run({ page, press, layouts, install, submitted, restart, saveOther,
      disconnect: provider.id ? async () => {
        provider.mode = "unavailable";
        await page.evaluate(() => window.replaceWallet("chainChanged"));
        await expect(btn(page, connect)).toBeVisible();
      } : undefined,
      close: closeWhileRecovering ? observeClose : undefined,
      coverage: value => { covered = value; } });
    await page.context().setOffline(true);
    await expect(page.getByText("You’re offline")).toBeVisible();
    await title(page, closeWhileRecovering ? "Channel closed" : "Check channel readiness");
    await expect(btn(page, closeWhileRecovering ? "Start another setup" : "Check status")).toBeDisabled();
    await layouts(page, "offline");
    await page.context().setOffline(false);
    await page.reload();
    await reopen();
    await title(page, closeWhileRecovering ? "Channel closed" : "Check channel readiness");
    expect(provider.requests).toBe(requests);
    invalidProfile = "missing";
    await page.reload();
    await press(page, /Fiber channel setup/);
    await expect(page.getByText(/device or channel records disagree/)).toBeVisible();
    await expect(btn(page, "Create device signer")).toHaveCount(0);
    invalidProfile = null;
    changedMonitor = true;
    await page.reload();
    await press(page, /Fiber channel setup/);
    await expect(page.getByText(/device or channel records disagree/)).toBeVisible();
    await expect(btn(page, "Create device signer")).toHaveCount(0);
    expect(counts()).toEqual({ opens: 1, signatures: 2, submissions: 1, closes: 0, closingPolls: 0 });
    expect(provider.prompts).toBe(provider.id ? 3 : 2);
  }, provider.wallet, enroll, payments);
}
