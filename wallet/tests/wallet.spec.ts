import { expect, test, type Page } from "@playwright/test";
import {
  Amount,
  createBlindSignature,
  deriveKeysetId,
  getEncodedToken,
  getPubKeyFromPrivKey,
  PaymentRequest,
  pointFromHex,
} from "@cashu/cashu-ts";

import { susdMintUrl, walletUrl, walletWithSusdUrl } from "./servers";

const viewports = [
  { name: "mobile", width: 375, height: 812 },
  { name: "tablet", width: 768, height: 1024 },
  { name: "desktop", width: 1280, height: 900 },
];

const uncaughtErrors = new WeakMap<Page, string[]>();

test.beforeEach(async ({ page }) => {
  // No browser fixture may reach a real mint or the local developer proxy.
  await page.route("**/v1/**", (route) => route.abort("connectionfailed"));
  const errors: string[] = [];
  uncaughtErrors.set(page, errors);
  page.on("pageerror", (error) => errors.push(error.message));
});

test.afterEach(async ({ page }) => {
  expect(uncaughtErrors.get(page) ?? []).toEqual([]);
});

function holdResponse() {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  return { pending, release };
}

async function expectNoHorizontalOverflow(page: Page) {
  const dimensions = await page.evaluate(() => ({
    viewport: window.innerWidth,
    document: document.documentElement.scrollWidth,
    body: document.body.scrollWidth,
  }));
  expect(dimensions.document).toBeLessThanOrEqual(dimensions.viewport + 1);
  expect(dimensions.body).toBeLessThanOrEqual(dimensions.viewport + 1);
}

async function expectPublicCaptureSafe(page: Page, sensitiveValues: string[]) {
  const captureSurface = await page.evaluate(() => {
    const isVisible = (element: Element) => {
      const style = window.getComputedStyle(element);
      const bounds = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0" && bounds.width > 0 && bounds.height > 0;
    };
    const values = Array.from(document.querySelectorAll("input, textarea, select"))
      .filter(isVisible)
      .map((element) => (element as HTMLInputElement).value);
    return {
      text: [document.body.innerText, ...values, window.location.href].join("\n"),
      encodedMediaCount: Array.from(document.querySelectorAll(".qr-panel__code, canvas, video, img[src^='data:'], img[src^='blob:']")).filter(isVisible).length,
    };
  });
  for (const value of sensitiveValues.filter((item) => item.length >= 8)) {
    expect(captureSurface.text, "public screenshot surface exposed sensitive stored data").not.toContain(value);
  }
  expect(captureSurface.encodedMediaCount, "public screenshot surface contains encoded or camera media").toBe(0);
}

interface MockMintOptions {
  issuer?: string;
  mintAmount?: number;
  unit?: "rusd" | "susd";
  quoteUnit?: "rusd" | "susd";
  otherActiveUnit?: boolean;
  meltExecution?: "PAID" | "PENDING" | "UNPAID" | "abort";
  meltStatus?: "PAID" | "PENDING" | "UNPAID";
  meltStatusDelayMs?: number;
  restoreChange?: () => number[];
}

async function mockCompatibleMint(
  page: Page,
  inputFeePpk = 0,
  proofState: "UNSPENT" | "PENDING" | "SPENT" = "UNSPENT",
  options: MockMintOptions = {},
) {
  const unit = options.unit ?? "rusd";
  const mintAmount = options.mintAmount ?? (unit === "susd" ? 100 : 1000);
  const privateKeys = new Map<string, Uint8Array>();
  const keys = Object.fromEntries(Array.from({ length: 20 }, (_, index) => {
    const amount = String(2 ** index);
    const privateKey = new Uint8Array(32);
    privateKey[31] = index + (unit === "susd" ? 31 : 1);
    privateKeys.set(amount, privateKey);
    const publicKey = Array.from(getPubKeyFromPrivKey(privateKey), (byte) => byte.toString(16).padStart(2, "0")).join("");
    return [amount, publicKey];
  }));
  const keyset = {
    id: deriveKeysetId(keys, { unit, input_fee_ppk: inputFeePpk }),
    unit,
    keys,
  };
  type BlindedOutput = { amount: number | string; B_: string; id: string };
  let meltBlanks: BlindedOutput[] = [];
  const signOutputs = (outputs: BlindedOutput[] = []) => {
    return outputs.map((output) => {
      const privateKey = privateKeys.get(String(output.amount));
      if (!privateKey) throw new Error(`Synthetic mint has no key for denomination ${String(output.amount)}`);
      const signature = createBlindSignature(pointFromHex(output.B_), privateKey, output.id);
      return { id: output.id, amount: output.amount, C_: signature.C_.toHex(true) };
    });
  };
  await page.route(options.issuer ? `${options.issuer}/v1/**` : "**/v1/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === "/v1/info") {
      await route.fulfill({
        json: {
          name: unit === "susd" ? "Sapa Test Mint" : "CKB Meetup Test Mint",
          pubkey: keys["1"],
          version: "mock/1.0",
          description: "Synthetic browser-test mint",
          contact: [],
          nuts: {
            "4": { methods: [{ method: "fiber", unit, min_amount: 1, max_amount: unit === "susd" ? 500 : 500000 }], disabled: false },
            "5": { methods: [{ method: "fiber", unit, min_amount: 1, max_amount: 500000 }], disabled: false },
            "7": { supported: true },
            "9": { supported: true },
            "19": {
              ttl: null,
              cached_endpoints: [
                { method: "POST", path: "/v1/swap" },
                { method: "POST", path: "/v1/mint/fiber" },
              ],
            },
          },
        },
      });
      return;
    }
    if (path === "/v1/keysets") {
      const active = { id: keyset.id, unit, active: true, input_fee_ppk: inputFeePpk };
      const other = { ...active, id: "00aaaaaaaaaaaaaa", unit: "rusd" };
      await route.fulfill({ json: { keysets: options.otherActiveUnit ? [active, other] : [active] } });
      return;
    }
    if (path === "/v1/keys" || path.startsWith("/v1/keys/")) {
      await route.fulfill({ json: { keysets: [keyset] } });
      return;
    }
    if (path === "/v1/mint/quote/fiber" && request.method() === "POST") {
      await route.fulfill({
        json: {
          quote: "mint-quote-browser-test",
          request: "fibt1synthetic-browser-test-invoice",
          state: "UNPAID",
          expiry: Math.floor(Date.now() / 1000) + 3600,
          amount: mintAmount,
          unit: options.quoteUnit ?? unit,
        },
      });
      return;
    }
    if (path === "/v1/mint/quote/fiber/mint-quote-browser-test" && request.method() === "GET") {
      await route.fulfill({
        json: {
          quote: "mint-quote-browser-test",
          request: "fibt1synthetic-browser-test-invoice",
          state: "PAID",
          expiry: Math.floor(Date.now() / 1000) + 3600,
          amount: mintAmount,
          amount_paid: mintAmount,
          unit: options.quoteUnit ?? unit,
        },
      });
      return;
    }
    if (path === "/v1/mint/fiber" && request.method() === "POST") {
      const body = request.postDataJSON() as { outputs?: Array<{ amount: number | string; B_: string; id: string }> };
      await route.fulfill({ json: { signatures: signOutputs(body.outputs) } });
      return;
    }
    if (path === "/v1/melt/quote/fiber" && request.method() === "POST") {
      await route.fulfill({
        json: {
          quote: "melt-quote-browser-test",
          request: "fibt1external-synthetic-invoice",
          state: "UNPAID",
          expiry: Math.floor(Date.now() / 1000) + 3600,
          amount: 250,
          fee_reserve: 2,
          unit: options.quoteUnit ?? unit,
        },
      });
      return;
    }
    if (path === "/v1/melt/quote/fiber/melt-quote-browser-test" && request.method() === "GET") {
      if (options.meltStatusDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.meltStatusDelayMs));
      }
      await route.fulfill({
        json: {
          quote: "melt-quote-browser-test",
          request: "fibt1external-synthetic-invoice",
          state: options.meltStatus ?? "PAID",
          expiry: Math.floor(Date.now() / 1000) + 3600,
          amount: 250,
          fee_reserve: 2,
          payment_preimage: null,
          unit: options.quoteUnit ?? unit,
        },
      });
      return;
    }
    if (path === "/v1/melt/fiber" && request.method() === "POST") {
      const body = request.postDataJSON() as { outputs?: BlindedOutput[] };
      meltBlanks = body.outputs ?? [];
      if (options.meltExecution === "abort") {
        await route.abort("connectionfailed");
        return;
      }
      const [blank] = meltBlanks;
      const state = options.meltExecution ?? "PAID";
      const change = state === "PAID" && blank
        ? signOutputs([{ ...blank, amount: 4 }])
        : [];
      await route.fulfill({
        json: {
          quote: "melt-quote-browser-test",
          request: "fibt1external-synthetic-invoice",
          state,
          expiry: Math.floor(Date.now() / 1000) + 3600,
          amount: 250,
          fee_reserve: 2,
          payment_preimage: null,
          change,
          unit: options.quoteUnit ?? unit,
        },
      });
      return;
    }
    if (path === "/v1/restore" && options.restoreChange) {
      const { outputs } = request.postDataJSON() as { outputs: BlindedOutput[] };
      expect(outputs).toEqual(meltBlanks);
      const returned = options.restoreChange().map((amount, i) => ({ ...outputs[i], amount })).reverse();
      await route.fulfill({ json: { outputs: returned, signatures: signOutputs(returned) } });
      return;
    }
    if (path === "/v1/checkstate" && request.method() === "POST") {
      const body = request.postDataJSON() as { Ys?: string[] };
      await route.fulfill({
        json: { states: (body.Ys ?? []).map((Y) => ({ Y, state: proofState, witness: null })) },
      });
      return;
    }
    if (path === "/v1/swap" && request.method() === "POST") {
      const body = request.postDataJSON() as { outputs?: Array<{ amount: number | string; B_: string; id: string }> };
      await route.fulfill({
        json: { signatures: signOutputs(body.outputs) },
      });
      return;
    }
    await route.fulfill({ status: 404, json: { detail: "Synthetic endpoint not implemented" } });
  });
  return keyset.id;
}

