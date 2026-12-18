import { expect, test } from "@playwright/test";
import { withProvider } from "./provider.mjs";

test("private tenant lifecycle, revocation and exact V2 opening recovery", async ({ baseURL }) => {
  test.setTimeout(120_000);
  await withProvider(baseURL, async ({ page, approval, restore, restart, control, revoke, reapprove }) => {
    await page.evaluate(() => window.client.register());
    const before = await page.evaluate(() => window.client.status);
    expect(before.phase).toBe("SignerReady");
    if (process.env.FIBERNUTS_DRILL_NODE) expect(await control.checkHold()).toBe(true);
    expect(before.invoice).toMatch(/^0[23][0-9a-f]{64}$/);
    const prepare = () => page.evaluate(async () => {
      const m = await window.client.prepareOpening(window.client.pendingOpening ?? window.intent);
      return { funding: m.base_public_keys.funding_pubkey, count: new Set(m.v2_nonces).size,
        nonce: m.v2_nonces[0], announcement: m.channel_announcement_nonce };
    });
    const first = await prepare();
    expect(first.count).toBe(64);
    expect(first.announcement).toBeNull();
    await restart();
    expect(await restore()).toEqual(approval);
    expect(await page.evaluate(() => window.client.pendingOpening)).toEqual(await page.evaluate(() => window.intent));
    expect(await page.evaluate(() => window.client.status.phase)).toBe("CredentialIssued");
    await page.evaluate(() => window.client.resume());
    await page.evaluate(() => window.client.register());
    expect(await page.evaluate(() => window.client.status.invoice)).toBe(before.invoice);
    expect(await prepare()).toEqual(first);
    const changed = await page.evaluate(async () => {
      try { await window.client.prepareOpening({ ...window.intent, amount: "1000001" }); }
      catch (e) { return e.reason; }
    });
    expect(changed).toBe("SignerConflict");
    await revoke();
    const denied = await page.evaluate(() => window.client.resume().then(() => "allowed", e => e.reason));
    expect(denied).toBe("ReapprovalRequired");
    expect(await page.evaluate(() => window.client.resume().then(() => "allowed", e => e.reason)))
      .toBe("ReapprovalRequired");
    expect(await page.evaluate(() => window.client.needsRenewal())).toBe(false);
    await page.evaluate(() => window.client.logout());
    expect(await restore()).toEqual(approval);
    expect(await page.evaluate(() => window.client.status.phase)).toBe("SignedOut");
    await restart();
    expect(await page.evaluate(() => window.client.needsRenewal())).toBe(false);
    expect(await page.evaluate(() => window.client.register().then(() => "allowed", e => e.reason))).toBe("ReapprovalRequired");
    expect(control.registered).toBe(2);
    reapprove();
    await page.evaluate(() => window.client.register());
    expect(await prepare()).toEqual(first);
    expect(control.registered).toBe(3);
    await page.evaluate(() => window.client.close());
  }, process.env.FIBERNUTS_DRILL_NODE);
});
