import { createBlindSignature, getPubKeyFromPrivKey, pointFromHex } from "@cashu/cashu-ts";
import { ccc } from "@ckb-ccc/ccc";
import { expect } from "@playwright/test";
import { syntheticChannel } from "./synthetic.mjs";
import { watchAction } from "./action.mjs";

// Synthetic peer and mint. No unmocked issuer RPC or public funding.
export function simulatedPayments(wallet, refund, benchmark) {
  const mint = "https://mint.fibernuts.xyz";
  const counts = { probes: 0, sent: 0, issued: 0, issueLookups: 0, invoices: 0, melts: 0, released: 0, restored: 0, signed: 0 };
  const mintNode = Buffer.from(getPubKeyFromPrivKey(new Uint8Array(32).fill(11))).toString("hex");
  let data, step, receiving, held, protect, issuance, change, restore;
  let delayed = true, heldReads = 0, unavailableRestores = 0;
  const vectors = async hash => {
    step = 0;
    receiving = !!hash;
    data = await syntheticChannel(wallet, peer.opening, { payment: { hash, now: Date.now(), refund } });
  };
  const pending = () => step < 8 && (receiving ? counts.melts && (step < 4 || !held) : counts.sent);
  const status = () => ({
    payment_hash: data.hash, payment_preimage: !refund && step >= 4 ? "0x" + "29".repeat(32) : null,
    status: refund && step === 8 ? "Failed" : !refund && step >= 4 ? "Success" : counts.sent ? "Inflight" : "Created",
    created_at: "0x1", last_updated_at: "0x1", custom_records: null,
    failed_error: refund && step === 8 ? "InvoiceExpired" : null,
    // RC2 removes the unsuccessful attempt from the active fee before
    // requesting the removal signatures, while still reporting Inflight.
    fee: refund && step < 4 ? "0x1388" : "0x0",
  });
  const peer = {
    mintNode,
    mobile: benchmark?.width === 375,
    handles: method => ["get_channel_signing_status", "submit_channel_signature", "get_invoice",
      "new_invoice", "settle_invoice", "send_payment", "get_payment"].includes(method),
    async rpc(method, args, row, idle) {
      switch (method) {
        case "send_payment":
          if (args.dry_run) {
            expect(BigInt(args.amount)).toBe(1_000_000n);
            expect(BigInt(args.max_fee_amount)).toBe(5_000n);
            counts.probes++;
            return { ...status(), payment_hash: args.payment_hash };
          } else {
            counts.sent++;
            row.pending_tlcs = [data.tlc];
          }
          return status();
        case "get_payment": return status();
        case "new_invoice":
          counts.invoices++;
          if ("payment_preimage" in args || args.allow_mpp !== false) throw new Error("Unsafe hold");
          await vectors(args.payment_hash);
          held = true;
          return data.invoice;
        case "get_invoice":
          if (held && step >= 4) heldReads++;
          return { ...data.invoice, status: !held ? "Paid" : step >= 4 ? "Received" : "Open" };
        case "settle_invoice":
          if (step !== 4 || ccc.hashCkb(args.payment_preimage) !== data.hash) throw new Error("Unsafe release");
          counts.released++;
          held = false;
          return {};
        case "get_channel_signing_status": return !delayed && pending() ? data.vectors[step].status : idle;
        case "submit_channel_signature": {
          const v = data.vectors[step];
          const verified = await syntheticChannel(wallet, peer.opening, { index: v.index, status: v.status, response: args });
          if (verified !== true) throw new Error("Invalid signature");
          counts.signed++;
          row.latest_commitment_transaction_hash = v.latest;
          if (receiving) row.pending_tlcs = [data.tlc];
          if (++step === 4 && receiving && !benchmark) protect(false);
          if (refund && step >= 4) {
            const state = step === 8 ? "RemoveAckConfirmed" : step >= 6 ? "RemoveWaitAck" : "RemoteRemoved";
            row.pending_tlcs = [{ ...data.tlc, status: { Outbound: state } }];
          } else if (step === 8) {
            row.pending_tlcs = [];
            row.local_balance = "0x" + (peer.opening.total - (receiving ? 0 : 1_000_000)).toString(16);
            row.remote_balance = receiving ? "0x0" : "0xf4240";
          }
          return { type: "Applied" };
        }
      }
    },
    async run({ page, press, layouts, install, submitted, restart, coverage, close, saveOther, disconnect }) {
      protect = coverage;
      await vectors();
      peer.started = true;
      let wrongIssuer = 0;
      page.on("request", req => {
        const url = new URL(req.url());
        if (url.hostname === "susd.fibernuts.xyz" &&
          (req.method() !== "GET" || url.search || !/^\/v1\/(info|keys|keysets)(\/|$)/.test(url.pathname))) wrongIssuer++;
      });
      const expiry = Math.floor(Date.now() / 1000) + 900;
      let interruptProbe = !close && !refund && !benchmark;
      let expiring = !!close;
      let pauseQuote, pauseRestore;
      const sign = outputs => outputs.map(o => {
        const key = new Uint8Array(32);
        key[31] = 1;
        return { amount: 1, id: o.id, C_: createBlindSignature(pointFromHex(o.B_), key, o.id).C_.toHex(true) };
      });
      await page.route(mint + "/v1/**", async route => {
        const req = route.request();
        const path = new URL(req.url()).pathname;
        const quote = { amount: 1, unit: "rusd", request: data.invoice.invoice_address, expiry };
        if (path.startsWith("/v1/mint/quote/")) {
          if (pauseQuote) await pauseQuote.promise;
          if (expiring) {
            expiring = false;
            return route.fulfill({ json: { ...quote, request: data.cancelled,
              expiry: Math.floor(Date.now() / 1000) + 45, amount_paid: 0, amount_issued: 0, quote: "synthetic-short" } });
          }
          if (interruptProbe) return route.fulfill({ json: {
            ...quote, request: data.cancelled, amount_paid: 0, amount_issued: 0, quote: "synthetic-cancel",
          } });
          return route.fulfill({ json: {
            ...quote, amount_paid: refund || step < 8 ? 0 : 1, amount_issued: counts.issued, quote: "synthetic-add",
          } });
        }
        if (path === "/v1/mint/fiber") {
          counts.issued++;
          issuance = req.postDataJSON().outputs;
          if (benchmark) return route.fulfill({ json: { signatures: sign(issuance) } });
          return route.abort("connectionfailed");
        }
        if (path.startsWith("/v1/melt/quote/")) return route.fulfill({ json: {
          ...quote, quote: "synthetic-out", fee_reserve: 1, state: !counts.melts ? "UNPAID" : held ? "PENDING" : "PAID",
          ...(benchmark && !held && change ? { change: sign(change) } : {}),
        } });
        if (path === "/v1/melt/fiber") {
          counts.melts++;
          change = req.postDataJSON().outputs;
          if (benchmark) return route.fulfill({ json: {
            ...quote, quote: "synthetic-out", fee_reserve: 1, state: "PENDING",
          } });
          return route.abort("connectionfailed");
        }
        if (path === "/v1/restore") {
          if (!receiving) {
            counts.issueLookups++;
            if (JSON.stringify(req.postDataJSON().outputs) !== JSON.stringify(issuance)) throw new Error("Different outputs");
            if (counts.issueLookups === 1) return route.fulfill({ status: 503 });
            return route.fulfill({ json: { outputs: issuance, signatures: sign(issuance) } });
          }
          if (JSON.stringify(req.postDataJSON().outputs) !== JSON.stringify(change)) throw new Error("Different blanks");
          if (!restore) {
            unavailableRestores++;
            if (pauseRestore) await pauseRestore.promise;
            return route.fulfill({ status: 503 });
          }
          counts.restored++;
          const outputs = [{ ...change[0], amount: 1 }];
          return route.fulfill({ json: { outputs, signatures: sign(outputs) } });
        }
        return route.fallback();
      });
      const check = text => expect(page.getByText(text, { exact: true }).first()).toBeVisible({ timeout: 20_000 });
      const reload = async (resume = false) => {
        await restart();
        await page.reload();
        if (!resume) await press(page, /Fiber channel setup/);
        await install();
        await page.evaluate(tx => {
          window.signed = tx;
          window.signed.witnesses[2] = "0x4455";
          window.mined = true;
        }, submitted());
      };
      const read = () => page.evaluate(() => {
        const state = JSON.parse(localStorage.getItem("fibernuts:wallet:v2:https://mint.fibernuts.xyz"));
        return { states: state.operations.map(op => op.state), balance: state.proofs.reduce((a,p) => a + Number(p.amount),0),
          reserved: state.operations[0]?.reservedProofs?.length ?? 0, outputs: state.operations[0]?.outputData?.length ?? 0 };
      });
      await press(page, "Add cash from channel");
      // The refund run also covers a gateway supporting snapshots but only plain signature receipts.
      if (refund) await page.evaluate(() => { window.legacyGateway = { signatures: 0 }; });
      const budget = page.getByLabel("Amount to spend");
      const review = page.getByRole("button", { name: "Review transfer" });
      await budget.fill("0.01004999");
      await expect(review).toBeDisabled();
      await expect(page.getByText(/needs at least 0.01005 RUSD/)).toBeVisible();
      await budget.fill("0.01005");
      await expect(review).toBeEnabled();
      if (interruptProbe) {
        const resume = Promise.withResolvers();
        await page.route("**/v1/protection", async route => {
          await resume.promise;
          await route.fallback();
        }, { times: 1 });
        try {
          // Let the 30-second lease expire with both clocks in sync.
          await page.waitForRequest("**/v1/protection", { timeout: 45_000 });
          await check("Refreshing channel status");
          await expect(page.getByRole("button", { name: "Home" })).toBeEnabled();
          await expect(budget).toBeFocused();
          await budget.fill("0.011");
          await expect(review).toBeDisabled();
          await expect(review).toHaveCSS("opacity", "1");
          await expect(review).toHaveCSS("border-style", "dashed");
          await expect(review).not.toHaveAttribute("aria-busy", "true");
          await expect(page.getByRole("button", { name: "Close channel", exact: true })).toBeDisabled();
        } finally {
          resume.resolve();
        }
        await expect(review).toBeEnabled();
        await expect(review).toHaveCSS("border-style", "solid");
        await expect(budget).toBeFocused();
        await expect(budget).toHaveValue("0.011");
      }
      await budget.fill("0.01400001");
      await expect(review).toBeDisabled();
      await press(page, "Use full balance");
      await expect(budget).toHaveValue("0.014");
      const row = label => page.getByRole("region", { name: "Channel payments" })
        .locator("dt").filter({ hasText: label }).locator("..").locator("dd");
      await expect(row("Routing fee")).toHaveText("0.00005 RUSD");
      await expect(row("Maximum debit")).toHaveText("0.01005 RUSD");
      await expect(row("You receive")).toHaveText("0.01 RUSD");
      await expect(row("Left in channel")).toHaveText("At least 0.00395 RUSD");
      expect(counts.probes).toBe(0);
      await layouts(page, "hosted add budget");
      if (interruptProbe) {
        await page.evaluate(() => { window.stopBeforeProbe = true; });
        await press(page, "Review transfer");
        await check("No payment was sent");
        await reload();
        await check("No payment was sent");
        await expect(page.getByRole("button", { name: /Resume review|Confirm add cash/ })).toHaveCount(0);
        await press(page, "Cancel review");
        interruptProbe = false;
        expect(counts.sent).toBe(0);
        await press(page, "Add cash from channel");
        await press(page, "Use full balance");
      }
      if (!benchmark) pauseQuote = Promise.withResolvers();
      const reviewFrames = pauseQuote && await watchAction(page, "Review transfer", "Confirm add cash");
      await press(page, "Review transfer");
      if (pauseQuote) {
        await expect(review).toHaveAttribute("aria-busy", "true");
        await expect(review).toBeDisabled();
        await expect(page.getByRole("button", { name: "Home" })).toBeDisabled();
        await page.keyboard.press("Enter");
        expect(counts.sent).toBe(0);
        pauseQuote.resolve();
        pauseQuote = undefined;
      }
      await check("Confirm add cash");
      await reviewFrames?.();
      if (close) await expect(page.getByText(/Invoice refreshed/)).toBeVisible();
      // Exercise a full refund including the fee, and a lower successful route fee.
      await expect(row("Fiber routing fee")).toHaveText(refund ? "0.00005 RUSD" : "0.00 RUSD");
      await expect(row("Channel debit")).toHaveText(refund ? "0.01005 RUSD" : "0.01 RUSD");
      await expect(row("Left in channel")).toHaveText(refund ? "0.00395 RUSD" : "0.004 RUSD");
      expect(counts.sent).toBe(0);
      for (const label of ["Mint input fee", "LSP service fee", "Fiber routing fee", "Opening fee paid", "Channel debit"]) {
        await check(label);
      }
      await layouts(page, "hosted add review");
      const measure = async (action, complete) => {
        delayed = false;
        await page.setViewportSize({ width: benchmark.width, height: 844 });
        const cpu = peer.mobile ? 4 : 1;
        const session = await page.context().newCDPSession(page);
        await session.send("Emulation.setCPUThrottlingRate", { rate: cpu });
        const network = { lsp: 0, monitor: 0, mint: 0 };
        const count = request => {
          if (request.method() === "OPTIONS") return;
          const target = new URL(request.url());
          if (target.pathname === "/v1/tenant") network.lsp++;
          if (target.hostname === "protection.invalid") network.monitor++;
          if (target.hostname === "mint.fibernuts.xyz") network.mint++;
        };
        page.on("request", count);
        await page.evaluate(({ delay, complete }) => {
          const send = window.fetch.bind(window);
          const requests = { lsp: 0, chain: 0, monitor: 0, mint: 0 };
          let writes = 0, receipts = false, start, dispatch, mint, end;
          const put = IDBObjectStore.prototype.put;
          IDBObjectStore.prototype.put = function (...args) {
            if (this.name === "profiles") writes++;
            return put.apply(this, args);
          };
          window.fetch = async (url, init) => {
            const target = new URL(url instanceof Request ? url.url : url, location.href);
            const kind = target.hostname === "chain.invalid" ? "chain" : target.hostname === "protection.invalid"
              ? "monitor" : target.hostname === "mint.fibernuts.xyz" ? "mint" : target.pathname === "/v1/tenant" ? "lsp" : null;
            if (kind) {
              requests[kind]++;
              const method = kind === "lsp" && !dispatch &&
                JSON.parse(atob(init.body.split(".")[1].replaceAll("-", "+").replaceAll("_", "/"))).method;
              if (method === "send_payment" || target.pathname === "/v1/melt/fiber") dispatch = performance.now();
              if (kind === "mint" && target.pathname !== "/v1/melt/fiber") mint ??= performance.now();
              if (delay) await new Promise(resolve => setTimeout(resolve, delay));
            }
            const response = await send(url, init);
            if (kind === "lsp" && response.headers.get("FiberNuts-Payment-Receipt") === "1") receipts = true;
            return response;
          };
          // Mark completion in the page. Playwright's polling interval otherwise
          // adds up to half a second of jitter after the wallet saves the result.
          document.addEventListener("click", () => { start = performance.now(); }, { capture: true, once: true });
          const observer = new MutationObserver(() => {
            if (document.querySelector(".channel-payment .notice--settled strong")?.textContent !== complete) return;
            end = performance.now();
            observer.disconnect();
          });
          observer.observe(document.querySelector(".channel-payment"), { childList: true, subtree: true, characterData: true });
          window.measurePayment = () => {
            window.fetch = send;
            IDBObjectStore.prototype.put = put;
            if (!(start <= dispatch && dispatch <= mint && mint <= end)) throw new Error("Missing payment timing");
            return { requests, receipts, writes, elapsedMs: Math.round(end - start), stagesMs: {
              preparation: Math.round(dispatch - start), channel: Math.round(mint - dispatch), mint: Math.round(end - mint),
            } };
          };
        }, { delay: benchmark.delay, complete });
        await press(page, action);
        await page.getByText(complete, { exact: true }).first().waitFor({ timeout: 90_000 });
        await expect(page.getByRole("button", { name: "Refresh mint route" })).toBeEnabled();
        const result = await page.evaluate(() => window.measurePayment());
        page.off("request", count);
        await session.send("Emulation.setCPUThrottlingRate", { rate: 1 });
        await session.detach();
        return { ...benchmark, cpu, ...result, network };
      };
      const prepareCashOut = async () => {
        // One extra synthetic cent covers a one-cent route reserve.
        await page.evaluate(() => {
          const key = "fibernuts:wallet:v2:https://mint.fibernuts.xyz";
          const state = JSON.parse(localStorage.getItem(key));
          state.proofs.push({ ...state.proofs[0], secret: "synthetic-fee-reserve" });
          localStorage.setItem(key, JSON.stringify(state));
        });
        await reload();
        await press(page, "Check status");
        await press(page, "Cash out to channel");
        await page.getByLabel("Transfer amount").fill("0.01");
        await press(page, "Review transfer");
        await check("Confirm cash out");
      };
      if (benchmark) {
        const add = await measure("Confirm add cash", "Cash added");
        // Without a bundled status the wallet needs one more read per signature.
        expect(add.requests.lsp).toBeLessThanOrEqual(add.receipts ? 19 : 27);
        expect(await read()).toMatchObject({ balance: 1, states: ["settled"] });
        expect(counts).toMatchObject({ sent: 1, signed: 8, issued: 1 });
        await prepareCashOut();
        const cashOut = await measure("Confirm cash out", "Cash out complete");
        expect(cashOut.requests.lsp).toBeLessThanOrEqual(cashOut.receipts ? 20 : 28);
        expect(await read()).toMatchObject({ balance: 1, reserved: 0, states: ["paid", "settled"] });
        expect(counts).toMatchObject({ sent: 1, signed: 16, issued: 1, melts: 1, released: 1 });
        console.log("Synthetic browser, confirm to stored proofs", JSON.stringify({ add, cashOut }));
        return;
      }
      await page.evaluate(() => { window.losePayment = "send_payment"; });
      const confirmFrames = await watchAction(page, "Confirm add cash", "Check transfer");
      await press(page, "Confirm add cash");
      await check("Check transfer");
      await confirmFrames();
      const transfer = page.getByRole("region", { name: "Channel payments" });
      const progress = transfer.locator(".notice--processing");
      const checkTransfer = transfer.getByRole("button", { name: "Check transfer" });
      await expect(progress).toBeVisible();
      await expect(transfer.getByRole("button", { name: "Confirm add cash" })).toHaveCount(0);
      expect(counts.sent).toBe(1);
      expect(await read()).toMatchObject({ balance: 0, outputs: 1 });
      if (disconnect) {
        await disconnect();
        await expect(transfer).toBeVisible();
        await expect(checkTransfer).toBeVisible();
      } else {
        await reload(true);
      }
      await expect(page.getByText(/Checking automatically/)).toBeVisible();
      await page.evaluate(() => { window.skipBeforeLoss = 2; window.losePayment = "submit_payment_signature"; });
      delayed = false;
      // Wait for the native peer to verify the third signature before
      // checking the short-lived interruption notice in the browser.
      await expect.poll(() => counts.signed, { intervals: [100, 250], timeout: 60_000 }).toBe(3);
      await expect(page.getByText(/Waiting for the channel service/).first()).toBeVisible();
      await expect(progress).toBeVisible();
      expect(counts.signed).toBe(3);
      await expect(row("Updates signed here")).toHaveText("3");
      await page.context().setOffline(true);
      await check("Checks will resume when you reconnect.");
      await expect(progress).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Check transfer" })).toBeDisabled();
      await layouts(page, "hosted add interrupted");
      await page.context().setOffline(false);
      if (refund) {
        await check("Payment stopped");
        await expect(progress).toHaveCount(0);
        await expect(row("Your channel balance")).toHaveText("0.014 RUSD");
        await page.getByText("Transfer costs", { exact: true }).click();
        await expect(row("Fiber routing fee")).toHaveText("0.00 RUSD");
        await expect(row("Channel debit")).toHaveText("0.00 RUSD");
        expect(await read()).toMatchObject({ balance: 0, states: ["failed"] });
        expect(counts).toMatchObject({ sent: 1, signed: 8, issued: 0 });
        expect(await page.evaluate(() => window.legacyGateway.signatures)).toBe(8);
        await reload();
        await press(page, "Check status");
        await check("Channel ready");
        await press(page, "Add cash from channel");
        await press(page, "Use full balance");
        await expect(budget).toHaveValue("0.014");
        await press(page, "Cancel");
        return;
      }
      await expect.poll(() => counts.issueLookups, { timeout: 20_000 }).toBe(1);
      await check("Paid · checking issuance");
      expect(await read()).toMatchObject({ balance: 0, outputs: 1, states: ["issuing"] });
      await reload(true);
      await check("Cash added");
      await expect(progress).toHaveCount(0);
      expect(await read()).toMatchObject({ balance: 1, states: ["settled"] });
      await layouts(page, "hosted add confirmed");
      await press(page, "Add cash from channel");
      await expect(budget).toBeDisabled();
      await expect(review).toBeDisabled();
      await expect(page.getByText(/needs at least 0.01005 RUSD/)).toBeVisible();
      await press(page, "Cancel");
      if (!close) {
        await press(page, "Cash out to channel");
        await page.getByLabel("Transfer amount").fill("0.01");
        await press(page, "Review transfer");
        await check("Not enough ecash for the fee reserve");
        await expect(page.getByText(/You need at least 0.02 RUSD, including a 0.01 RUSD fee reserve/)).toBeVisible();
        await expect(page.getByRole("button", { name: /Confirm cash out|Change to/ })).toHaveCount(0);
        expect(counts.melts).toBe(0);
        expect(await read()).toMatchObject({ balance: 1, states: ["settled"] });
        await layouts(page, "cash out needs a fee reserve");
        await press(page, "Cancel review");
        await check("Cash out to channel");
      }
      // The mint withholds change in both the lost response and the status reply.
      await prepareCashOut();
      await check("Fiber fee reserve");
      await check("Maximum ecash debit");
      await expect(row("Possible change")).toHaveText("0.00–0.01 RUSD");
      await layouts(page, "hosted cash out review");
      const cashOutFrames = await watchAction(page, "Confirm cash out", "Check transfer");
      await press(page, "Confirm cash out");
      await expect(page.getByText(/Independent protection is unavailable/).first()).toBeVisible({ timeout: 20_000 });
      await cashOutFrames();
      await check("Held · checking protection");
      await expect(page.getByText(/Independent protection is unavailable/)).toHaveCount(1);
      expect(heldReads).toBe(1);
      expect(counts.released).toBe(0);
      expect(counts.melts).toBe(1);
      expect(await read()).toMatchObject({ balance: 0, reserved: 2, outputs: 1 });
      await layouts(page, "hosted blocked release");
      coverage(true);
      await page.evaluate(() => { window.losePayment = "settle_invoice"; });
      await press(page, "Check transfer");
      await expect.poll(() => counts.released).toBe(1);
      await reload(true);
      await expect.poll(() => unavailableRestores, { timeout: 20_000 }).toBeGreaterThan(0);
      await check("Paid · checking change");
      await layouts(page, "hosted missing change");
      if (!close) {
        // Switching issuers must not send the original blinded outputs to SUSD.
        const pending = await read();
        await press(page, "Home");
        await press(page, /^SUSD/);
        await check("SUSD ecash - stored in this browser");
        await page.reload();
        await check("SUSD ecash - stored in this browser");
        await expect(page.getByRole("button", { name: /Fiber channel|Check transfer/ })).toHaveCount(0);
        await press(page, "Activity");
        await expect(page.getByText(/Cash out to channel|Change pending/)).toHaveCount(0);
        await press(page, "Home");
        await press(page, /^RUSD/);
        await check("RUSD ecash - stored in this browser");
        expect(await read()).toEqual(pending);
      }
      if (close) {
        await close();
        await press(page, "Check channel status");
        await check("Channel closed");
        await expect(page.getByRole("button", { name: "Start another setup" })).toHaveCount(0);
        await layouts(page, "closed with missing change");
        const pending = await read();
        const other = await saveOther();
        await press(page, "Saved accounts");
        await press(page, new RegExp(other.slice(-12)));
        await check("Connect your wallet");
        await expect(page.getByRole("button", { name: "Check transfer" })).toHaveCount(0);
        await press(page, "Activity");
        await press(page, /Change pending/);
        await check("Channel closed");
        await check("Paid · checking change");
        // The mint can stay unavailable across any number of automatic checks.
        const beforeRetry = unavailableRestores;
        pauseRestore = Promise.withResolvers();
        const indicator = await progress.elementHandle();
        await checkTransfer.focus();
        const steady = await checkTransfer.evaluateHandle(button => {
          const notice = document.querySelector(".channel-payment .notice--processing");
          const controls = [button, ...document.querySelectorAll("nav button, .channel-actions button")].filter(b => b.checkVisibility());
          const errors = new Set();
          let frame, wasChecking = false, checks = 0;
          function sample() {
            if (!notice.isConnected || document.querySelectorAll("main .notice--processing").length !== 1) errors.add("progress");
            if (controls.some(b => !b.isConnected || getComputedStyle(b).opacity !== "1")) errors.add("flashing");
            if (button.ariaBusy === "true" || button.querySelector(".button__spinner")) errors.add("spinner");
            if (document.activeElement !== button) errors.add("focus");
            const checking = button.disabled || button.ariaDisabled === "true";
            if (checking && !wasChecking) checks++;
            wasChecking = checking;
            frame = requestAnimationFrame(sample);
          }
          sample();
          return () => {
            cancelAnimationFrame(frame);
            return { checks, errors: [...errors] };
          };
        });
        await expect.poll(() => unavailableRestores, { timeout: 20_000 }).toBeGreaterThan(beforeRetry);
        await expect(checkTransfer).toBeDisabled();
        await expect(checkTransfer).not.toHaveAttribute("aria-busy", "true");
        await page.keyboard.press("Enter");
        await expect(checkTransfer).toHaveCSS("outline-style", "solid");
        await expect(progress).toBeVisible();
        pauseRestore.resolve();
        await expect(checkTransfer).toBeEnabled();
        pauseRestore = Promise.withResolvers();
        await expect.poll(() => unavailableRestores, { timeout: 30_000 }).toBeGreaterThan(beforeRetry + 1);
        await expect(checkTransfer).toBeDisabled();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        pauseRestore.resolve();
        await expect(checkTransfer).toBeEnabled();
        const observed = await steady.evaluate(finish => finish());
        expect(observed.errors).toEqual([]);
        expect(observed.checks).toBeGreaterThanOrEqual(2);
        await steady.dispose();
        expect(await indicator.evaluate(node => node.isConnected)).toBe(true);
        pauseRestore = Promise.withResolvers();
        await press(page, "Check transfer");
        await expect(checkTransfer).toHaveAttribute("aria-busy", "true");
        await expect(checkTransfer).toBeFocused();
        await expect(progress).toBeVisible();
        pauseRestore.resolve();
        await expect(checkTransfer).toBeEnabled();
        expect(await indicator.evaluate(node => node.isConnected)).toBe(true);
        expect(await read()).toEqual(pending);
      }
      expect(counts.restored).toBe(0);
      page.once("domcontentloaded", () => { restore = true; });
      await reload(!!close);
      if (close) await check("Channel closed");
      await check("Cash out complete");
      await expect(progress).toHaveCount(0);
      if (close) {
        await check("Start another setup");
        await expect(page.getByRole("button", { name: /cash .*channel/i })).toHaveCount(0);
      }
      await page.getByText("Transfer costs", { exact: true }).focus();
      await page.keyboard.press("Enter");
      await check("Fiber fee charged by mint");
      await check("Ecash debit");
      expect(await read()).toMatchObject({ states: ["paid", "settled"], balance: 1, reserved: 0 });
      expect(counts).toEqual({ probes: close ? 2 : 1, sent: 1, issued: 1, issueLookups: 2,
        invoices: close ? 1 : 2, melts: 1, released: 1, restored: 1, signed: 16 });
      expect(wrongIssuer).toBe(0);
      await layouts(page, "hosted cash out confirmed");
    },
  };
  return peer;
}