test("publishes complete branded sharing metadata", async ({ page }) => {
  await page.goto("/");

  await expect(page.getByRole("group", { name: "Choose a mint" })).toHaveCount(0);
  await expect(page).toHaveTitle("FiberNuts | RUSD ecash over Fiber");
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
    "href",
    "https://fibernuts.xyz/",
  );
  await expect(page.locator('meta[property="og:image"]')).toHaveAttribute(
    "content",
    "https://fibernuts.xyz/social-card.png",
  );
  await expect(page.locator('meta[property="og:image:alt"]')).toHaveAttribute("content", /FiberNuts RUSD ecash wallet/);
  await expect(page.locator('meta[name="twitter:card"]')).toHaveAttribute("content", "summary_large_image");
  await expect(page.locator('link[rel="manifest"]')).toHaveAttribute("href", "/site.webmanifest");

  const dimensions = await page.evaluate(async () => {
    const image = new Image();
    image.src = "/social-card.png";
    await image.decode();
    return { width: image.naturalWidth, height: image.naturalHeight };
  });
  expect(dimensions).toEqual({ width: 1200, height: 630 });

  const manifest = await page.request.get("/site.webmanifest");
  expect(manifest.ok()).toBe(true);
  expect(await manifest.json()).toMatchObject({ name: "FiberNuts", theme_color: "#0f5b43" });
});

for (const viewport of viewports) {
  test(`wallet shell is stable at ${viewport.name} width`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.goto("/");
    await expect(page.getByText("Cannot reach the mint")).toBeVisible();
    await expect(page.getByText(/ecash - stored in this browser/i)).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await page.screenshot({ path: testInfo.outputPath(`home-${viewport.name}.png`), fullPage: true });
  });
}

test("request and pay flows validate locally on mobile", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/");

  await page.locator(".mobile-nav").getByRole("button", { name: "Request" }).click();
  await expect(page.getByRole("heading", { name: "Ask for a specific payment" })).toBeVisible();
  await page.getByLabel("What is it for?").fill("Coffee at the meetup");
  await page.getByRole("button", { name: "Create request" }).click();
  await expect(page.getByText("Cashu payment request")).toBeVisible();
  await expect(page.locator(".qr-panel__code svg")).toBeVisible();
  await expect(page.getByText(/contains no wallet proofs/i)).toBeVisible();
  await expect(page.getByRole("button", { name: "Share payment request" })).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await expect(page.locator(".flow-enter")).toHaveCSS("opacity", "1");
  await page.screenshot({ path: testInfo.outputPath("request-mobile.png"), fullPage: true });

  await page.reload();
  await page.locator(".mobile-nav").getByRole("button", { name: "Request" }).click();
  await expect(page.getByText("Coffee at the meetup")).toBeVisible();

  await page.locator(".mobile-nav").getByRole("button", { name: "Pay" }).click();
  await page.getByRole("button", { name: "Read request" }).click();
  await expect(page.getByText("Paste a Cashu payment request first.")).toBeVisible();
  await expectNoHorizontalOverflow(page);
});

test("compatible mint exposes online add-cash and cash-out review states", async ({ page }, testInfo) => {
  const keysetId = await mockCompatibleMint(page);
  await page.addInitScript((activeKeysetId) => {
    const mintUrl = location.origin;
    localStorage.setItem(
      `fibernuts:wallet:v2:${mintUrl}`,
      JSON.stringify({
        version: 2,
        proofs: [{ amount: 1000, id: activeKeysetId, secret: "synthetic-proof", C: `02${"11".repeat(32)}` }],
        operations: [],
      }),
    );
  }, keysetId);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/");
  await expect(page.getByText("Mint compatible")).toBeVisible();
  await expect(page.getByText("CKB Meetup Test Mint").first()).toBeVisible();

  await page.getByRole("button", { name: "Add cash" }).click();
  await expect(page.getByRole("heading", { name: "Turn a Fiber payment into ecash" })).toBeVisible();
  await page.getByRole("button", { name: "Create Fiber invoice" }).click();
  await expect(page.getByText("Pay from a Fiber wallet")).toBeVisible();
  await expect(page.locator(".qr-panel__code svg")).toBeVisible();

  await page.locator(".desktop-nav").getByRole("button", { name: "Home" }).click();
  await page.getByRole("button", { name: "Cash out" }).click();
  await page.getByLabel("External Fiber invoice").fill("fibt1external-synthetic-invoice");
  await page.getByRole("button", { name: "Review quote" }).click();
  await expect(page.getByText("Maximum debit")).toBeVisible();
  await expect(page.getByText("2.52 RUSD")).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await expect(page.locator(".flow-enter")).toHaveCSS("opacity", "1");
  await page.screenshot({ path: testInfo.outputPath("cashout-review-desktop.png"), fullPage: true });
});

test.describe("mobile connection checks", () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, reducedMotion: "reduce" });

  test("only a sustained automatic lock mutes the button and taps cannot restart it", async ({ page }) => {
    await mockCompatibleMint(page);
    const gate = holdResponse();
    let checks = 0;
    await page.route("**/v1/info", async route => {
      checks++;
      await gate.pending;
      await route.fallback();
    });
    await page.goto("/");
    await page.getByRole("button", { name: "Mint details" }).tap();
    const button = page.getByRole("button", { name: "Check connection" });
    await expect(button).toHaveAttribute("aria-disabled", "true");
    // Sample either side of the delay without relying on browser scheduling.
    const before = await button.evaluate(element => {
      const animation = element.getAnimations().find(a => a instanceof CSSAnimation)!;
      animation.pause();
      animation.currentTime = 199;
      const style = getComputedStyle(element);
      const initial = { border: style.borderStyle, background: style.backgroundColor, height: element.clientHeight };
      animation.play();
      return initial;
    });
    expect(before.border).toBe("solid");
    await expect(button).toHaveCSS("border-style", "dashed");
    await expect(button).not.toHaveCSS("background-color", before.background);
    await expect(button.locator(".button__spinner")).toHaveCount(0);
    const initial = checks;
    expect(initial).toBeGreaterThan(0);
    await button.tap({ force: true });
    await expect(button).toHaveCSS("border-style", "dashed");
    gate.release();
    await expect(button).toBeEnabled();
    await expect(button).toHaveCSS("border-style", before.border);
    await expect(button).toHaveCSS("background-color", before.background);
    expect(await button.evaluate(element => element.clientHeight)).toBe(before.height);
    expect(checks).toBe(initial);
  });
});

test("connection checks only spin on a manual request and keep keyboard focus", async ({ page }) => {
  await mockCompatibleMint(page);
  let gate = holdResponse();
  let checks = 0;
  await page.route("**/v1/info", async route => {
    checks++;
    await gate.pending;
    await route.fallback();
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Mint details" }).click();
  const button = page.getByRole("button", { name: "Check connection" });
  await expect(button).toBeDisabled();
  await expect(button).not.toHaveAttribute("aria-busy", "true");
  gate.release();
  await expect(button).toBeEnabled();
  const initial = checks;
  gate = holdResponse();
  await button.press("Enter");
  await expect(button).toHaveAttribute("aria-busy", "true");
  await expect(button).toHaveCSS("border-style", "solid");
  await expect(button.locator(".button__spinner")).toBeVisible();
  await expect(button).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(() => checks).toBe(initial + 1);
  gate.release();
  await expect(button).toBeEnabled();
  await expect(button).toBeFocused();
  expect(checks).toBe(initial + 1);
});

test("one invoice stays visibly pending through checks, reconnect and issuance", async ({ page }) => {
  await mockCompatibleMint(page);
  let requests = 0;
  let checks = 0;
  let issues = 0;
  const quote = holdResponse();
  const checking = holdResponse();
  const issuing = holdResponse();
  await page.route("**/v1/mint/quote/fiber", async route => {
    requests++;
    await quote.pending;
    await route.fallback();
  });
  await page.route("**/v1/mint/quote/fiber/*", async route => {
    if (++checks === 1) {
      await checking.pending;
      return route.fulfill({ json: {
        quote: "mint-quote-browser-test", request: "fibt1synthetic-browser-test-invoice",
        state: "UNPAID", amount: 1000, unit: "rusd", expiry: Math.floor(Date.now() / 1000) + 3600,
      } });
    }
    await route.fallback();
  });
  await page.route("**/v1/mint/fiber", async route => {
    issues++;
    await issuing.pending;
    await route.fallback();
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Add cash" }).click();
  const create = page.getByRole("button", { name: "Create Fiber invoice" });
  await create.press("Enter");
  await expect(create).toHaveAttribute("aria-busy", "true");
  await expect(create).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "5.00", exact: true })).toBeDisabled();
  quote.release();
  const check = page.getByRole("button", { name: "Check now" });
  const progress = page.getByRole("status").filter({ hasText: "Checking automatically" });
  await expect(progress).toBeVisible();
  const pending = await progress.elementHandle();
  await check.press("Enter");
  await expect(check).toHaveAttribute("aria-busy", "true");
  await expect(check).toBeDisabled();
  await expect(check).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(progress).toBeVisible();
  checking.release();
  await expect(check).toBeEnabled();
  expect(await pending.evaluate(element => element.isConnected)).toBe(true);
  await expect(page.getByText("Pay from a Fiber wallet")).toBeVisible();
  await page.context().setOffline(true);
  await expect(check).toBeDisabled();
  await expect(progress).toHaveCount(0);
  await expect(page.getByText("Checks paused")).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  expect(checks).toBe(1);
  await page.context().setOffline(false);
  await expect(page.getByRole("heading", { name: "Issuing ecash" })).toBeVisible();
  await expect(page.locator(".qr-panel__code")).toHaveCount(0);
  await expect(check).toBeDisabled();
  await expect(check).not.toHaveAttribute("aria-busy", "true");
  await expect(check).toHaveCSS("opacity", "1");
  await expect(progress).toBeVisible();
  await expect(page.getByRole("button", { name: "Done" })).toHaveCount(0);
  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    await expectNoHorizontalOverflow(page);
  }
  issuing.release();
  await expect(page.getByText("Cash added")).toBeVisible();
  await expect(progress).toHaveCount(0);
  await expect(check).toHaveCount(0);
  expect({ requests, checks, issues }).toEqual({ requests: 1, checks: 2, issues: 1 });
});

test("only a confirmed unpaid reply can redisplay an interrupted invoice", async ({ page }) => {
  await mockCompatibleMint(page);
  let state: "interrupt" | "unpaid" | "paid" = "interrupt";
  await page.route("**/v1/mint/quote/fiber/*", async route => {
    if (state === "interrupt") return route.abort("connectionfailed");
    if (state === "paid") return route.fallback();
    return route.fulfill({ json: {
      quote: "mint-quote-browser-test", request: "fibt1synthetic-browser-test-invoice",
      amount_paid: 0, amount_issued: 0, amount: 1000, unit: "rusd",
      expiry: Math.floor(Date.now() / 1000) + 3600,
    } });
  });
  const attempts = new Set<string>();
  await page.route("**/v1/mint/fiber", route => {
    attempts.add(route.request().postData()!);
    return route.abort("connectionfailed");
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Add cash" }).click();
  await page.getByRole("button", { name: "Create Fiber invoice" }).click();
  const check = page.getByRole("button", { name: "Check now" });
  const invoice = page.locator(".qr-panel__code");
  await check.click();
  await expect(page.getByText("Checking invoice status")).toBeVisible();
  await expect(invoice).toHaveCount(0);
  state = "unpaid";
  await check.click();
  await expect(invoice).toBeVisible();
  await expect(page.getByText("Checking invoice status")).toHaveCount(0);
  state = "paid";
  await check.click();
  await expect(page.getByRole("heading", { name: "Issuing ecash" })).toBeVisible();
  // The fixture advertises NUT-19. The SDK's nine retries can spend
  // 6.5 seconds in backoff alone, all for the same prepared outputs.
  await expect(check).toBeEnabled({ timeout: 10_000 });
  expect(attempts.size).toBe(1);
  state = "unpaid";
  await check.click();
  await expect(check).toBeEnabled();
  await expect(invoice).toHaveCount(0);
  await expect(page.getByText(/Payment received. Waiting for ecash/)).toBeVisible();
  await expect(page.getByText("Cash added")).toHaveCount(0);
  expect(attempts.size).toBe(1);
});

test("paid Fiber quote credits balance only after blind-signature issuance", async ({ page }) => {
  await mockCompatibleMint(page);
  await page.goto("/");
  await expect(page.getByText("Mint compatible")).toBeVisible();
  await page.getByRole("button", { name: "Add cash" }).click();
  await page.getByRole("button", { name: "Create Fiber invoice" }).click();
  await expect(page.getByText("Pay from a Fiber wallet")).toBeVisible();
  await page.getByRole("button", { name: "Check now" }).click();

  await expect(page.getByText("Cash added")).toBeVisible();
  await expect(page.getByText(/balance changed only after the new proofs/i)).toBeVisible();
  await page.getByRole("button", { name: "Done" }).click();
  await expect(page.locator(".balance-receipt__amount strong")).toHaveText("10.00");
});

test("paid cash-out stores NUT-08 change before showing completion", async ({ page }) => {
  const keysetId = await mockCompatibleMint(page);
  await page.addInitScript((activeKeysetId) => {
    const mintUrl = location.origin;
    localStorage.setItem(
      `fibernuts:wallet:v2:${mintUrl}`,
      JSON.stringify({
        version: 2,
        proofs: [{ amount: 256, id: activeKeysetId, secret: "cashout-source", C: `02${"44".repeat(32)}` }],
        operations: [],
      }),
    );
  }, keysetId);

  await page.goto("/");
  await expect(page.getByText("Mint compatible")).toBeVisible();
  await page.getByRole("button", { name: "Cash out" }).click();
  await page.getByLabel("External Fiber invoice").fill("fibt1external-synthetic-invoice");
  await page.getByRole("button", { name: "Review quote" }).click();
  await expect(page.getByText("2.52 RUSD")).toBeVisible();
  await page.getByRole("button", { name: "Confirm cash-out" }).click();

  await expect(page.getByRole("heading", { name: "Cash-out complete" })).toBeVisible();
  await page.getByRole("button", { name: "Done" }).click();
  await expect(page.locator(".balance-receipt__amount strong")).toHaveText("0.04");
});

test("payment review covers proof fees and blocks a repeated single-use request", async ({ page }) => {
  const keysetId = await mockCompatibleMint(page, 1000);
  await page.addInitScript((activeKeysetId) => {
    const mintUrl = location.origin;
    localStorage.setItem(
      `fibernuts:wallet:v2:${mintUrl}`,
      JSON.stringify({
        version: 2,
        proofs: [{ amount: 1024, id: activeKeysetId, secret: "fee-test-proof", C: `02${"33".repeat(32)}` }],
        operations: [],
      }),
    );
  }, keysetId);
  const request = new PaymentRequest(
    undefined,
    "single-use-browser-test",
    1023,
    "rusd",
    [walletUrl],
    "Meetup lunch",
    true,
  ).toEncodedRequest();

  await page.goto("/");
  await expect(page.getByText("Mint compatible")).toBeVisible();
  await page.locator(".desktop-nav").getByRole("button", { name: "Pay" }).click();
  await page.getByLabel("Cashu payment request").fill(request);
  await page.getByRole("button", { name: "Read request" }).click();
  await expect(page.getByRole("heading", { name: "Meetup lunch" })).toBeVisible();
  await expect(page.getByText("0.01 RUSD")).toBeVisible();
  await expect(page.getByText("10.24 RUSD")).toBeVisible();
  await page.getByRole("button", { name: "Pay 10.23 RUSD" }).click();
  await expect(page.getByText("Awaiting claim")).toBeVisible();

  await page.getByRole("button", { name: "New payment" }).click();
  await page.getByLabel("Cashu payment request").fill(request);
  await page.getByRole("button", { name: "Read request" }).click();
  await expect(page.getByText(/single-use request already has a payment operation/i)).toBeVisible();
});

test("a returned token with the wrong net amount is rejected before swap", async ({ page }) => {
  const keysetId = await mockCompatibleMint(page);
  const mintUrl = walletUrl;
  const point = `02${"79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"}`;
  const token = getEncodedToken({
    mint: mintUrl,
    unit: "rusd",
    proofs: [
      { amount: Amount.from(256), id: keysetId, secret: "underpayment-one", C: point },
      { amount: Amount.from(128), id: keysetId, secret: "underpayment-two", C: point },
    ],
  });
  let swapRequests = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/v1/swap") swapRequests += 1;
  });

  await page.goto("/");
  await expect(page.getByText("Mint compatible")).toBeVisible();
  await page.locator(".desktop-nav").getByRole("button", { name: "Request" }).click();
  await page.getByRole("button", { name: "Create request" }).click();
  await page.getByLabel("Cashu token").fill(token);
  await page.getByRole("button", { name: "Secure payment" }).click();

  await expect(page.getByText("Payment not accepted")).toBeVisible();
  await expect(page.getByText(/open request requires 500/i)).toBeVisible();
  expect(swapRequests).toBe(0);
});

test("a spent outgoing token shows a terminal claim instead of an unfinished preparation", async ({ page }) => {
  const keysetId = await mockCompatibleMint(page, 0, "SPENT");
  await page.addInitScript((activeKeysetId) => {
    const mintUrl = location.origin;
    localStorage.setItem(
      `fibernuts:wallet:v2:${mintUrl}`,
      JSON.stringify({
        version: 2,
        proofs: [{ amount: 1024, id: activeKeysetId, secret: "claimed-token-source", C: `02${"33".repeat(32)}` }],
        operations: [],
      }),
    );
  }, keysetId);
  const request = new PaymentRequest(
    undefined,
    "spent-token-browser-test",
    1024,
    "rusd",
    [walletUrl],
    "Claimed payment",
    true,
  ).toEncodedRequest();

  await page.goto("/");
  await expect(page.getByText("Mint compatible")).toBeVisible();
  await page.locator(".desktop-nav").getByRole("button", { name: "Pay" }).click();
  await page.getByLabel("Cashu payment request").fill(request);
  await page.getByRole("button", { name: "Read request" }).click();
  await page.getByRole("button", { name: "Pay 10.24 RUSD" }).click();
  await expect(page.getByText("Awaiting claim")).toBeVisible();

  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByText("Token spent")).toBeVisible();
  await expect(page.getByRole("heading", { name: "The mint reports every proof spent" })).toBeVisible();
  await expect(page.getByText(/does not identify who claimed/i)).toBeVisible();
  await expect(page.getByText(/bearer token is not ready/i)).toHaveCount(0);
});

test("an already-spent returned token is terminal without attempting a swap", async ({ page }) => {
  const keysetId = await mockCompatibleMint(page, 0, "SPENT");
  const mintUrl = walletUrl;
  const point = `02${"79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"}`;
  const token = getEncodedToken({
    mint: mintUrl,
    unit: "rusd",
    proofs: [256, 128, 64, 32, 16, 4].map((amount, index) => ({
      amount: Amount.from(amount),
      id: keysetId,
      secret: `spent-payment-${index}`,
      C: point,
    })),
  });
  let swapRequests = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/v1/swap") swapRequests += 1;
  });

  await page.goto("/");
  await expect(page.getByText("Mint compatible")).toBeVisible();
  await page.locator(".desktop-nav").getByRole("button", { name: "Request" }).click();
  await page.getByRole("button", { name: "Create request" }).click();
  await page.getByLabel("Cashu token").fill(token);
  await page.getByRole("button", { name: "Secure payment" }).click();

  await expect(page.getByText("Payment not accepted")).toBeVisible();
  await expect(page.getByText(/bearer proofs were already spent/i)).toBeVisible();
  expect(swapRequests).toBe(0);
});

test("an incoming token with an unknown keyset fails before network mutation", async ({ page }) => {
  await mockCompatibleMint(page);
  const mintUrl = walletUrl;
  const mintPoint = `02${"c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5"}`;
  const unknownKeysetId = deriveKeysetId({ "512": mintPoint }, { unit: "rusd" });
  const token = getEncodedToken({
    mint: mintUrl,
    unit: "rusd",
    proofs: [{ amount: Amount.from(512), id: unknownKeysetId, secret: "unknown-keyset-payment", C: mintPoint }],
  });
  let stateRequests = 0;
  let swapRequests = 0;
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path === "/v1/checkstate") stateRequests += 1;
    if (path === "/v1/swap") swapRequests += 1;
  });

  await page.goto("/");
  await expect(page.getByText("Mint compatible")).toBeVisible();
  await page.locator(".desktop-nav").getByRole("button", { name: "Request" }).click();
  await page.getByRole("button", { name: "Create request" }).click();
  await page.getByLabel("Cashu token").fill(token);
  await page.getByRole("button", { name: "Secure payment" }).click();

  await expect(page.getByText(/keyset ID.*known keysets/i)).toBeVisible();
  await expect(page.getByText("Payment not accepted")).toBeVisible();
  expect(stateRequests).toBe(0);
  expect(swapRequests).toBe(0);
  const stored = await page.evaluate(() => {
    const snapshot = JSON.parse(localStorage.getItem(`fibernuts:wallet:v2:${location.origin}`) ?? "{}");
    return snapshot.operations[0];
  });
  expect(stored.state).toBe("rejected");
  expect(stored.token).toBe(token);
});

test("incoming value reaches the balance only after fresh proofs are returned", async ({ page }) => {
  const keysetId = await mockCompatibleMint(page);
  const mintUrl = walletUrl;
  const point = `02${"79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"}`;
  const amounts = [256, 128, 64, 32, 16, 4];
  const token = getEncodedToken({
    mint: mintUrl,
    unit: "rusd",
    proofs: amounts.map((amount, index) => ({
      amount: Amount.from(amount),
      id: keysetId,
      secret: `settlement-proof-${index}`,
      C: point,
    })),
  });
  const checking = holdResponse();
  const swapping = holdResponse();
  await page.route("**/v1/checkstate", async route => {
    await checking.pending;
    await route.fallback();
  });
  await page.route("**/v1/swap", async route => {
    await swapping.pending;
    await route.fallback();
  });
  let swapRequests = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/v1/swap") swapRequests += 1;
  });

  await page.goto("/");
  await expect(page.getByText("Mint compatible")).toBeVisible();
  await page.locator(".desktop-nav").getByRole("button", { name: "Request" }).click();
  await page.getByRole("button", { name: "Create request" }).click();
  await page.getByLabel("Cashu token").fill(token);
  await page.getByRole("button", { name: "Secure payment" }).click();

  await expect(page.getByRole("heading", { name: "Checking the token" })).toBeVisible();
  checking.release();
  const progress = page.getByRole("heading", { name: "Swapping for fresh proofs" });
  await expect(progress).toBeVisible();
  await expect(page.getByText("Payment settled")).toHaveCount(0);
  await page.locator(".desktop-nav").getByRole("button", { name: "Home" }).click();
  await expect(page.locator(".balance-receipt__amount strong")).toHaveText("0.00");
  await page.locator(".desktop-nav").getByRole("button", { name: "Request" }).click();
  await expect(progress).toBeVisible();
  await expect(page.getByRole("button", { name: "Secure payment" })).toHaveCount(0);
  await page.context().setOffline(true);
  await expect(page.getByText("Checks paused")).toBeVisible();
  await expect(progress).toHaveCount(0);
  await page.context().setOffline(false);
  await expect(progress).toBeVisible();
  swapping.release();
  await expect(page.getByText("Payment settled")).toBeVisible();
  await expect(progress).toHaveCount(0);
  expect(swapRequests).toBe(1);
  await page.getByRole("button", { name: "Done" }).click();
  await expect(page.locator(".balance-receipt__amount strong")).toHaveText("5.00");
});

test("primary navigation is keyboard operable", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/");
  const requestButton = page.locator(".mobile-nav").getByRole("button", { name: "Request" });
  await requestButton.focus();
  await expect(requestButton).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Ask for a specific payment" })).toBeVisible();
});

test("camera denial leaves the paste fallback available", async ({ page }) => {
  await page.addInitScript(() => {
    if (!navigator.mediaDevices) return;
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
      configurable: true,
      value: async () => { throw new DOMException("Camera denied for test", "NotAllowedError"); },
    });
  });
  await page.goto("/");
  await page.locator(".desktop-nav").getByRole("button", { name: "Pay" }).click();
  await page.getByRole("button", { name: "Start camera" }).click();

  await expect(page.getByText("Camera unavailable")).toBeVisible();
  await expect(page.getByLabel("Cashu payment request")).toBeVisible();
});

test("persisted unresolved payment is recoverable without exposing its token", async ({ page }) => {
  await page.addInitScript(() => {
    const mintUrl = location.origin;
    localStorage.setItem(
      `fibernuts:wallet:v2:${mintUrl}`,
      JSON.stringify({
        version: 2,
        proofs: [],
        operations: [
          {
            id: "send-demo",
            kind: "send",
            state: "awaiting_acceptance",
            amount: 250,
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_000_000,
            mintUrl,
            unit: "rusd",
            note: "Coffee at the meetup",
            token: "cashuBthis-is-sensitive-demo-data",
          },
        ],
      }),
    );
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/");
  await page.locator(".desktop-nav").getByRole("button", { name: "Activity" }).click();
  await page.getByRole("button", { name: /Coffee at the meetup/i }).click();
  await expect(page.getByText("Bearer token", { exact: true })).toBeVisible();
  await expect(page.getByText("cashuBthis-is-sensitive-demo-data")).toHaveCount(0);
  await page.getByRole("button", { name: "Reveal" }).click();
  await expect(page.getByText("cashuBthis-is-sensitive-demo-data")).toBeVisible();
  await expect(page.getByRole("button", { name: /Reclaim if unspent/i })).toBeDisabled();
  await expectNoHorizontalOverflow(page);
});

test("an unclaimed incoming token requires confirmation before local removal", async ({ page }) => {
  await page.addInitScript(() => {
    const mintUrl = location.origin;
    localStorage.setItem(
      `fibernuts:wallet:v2:${mintUrl}`,
      JSON.stringify({
        version: 2,
        proofs: [],
        operations: [
          {
            id: "receive-recovery-demo",
            kind: "receive",
            state: "recoverable",
            amount: 250,
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_000_000,
            mintUrl,
            unit: "rusd",
            note: "Meetup coffee",
            token: "cashuBsynthetic-incoming-bearer-token",
            error: "The mint is unavailable. The token remains stored.",
          },
        ],
      }),
    );
  });

  await page.goto("/");
  await page.locator(".desktop-nav").getByRole("button", { name: "Activity" }).click();
  await page.getByRole("button", { name: /Meetup coffee/i }).click();
  await page.getByRole("button", { name: "Remove from this device" }).click();
  await expect(page.getByText("Remove this bearer token?")).toBeVisible();
  await expect(page.getByText(/may be permanently lost/i)).toBeVisible();
  await page.getByRole("button", { name: "Remove token" }).click();

  await expect(page.getByText(/locally stored bearer token was explicitly removed/i)).toBeVisible();
  await expect(page.getByText("Bearer token", { exact: true })).toHaveCount(0);
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem(`fibernuts:wallet:v2:${location.origin}`) ?? "{}"));
  expect(stored.operations[0].state).toBe("discarded");
  expect(stored.operations[0].token).toBeUndefined();
});

test("an interrupted cash-out preserves provenance and reserved value across reload", async ({ page }, testInfo) => {
  const keysetId = await mockCompatibleMint(page, 0, "UNSPENT", {
    meltExecution: "abort",
    meltStatus: "PENDING",
    meltStatusDelayMs: 250,
  });
  const quote = holdResponse();
  const melt = holdResponse();
  let submissions = 0;
  await page.route("**/v1/melt/quote/fiber", async route => {
    await quote.pending;
    await route.fallback();
  });
  await page.route("**/v1/melt/fiber", async route => {
    submissions++;
    await melt.pending;
    await route.fallback();
  });
  await page.addInitScript((activeKeysetId) => {
    const mintUrl = location.origin;
    const key = `fibernuts:wallet:v2:${mintUrl}`;
    if (localStorage.getItem(key)) return;
    localStorage.setItem(
      key,
      JSON.stringify({
        version: 2,
        unit: "rusd",
        proofs: [{ amount: 256, id: activeKeysetId, secret: "interrupted-cashout-source", C: `02${"66".repeat(32)}` }],
        operations: [],
      }),
    );
  }, keysetId);

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/");
  await expect(page.getByText("Mint compatible")).toBeVisible();
  await page.getByRole("button", { name: "Cash out" }).click();
  await page.getByLabel("External Fiber invoice").fill("fibt1external-synthetic-invoice");
  await page.getByRole("button", { name: "Review quote" }).click();
  await expect(page.getByLabel("External Fiber invoice")).toBeDisabled();
  await expect(page.getByRole("button", { name: "Start camera" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Review quote" })).toHaveAttribute("aria-busy", "true");
  quote.release();
  await expect(page.getByText("Cash-out settlement")).toBeVisible();
  await expect(page.getByText(`0x${"11".repeat(32)}`)).toBeVisible();
  await page.getByRole("button", { name: "Confirm cash-out" }).click();
  await expect(page.getByText("Waiting for the mint", { exact: true })).toBeVisible();
  await expect(page.locator(".progress-step--active strong")).toHaveText(["Mint request"]);
  await expect(page.getByRole("button", { name: "Confirm cash-out" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Check status" })).toBeDisabled();
  await expect(page.getByText("Checking automatically")).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect.poll(() => submissions).toBe(1);
  melt.release();
  await expect(page.getByText("Status unknown")).toBeVisible();
  await expect(page.locator(".progress-step--active strong")).toHaveText(["Mint request"]);
  await expect(page.getByText(/reserved proofs remain stored/i)).toBeVisible();
  await expect(page.getByText("Checking automatically")).toBeVisible();
  await expect(page.getByRole("button", { name: "Done" })).toHaveCount(0);
  await page.getByRole("button", { name: "Return to wallet" }).click();
  await page.locator(".desktop-nav").getByRole("button", { name: "Activity" }).click();
  await page.getByRole("button", { name: /Cash out/i }).click();
  await expect(page.getByText("Status unknown - recoverable")).toBeVisible();
  await expect(page.getByText(/selected proofs remain reserved and excluded/i)).toBeVisible();
  await expect(page.getByText("Reserved proof value")).toBeVisible();
  await expect(page.getByText("2.56 RUSD")).toBeVisible();
  await expect(page.getByText("Source: Operator configuration").first()).toBeVisible();

  await page.reload();
  await page.locator(".desktop-nav").getByRole("button", { name: "Activity" }).click();
  await page.getByRole("button", { name: /Cash out/i }).click();
  await expect(page.getByText("Payment pending")).toBeVisible();
  await expect(page.getByText(/selected proofs remain reserved and excluded/i)).toBeVisible();

  const screenshotCanaries = await page.evaluate(() => {
    const stored = JSON.parse(localStorage.getItem(`fibernuts:wallet:v2:${location.origin}`) ?? "{}");
    const operation = stored.operations?.[0] ?? {};
    return [
      ...(stored.proofs ?? []).flatMap((proof: { secret?: string; C?: string }) => [proof.secret, proof.C]),
      operation.id,
      operation.invoice,
      operation.quote?.quote,
      operation.quote?.request,
      ...(operation.reservedProofs ?? []).flatMap((proof: { secret?: string; C?: string }) => [proof.secret, proof.C]),
      ...(operation.outputData ?? []).flatMap((output: { secret?: string; blindingFactor?: string }) => [output.secret, output.blindingFactor]),
    ].filter((value): value is string => typeof value === "string");
  });

  for (const viewport of viewports) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await expectNoHorizontalOverflow(page);
    await expect(page.getByText("Checking automatically")).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole("button", { name: "Check status" })).toBeInViewport({ ratio: 1 });
    await expectPublicCaptureSafe(page, screenshotCanaries);
    await page.screenshot({ path: testInfo.outputPath(`cashout-recovery-${viewport.name}.png`), fullPage: true });
  }

  const checkButton = page.getByRole("button", { name: "Check status" });
  await expect(checkButton).toBeEnabled();
  let statusRequests = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/v1/melt/quote/fiber/melt-quote-browser-test") statusRequests += 1;
  });
  await checkButton.evaluate((button) => {
    if (!(button instanceof HTMLButtonElement)) throw new Error("Expected a status button");
    button.click();
    button.click();
  });
  await expect(checkButton).toBeDisabled();
  await expect(checkButton).toHaveAttribute("aria-busy", "true");
  await expect(page.getByText("Checking automatically")).toBeVisible();
  await expect.poll(() => statusRequests).toBe(1);
  await expect(checkButton).toBeEnabled();
  await expect(page.getByText("Checking automatically")).toBeVisible();
  await checkButton.focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => statusRequests).toBe(2);
  expect(submissions).toBe(1);
});

test("pending outgoing proofs stay non-spendable after reload", async ({ page }) => {
  const keysetId = await mockCompatibleMint(page, 0, "PENDING");
  const automatic = holdResponse();
  await page.route("**/v1/checkstate", async route => {
    await automatic.pending;
    await route.fallback();
  });
  const mintUrl = walletUrl;
  const point = `02${"79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"}`;
  const token = getEncodedToken({
    mint: mintUrl,
    unit: "rusd",
    proofs: [{ amount: Amount.from(256), id: keysetId, secret: "pending-outgoing-proof", C: point }],
  });
  await page.addInitScript(({ outgoingToken }) => {
    const activeMint = location.origin;
    localStorage.setItem(
      `fibernuts:wallet:v2:${activeMint}`,
      JSON.stringify({
        version: 2,
        unit: "rusd",
        proofs: [],
        operations: [{
          id: "pending-outgoing",
          kind: "send",
          state: "awaiting_acceptance",
          amount: 256,
          fee: 0,
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
          mintUrl: activeMint,
          unit: "rusd",
          token: outgoingToken,
        }],
      }),
    );
  }, { outgoingToken: token });

  await page.goto("/");
  await expect(page.getByText("Mint compatible")).toBeVisible();
  await page.locator(".desktop-nav").getByRole("button", { name: "Activity" }).click();
  await page.getByRole("button", { name: /Send payment/i }).click();
  await expect(page.getByText("Checking automatically")).toBeVisible();
  await expect(page.getByRole("button", { name: "Check status" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Reclaim if unspent" })).toBeDisabled();
  await expect(page.locator("button[aria-busy=true]")).toHaveCount(0);
  automatic.release();
  await expect(page.getByText("Claim in progress")).toBeVisible();
  await expect(page.getByText(/token value is not spendable and cannot be safely reclaimed/i)).toBeVisible();
  await expect(page.getByRole("button", { name: "Reclaim if unspent" })).toHaveCount(0);

  await page.reload();
  await page.locator(".desktop-nav").getByRole("button", { name: "Activity" }).click();
  await page.getByRole("button", { name: /Send payment/i }).click();
  await expect(page.getByText("Claim in progress")).toBeVisible();
  const storedState = await page.evaluate(() => {
    const stored = JSON.parse(localStorage.getItem(`fibernuts:wallet:v2:${location.origin}`) ?? "{}");
    return stored.operations[0].state;
  });
  expect(storedState).toBe("acceptance_pending");
});

test("stored value stays bound to its original unit when mint metadata changes", async ({ page }) => {
  const keysetId = await mockCompatibleMint(page);
  await page.addInitScript(({ activeKeysetId }) => {
    const mintUrl = location.origin;
    localStorage.setItem(
      `fibernuts:wallet:v2:${mintUrl}`,
      JSON.stringify({
        version: 2,
        unit: "sat",
        proofs: [{ amount: 100, id: activeKeysetId, secret: "unit-bound-proof", C: `02${"55".repeat(32)}` }],
        operations: [],
      }),
    );
  }, { activeKeysetId: keysetId });

  await page.goto("/");
  await expect(page.getByText("This mint is not compatible")).toBeVisible();
  await expect(page.getByText(/stored wallet value is bound to SAT/i)).toBeVisible();
  await expect(page.locator(".balance-receipt__amount")).toContainText("SAT");
  await expect(page.getByRole("button", { name: "Cash out" })).toBeDisabled();
});

test.describe("optional SUSD mint", () => {
  test.use({ baseURL: walletWithSusdUrl });

  async function mockIssuers(page: Page, options: MockMintOptions = {}) {
    await mockCompatibleMint(page, 0, "UNSPENT", { issuer: walletWithSusdUrl });
    return mockCompatibleMint(page, 0, "UNSPENT", { issuer: susdMintUrl, unit: "susd", ...options });
  }

  const choose = (page: Page, name: "RUSD" | "SUSD") =>
    page.getByRole("group", { name: "Choose a mint" }).getByRole("button", { name: new RegExp(name) });

  test("respects the selected mint's add-cash range before asking for an invoice", async ({ page }) => {
    await mockIssuers(page);
    let quotes = 0;
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().endsWith("/v1/mint/quote/fiber")) quotes++;
    });
    await page.goto("/");
    await choose(page, "SUSD").click();
    await page.getByRole("button", { name: "Add cash" }).click();
    await expect(page.getByText("This mint accepts 0.01 to 5.00 SUSD per invoice.")).toBeVisible();
    await page.getByLabel("Amount to add").fill("5.01");
    await page.getByRole("button", { name: "Create Fiber invoice" }).click();
    await expect(page.getByText("Enter an amount from 0.01 to 5.00 SUSD.")).toBeVisible();
    expect(quotes).toBe(0);
    await page.getByRole("button", { name: "1.00", exact: true }).click();
    await page.getByRole("button", { name: "Create Fiber invoice" }).click();
    await expect(page.getByText("Pay from a Fiber wallet")).toBeVisible();
    expect(quotes).toBe(1);
  });

  for (const viewport of viewports) {
    test(`keyboard switching keeps the issuer and script visible on ${viewport.name}`, async ({ page }, testInfo) => {
      await page.setViewportSize(viewport);
      await mockIssuers(page);
      let susdRequests = 0;
      page.on("request", (request) => { if (request.url().startsWith(susdMintUrl)) susdRequests++; });
      await page.goto("/");
      await expect(choose(page, "RUSD")).toHaveAttribute("aria-pressed", "true");
      await expect(page.getByRole("button", { name: "Add cash" })).toBeEnabled();
      expect(susdRequests).toBe(0);
      await choose(page, "RUSD").focus();
      await page.keyboard.press("Tab");
      await expect(choose(page, "SUSD")).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(choose(page, "SUSD")).toHaveAttribute("aria-pressed", "true");
      await expect(page).toHaveTitle(/SUSD on Pudge testnet/);
      await expect(page.locator(".network-tape")).toContainText("Pudge Testnet");
      await expect(page.locator(".balance-receipt")).toContainText("Sapa Test Mint");
      await expect(page.getByText(/no mainnet value/)).toBeVisible();
      await expectNoHorizontalOverflow(page);
      await page.screenshot({ path: testInfo.outputPath(`susd-${viewport.name}.png`) });
      await page.getByRole("button", { name: "Mint details" }).click();
      await expect(page.locator(".settlement-script")).toContainText("0x6ff0537e5c2510e58ecf8c82766d42e8ff281c993a90189b85178ba6ee19cdc000000000");
      await expect(page.locator(".settlement-facts")).toContainText(susdMintUrl);
      await expectNoHorizontalOverflow(page);
      await page.reload();
      await expect(choose(page, "SUSD")).toHaveAttribute("aria-pressed", "true");
      await choose(page, "RUSD").press("Space");
      await expect(page.locator(".balance-receipt")).toContainText("CKB Meetup Test Mint");
      await page.getByRole("button", { name: "Mint details" }).click();
      await expect(page.locator(".settlement-script")).toContainText("22".repeat(32));
      await expect(page.locator(".settlement-facts")).not.toContainText("Pudge");
    });
  }

  test("independent settlement, requests and recovery survive switching and reload", async ({ page }) => {
    await mockIssuers(page);
    await page.goto("/");
    const balance = page.locator(".balance-receipt__amount");
    for (const unit of ["RUSD", "SUSD"] as const) {
      await choose(page, unit).click();
      await expect(balance).toContainText("0.00");
      await expect(balance).toContainText(unit);
      await page.getByRole("button", { name: "Add cash" }).click();
      await page.getByRole("button", { name: "Create Fiber invoice" }).click();
      await expect(page.getByText("Pay from a Fiber wallet")).toBeVisible();
      await expect(page.getByRole("link", { name: "Open Sapa USD hub" })).toHaveCount(0);
      if (unit === "SUSD") {
        await page.locator(".desktop-nav").getByRole("button", { name: "Home" }).click();
        await choose(page, "RUSD").click();
        await expect(balance).toContainText("10.00");
        await choose(page, "SUSD").click();
        await page.reload();
      } else {
        await page.getByRole("button", { name: "Check now" }).click();
        await expect(page.getByText("Cash added")).toBeVisible();
        await page.getByRole("button", { name: "Done" }).click();
      }
      await expect(balance).toContainText(unit === "SUSD" ? "1.00" : "10.00");
      await page.locator(".desktop-nav").getByRole("button", { name: "Request" }).click();
      await page.getByLabel("What is it for?").fill(`Synthetic ${unit} request`);
      await page.getByRole("button", { name: "Create request" }).click();
      await expect(page.locator(".request-ticket")).toContainText(`Synthetic ${unit} request`);
      await page.locator(".desktop-nav").getByRole("button", { name: "Home" }).click();
    }
    await page.reload();
    await expect(balance).toContainText("1.00");
    await choose(page, "RUSD").click();
    await expect(balance).toContainText("10.00");
    await page.locator(".desktop-nav").getByRole("button", { name: "Request" }).click();
    await expect(page.locator(".request-ticket")).toContainText("Synthetic RUSD request");
    const identities = await page.evaluate((second) => [location.origin, second].map((url) => {
      const snapshot = JSON.parse(localStorage.getItem(`fibernuts:wallet:v2:${url}`) ?? "{}");
      const [operation] = snapshot.operations;
      return [snapshot.unit, snapshot.openRequest.unit, snapshot.openRequest.mints, operation.mintUrl, operation.state,
        operation.context.unit.value, operation.context.network.value, operation.context.assetTypeScript.value.args.length];
    }), susdMintUrl);
    expect(identities).toEqual([
      ["rusd", "rusd", [walletWithSusdUrl], walletWithSusdUrl, "settled", "RUSD", "CKB Testnet / Fiber", 66],
      ["susd", "susd", [susdMintUrl], susdMintUrl, "settled", "SUSD", "Pudge Testnet / Fiber", 74],
    ]);
  });

  test("an offline SUSD issuer stays labeled and isolated from RUSD", async ({ page }) => {
    await mockCompatibleMint(page, 0, "UNSPENT", { issuer: walletWithSusdUrl });
    await page.goto("/");
    await choose(page, "SUSD").click();
    await expect(page.getByText("Cannot reach the mint")).toBeVisible();
    await expect(page.locator(".balance-receipt__amount")).toContainText("SUSD");
    await expect(page.getByRole("button", { name: "Add cash" })).toBeDisabled();
    await page.reload();
    await expect(page.getByText("Cannot reach the mint")).toBeVisible();
    await expect(page.locator(".network-tape")).toContainText("Pudge Testnet");
    await choose(page, "RUSD").click();
    await expect(page.getByRole("button", { name: "Add cash" })).toBeEnabled();
  });

  test("lost cash-out response keeps the paid invoice until exact SUSD change can be restored", async ({ page }) => {
    let complete = false;
    const keysetId = await mockIssuers(page, {
      meltExecution: "abort", meltStatus: "PAID", restoreChange: () => complete ? [4, 1] : [1],
    });
    const payments: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().endsWith("/v1/melt/fiber")) {
        payments.push(new URL(request.url()).origin);
      }
    });
    await page.addInitScript(({ issuer, keysetId }) => {
      const key = `fibernuts:wallet:v2:${issuer}`;
      if (localStorage.getItem(key)) return;
      localStorage.setItem(key, JSON.stringify({
        version: 2, unit: "susd", operations: [],
        proofs: [{ amount: 256, id: keysetId, secret: "synthetic-susd-input", C: `02${"66".repeat(32)}` }],
      }));
    }, { issuer: susdMintUrl, keysetId });
    const result = () => page.evaluate((url) => {
      const stored = JSON.parse(localStorage.getItem(`fibernuts:wallet:v2:${url}`) ?? "{}");
      const op = stored.operations?.[0];
      return [op?.state, op?.quote.state, Boolean(op?.reservedProofs?.length), Boolean(op?.outputData?.length)];
    }, susdMintUrl);
    await page.goto("/");
    await choose(page, "SUSD").click();
    await page.getByRole("button", { name: "Cash out" }).click();
    await page.getByLabel("External Fiber invoice").fill("fibt1external-synthetic-invoice");
    await page.getByRole("button", { name: "Review quote" }).click();
    await page.getByRole("button", { name: "Confirm cash-out" }).click();
    await expect(page.getByText("Status unknown")).toBeVisible();
    await page.reload();
    await expect.poll(result).toEqual(["pending", "PAID", true, true]);
    await expect(page.locator(".balance-receipt__amount")).toContainText("0.00");
    await page.locator(".desktop-nav").getByRole("button", { name: "Activity" }).click();
    await page.getByRole("button", { name: /Cash out/i }).click();
    await expect(page.getByText("Invoice paid, change pending")).toBeVisible();
    complete = true;
    await page.reload();
    await expect.poll(result).toEqual(["paid", "PAID", false, false]);
    await expect(page.locator(".balance-receipt__amount")).toContainText("0.05");
    await choose(page, "RUSD").click();
    await expect(page.locator(".balance-receipt__amount")).toContainText("0.00");
    await choose(page, "SUSD").click();
    await page.reload();
    await expect(page.locator(".balance-receipt__amount")).toContainText("0.05");
    expect(payments).toEqual([susdMintUrl]);
  });

  test("automatic invoice checks keep the mint selector and its hint stable", async ({ page }) => {
    await mockIssuers(page);
    const gate = holdResponse();
    await page.route("**/v1/mint/quote/fiber/*", async route => {
      await gate.pending;
      await route.fallback();
    });
    await page.goto("/");
    await page.getByRole("button", { name: "Add cash" }).click();
    await page.getByRole("button", { name: "Create Fiber invoice" }).click();
    await expect(page.getByText("Pay from a Fiber wallet")).toBeVisible();
    await page.getByRole("button", { name: "Return to wallet" }).click();
    const other = choose(page, "SUSD");
    await other.focus();
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(other).toBeDisabled();
    await expect(other).toBeFocused();
    await expect(other).toHaveCSS("border-style", "dashed");
    await expect(choose(page, "RUSD")).not.toHaveCSS("background-color", await other.evaluate(el => getComputedStyle(el).backgroundColor));
    await expect(page.getByText(/Each mint has its own balance/)).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(choose(page, "RUSD")).toHaveAttribute("aria-pressed", "true");
    gate.release();
    await expect(other).toBeEnabled();
    await expect(other).toHaveCSS("border-style", "solid");
    await expect(other).toBeFocused();
  });

  test("switching waits for a pending quote and never stores it at the other issuer", async ({ page }) => {
    await mockIssuers(page, { mintAmount: 125 });
    let requests = 0;
    let finish!: () => void;
    const reply = new Promise<void>((resolve) => { finish = resolve; });
    await page.route(`${susdMintUrl}/v1/mint/quote/fiber`, async (route) => {
      requests++;
      await reply;
      await route.fallback();
    });
    await page.goto("/");
    await choose(page, "SUSD").click();
    await page.getByRole("button", { name: "Add cash" }).click();
    const request = page.waitForRequest(`${susdMintUrl}/v1/mint/quote/fiber`);
    await page.getByLabel("Amount to add").fill("1.25");
    const create = page.getByRole("button", { name: "Create Fiber invoice" });
    await create.evaluate(button => {
      const form = button.closest("form")!;
      form.requestSubmit();
      form.requestSubmit();
    });
    await request;
    await expect(create).toHaveAttribute("aria-busy", "true");
    await page.locator(".desktop-nav").getByRole("button", { name: "Home" }).click();
    await expect(choose(page, "RUSD")).toBeDisabled();
    await expect(page.getByText(/finish the current operation/i)).toBeVisible();
    await page.getByRole("button", { name: "Add cash" }).click();
    await expect(create).toHaveAttribute("aria-busy", "true");
    await expect(create).toBeDisabled();
    await expect(page.getByLabel("Amount to add")).toHaveValue("1.25");
    finish();
    await expect(page.getByRole("heading", { name: "Pay from a Fiber wallet" })).toBeVisible();
    await expect(page.locator(".invoice-ticket__amount strong")).toHaveText("1.25");
    expect(requests).toBe(1);
    await page.getByRole("button", { name: "Return to wallet" }).click();
    await choose(page, "RUSD").click();
    await expect(page.locator(".balance-receipt")).toContainText("CKB Meetup Test Mint");
    const counts = await page.evaluate((other) => [location.origin, other].map((url) => {
      const stored = JSON.parse(localStorage.getItem(`fibernuts:wallet:v2:${url}`) ?? "{}");
      return stored.operations.length;
    }), susdMintUrl);
    expect(counts).toEqual([0, 1]);
  });

  test("unbound legacy proofs from the wrong keyset are preserved without an SUSD valuation", async ({ page }) => {
    await mockIssuers(page);
    await page.addInitScript((url) => {
      localStorage.setItem(`fibernuts:wallet:v2:${url}`, JSON.stringify({
        version: 2,
        proofs: [{ amount: 256, id: "00ffffffffffffff", secret: "synthetic", C: `02${"44".repeat(32)}` }],
        operations: [],
      }));
    }, susdMintUrl);
    await page.goto("/");
    await choose(page, "SUSD").click();
    await expect(page.getByText("This mint is not compatible")).toBeVisible();
    await expect(page.locator(".balance-receipt__amount strong")).toHaveText("—");
    await expect(page.getByRole("button", { name: "Cash out" })).toBeDisabled();
    const result = await page.evaluate((url) => {
      const stored = JSON.parse(localStorage.getItem(`fibernuts:wallet:v2:${url}`) ?? "{}");
      return [stored.proofs.length, Boolean(stored.unit)];
    }, susdMintUrl);
    expect(result).toEqual([1, false]);
  });

  for (const options of [{ unit: "rusd" }, { unit: "susd", otherActiveUnit: true }] as const) {
    test(`rejects ${options.unit === "rusd" ? "RUSD" : "mixed"} active keysets on a declared SUSD mint`, async ({ page }) => {
      await mockIssuers(page, options);
      await page.goto("/");
      await choose(page, "SUSD").click();
      await expect(page.getByText("This mint is not compatible")).toBeVisible();
      await expect(page.getByRole("button", { name: "Add cash" })).toBeDisabled();
      expect(await page.evaluate((url) => localStorage.getItem(`fibernuts:wallet:v2:${url}`) === null, susdMintUrl)).toBe(true);
    });
  }

  test("refuses RUSD quotes and requests at the SUSD mint before touching proofs", async ({ page }) => {
    await mockIssuers(page, { quoteUnit: "rusd" });
    await page.goto("/");
    await choose(page, "SUSD").click();
    await page.getByRole("button", { name: "Add cash" }).click();
    await page.getByRole("button", { name: "Create Fiber invoice" }).click();
    await expect(page.getByText(/different amount or unit/)).toBeVisible();
    await page.locator(".desktop-nav").getByRole("button", { name: "Pay" }).click();
    const request = new PaymentRequest(undefined, "synthetic-susd", 1, "rusd", [susdMintUrl], "Wrong unit", true);
    await page.getByLabel("Cashu payment request").fill(request.toEncodedRequest());
    await page.getByRole("button", { name: "Read request" }).click();
    await expect(page.getByText(/denominated in RUSD/)).toBeVisible();
    const counts = await page.evaluate((url) => {
      const value = JSON.parse(localStorage.getItem(`fibernuts:wallet:v2:${url}`) ?? "{}");
      return [value.unit, value.operations.length, value.proofs.length];
    }, susdMintUrl);
    expect(counts).toEqual(["susd", 0, 0]);
  });

  test("tokens for another issuer or unit never reach the SUSD mint", async ({ page }) => {
    const id = await mockIssuers(page);
    const mutations: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST") mutations.push(new URL(request.url()).pathname);
    });
    await page.goto("/");
    await choose(page, "SUSD").click();
    await expect(page.getByText("Mint compatible")).toBeVisible();
    await page.locator(".desktop-nav").getByRole("button", { name: "Request" }).click();
    await page.getByRole("button", { name: "Create request" }).click();
    for (const [mint, unit, message] of [
      [walletWithSusdUrl, "susd", /not the active mint/],
      [susdMintUrl, "rusd", /denominated in RUSD/],
    ] as const) {
      const token = getEncodedToken({
        mint, unit,
        proofs: [{
          id, amount: Amount.from(1), secret: "synthetic-mismatch",
          C: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
        }],
      });
      await page.getByLabel("Cashu token").fill(token);
      await page.getByRole("button", { name: "Secure payment" }).click();
      await expect(page.getByText(message)).toBeVisible();
    }
    expect(mutations).toEqual([]);
    expect(await page.evaluate((url) => {
      const stored = JSON.parse(localStorage.getItem(`fibernuts:wallet:v2:${url}`) ?? "{}");
      return [stored.operations.length, stored.proofs.length, stored.openRequest.unit];
    }, susdMintUrl)).toEqual([0, 0, "susd"]);
  });
});
