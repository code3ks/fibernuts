import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { JsonRpcTransformers } from "@ckb-ccc/ccc/advanced";
import { expect, test } from "@playwright/test";
import { withProvider } from "./provider.mjs";
import { seed, syntheticChannel } from "./synthetic.mjs";
import { simulatedJoyId } from "./joyid.mjs";
import { simulatedExtension } from "./native-wallet.mjs";
import { exerciseSetup } from "./setup.mjs";

const schema = new URL("../../../docs/hosted-channel-checkpoint.schema.json", import.meta.url);
const validate = new Ajv2020({ strict: true }).compile(JSON.parse(readFileSync(schema, "utf8")));
const config = ({ wallet, shutdown, ...policy }) => policy;

test("checkpoint starts before registration and an unpublished signer can be retired once", async ({ baseURL }) => {
  const { policy } = await syntheticChannel();
  await withProvider(baseURL, async ({ page, restore }) => {
    const first = await page.evaluate(async () => {
      const c = client.channel;
      const initial = await c.begin(null, "1000000", Date.now() + 60_000);
      await client.register();
      return [initial, c.checkpoint, await c.prepare(c.checkpoint)];
    });
    expect(first.map(p => p.stage)).toEqual(["Unregistered", "SignerRestored", "FundingReview"]);
    expect(first.every(p => validate(p))).toBe(true);
    expect(first[0].revision).toBe(0);
    await restore();
    const [restored, retired, fresh] = await page.evaluate(async () => {
      const c = client.channel;
      const point = c.checkpoint;
      const retired = await c.decline(point);
      return [point, retired, await c.begin(retired, "1000000", Date.now() + 60_000)];
    });
    expect(restored).toEqual(first[2]);
    expect(retired.problem).toEqual({ status: "Failed", reason: "UserDeclined" });
    expect(validate(retired)).toBe(true);
    expect(fresh.operation).not.toBe(restored.operation);
    const repeated = await page.evaluate(async () => {
      const c = client.channel;
      const review = await c.prepare(c.checkpoint);
      return [review, await c.prepare(review)];
    });
    expect(repeated[0].revision).toBe(3);
    expect(repeated[1]).toEqual(repeated[0]);
  }, null, { policy: config(policy) });
});

async function withChannel(baseURL, run, wallet, enrollDevice, payments) {
  // Payment scenarios also exercise real backoff timers and two full rounds of native signature checks.
  test.setTimeout(payments ? 300_000 : 120_000);
  let { pending, vectors, complete, policy, proposal, inputs } = await syntheticChannel(wallet);
  const node = complete.pubkey;
  let channel_id = complete.channel_id;
  pending.opening.expires = pending.channel.terms.expires = Date.now() + 100_000;
  const setup = { invoice: pending.invoice, node, policy: config(policy), mintNode: payments?.mintNode,
    mobile: payments?.mobile,
    lock: { codeHash: policy.wallet.code_hash, hashType: policy.wallet.hash_type, args: policy.wallet.args },
    seed: (page, origin) => enrollDevice
      ? enrollDevice(page, { origin, node, policy: setup.policy, lock: setup.lock }, installChain)
      : seed(page, pending, node, config(policy), origin) };
  await withProvider(baseURL, async ({ page, restore, restart, approval, control }) => {
    let opens = 0, signatures = 0, submissions = 0, closes = 0, closingPolls = 0;
    let row, online = false, submitted, opening;
    const aborted = [];
    let watches = 0, lane = 0;
    const delayed = new Set();
    const nearDeadline = () => {
      const created = "0x" + (Date.now() - 295_000).toString(16);
      for (const { row } of vectors) row.created_at = created;
      complete.created_at = created;
    };
    const abortOpening = () => {
      aborted.push({ ...row, state: { state_name: "Closed", state_flags: "FUNDING_ABORTED" },
        latest_commitment_transaction_hash: null, remote_balance: "0x0",
        tlc_expiry_delta: "0x0", tlc_fee_proportional_millionths: "0x0",
        channel_outpoint: null, funding_udt_type_script: null, enabled: false, failure_detail: "Funding aborted" });
      row = undefined;
    };
    const idle = { channel_id, status: { type: "NoSignatureRequired" } };
    control.status = () => ({ tenants: [{ tenant_id: approval.tenant, root_signer_pubkey: approval.root,
      channels: [{ channel_id, funding_udt_type_script: complete.funding_udt_type_script, online }] }] });
    control.rpc = async (method, args) => {
      if (payments?.started && payments.handles(method)) return payments.rpc(method, args, row, idle);
      switch (method) {
        case "list_channels":
          if (lane === 2 && delayed.has(lane)) {
            if (args.only_pending) delayed.delete(lane);
            return { channels: [...(args.only_pending ? aborted : []), vectors[1].row] };
          }
          return { channels: args.only_pending ? [...aborted, ...(row && !submissions ? [row] : [])] : row ? [row] : [] };
        case "open_channel_with_external_funding":
          opens++;
          lane = 0;
          if (enrollDevice) {
            opening = { material: args.external_channel_signer, total: Number(BigInt(args.funding_amount)) };
            if (payments) payments.opening = opening;
            ({ vectors, complete, proposal, inputs } = await syntheticChannel(wallet, opening));
            idle.channel_id = channel_id = complete.channel_id;
          }
          row = vectors[0].row;
          return proposal;
        case "create_watch_channel":
          watches++;
          if ("local_settlement_key" in args) throw new Error("Unexpected secret");
          return null;
        case "get_channel_signing_status":
          if (closes) closingPolls++;
          if (delayed.delete(lane)) return idle;
          return vectors[lane]?.status ?? idle;
        case "get_watchtower_signing_status": return idle;
        case "submit_channel_signature":
          if (enrollDevice) {
            const checked = await syntheticChannel(wallet, opening, {
              index: lane, status: vectors[lane].status, response: args,
            });
            if (checked !== true) throw new Error("Unverified signature");
          } else if (args.partial_signature !== vectors[lane]?.partial) throw new Error("Wrong signature");
          signatures++;
          row = vectors[++lane]?.row ?? complete;
          return { type: "Applied" };
        case "submit_signed_funding_tx":
          submissions++;
          submitted = args.signed_funding_tx;
          row = { ...complete, state: { state_name: "ChannelReady" } };
          return { channel_id, funding_tx_hash: complete.channel_outpoint.slice(0, -8) };
        case "shutdown_channel":
          closes++;
          return null;
        default: throw new Error("Unexpected RPC");
      }
    };
    const observeClose = async () => {
      const payout = (lock, fee) => ({ capacity: "0x" + (18_100_000_000 - fee).toString(16), lock,
        type: submitted.outputs[0].type });
      const tx = { version: "0x0", header_deps: [], cell_deps: policy.funding_deps, witnesses: [],
        inputs: [{ previous_output: { tx_hash: row.channel_outpoint.slice(0, -8), index: "0x0" }, since: "0x0" }],
        outputs: [payout(policy.shutdown, 1000), payout(policy.peer, 0)],
        outputs_data: [submitted.outputs_data[0], "0x" + "00".repeat(16)] };
      const hash = JsonRpcTransformers.transactionTo(tx).hash();
      row.state = { state_name: "Closed", state_flags: "COOPERATIVE" };
      row.shutdown_transaction_hash = hash;
      await page.evaluate(tx => { window.spent = true; window.payout = tx; }, { ...tx, hash });
    };
    await run({ page, approval, install: lose => installChain(page, lose), restore, restart, observeClose,
      abortOpening, nearDeadline, watchCount: () => watches,
      delayCommitments: () => { for (const turn of [0, 1, 2]) delayed.add(turn); },
      counts: () => ({ opens, signatures, submissions, closes, closingPolls }), goOnline: () => { online = true; },
      submitted: () => submitted });
  }, null, setup);

  // Reloading clears the page mocks, so re-install only the synthetic chain
  // reader and the precise response loss we want for each step.
  function installChain(page, lose) {
    return page.evaluate(async ({ inputs, proposal, lose, wallet, fundingHash }) => {
      const { PUDGE, sha256 } = await import("/src/hosted/profile.ts");
      const send = window.fetch.bind(window);
      const recovery = { out_point: { tx_hash: "0x" + "a7".repeat(32), index: "0x0" }, data: "0x",
        output: { type: null, lock: inputs[0].output.lock, capacity: "0x" + (200n * 100_000_000n).toString(16) } };
      const walletCells = [...inputs.slice(0, 2), recovery];
      window.point = () => window.client?.channel.checkpoint;
      window.digest = sha256;
      window.fault = fn => Promise.resolve().then(fn).then(() => "released", e => e.reason);
      window.monitor = async p => ({ operation: p.operation, binding: p.binding, protected_until: Date.now() + 60_000 });
      window.signed = structuredClone(proposal.unsigned_funding_tx);
      signed.witnesses[0] = "0xaabb";
      window.fetch = async (url, init) => {
        function chainResult({ id, method, params }) {
          if (method === "get_cells" && window.changeDuringEstimate) {
            window.changeDuringEstimate = false;
            window.replaceWallet("accountsChanged");
          }
          const hash = point()?.binding?.funding_tx_hash ?? fundingHash;
          const block = "0x" + "77".repeat(32);
          let result;
          if (method === "get_block_hash") result = params[0] === "0x0" ? window.genesis ?? PUDGE : block;
          else if (method === "get_cells" && params[0].script_type === "type") {
            const i = wallet.types.findIndex(t => t.args === params[0].script.args);
            const point = wallet.deps[i].out_point;
            result = { objects: [{ out_point: point, output: { type: wallet.types[i] }, block_number: "0x8" }] };
          }
          else if (method === "get_live_cell" && params[1] === false) {
            const i = wallet.deps.findIndex(d => d.out_point.tx_hash === params[0].tx_hash);
            result = window.stale ? { status: "unknown", cell: null } :
              { status: "live", cell: { output: { type: wallet.types[i] } } };
          }
          else if (method === "get_cells") result = {
            objects: walletCells.slice(0, window.lowCapacity ? 1 : window.lowRecovery ? 2 : 3).map(cell =>
              ({ ...cell, tx_index: "0x1", block_number: "0xc", output_data: cell.data })),
          };
          else if (method === "get_tip_block_number") result = "0x10";
          else if (method === "get_tip_header") result = { number: "0x10", hash: block };
          else if (method === "get_block_median_time") result = "0x" + (Date.now() - 5000).toString(16);
          else if (method === "get_transaction" && params[0] === window.payout?.hash) result = {
            transaction: window.payout, tx_status: { status: "committed", block_number: "0xd", block_hash: block },
          };
          else if (method === "get_transaction") result = window.mined ? {
            transaction: { ...signed, hash }, tx_status: { status: "committed", block_number: "0xd", block_hash: block },
          } : window.inPool ? { transaction: { ...signed, hash }, tx_status: { status: "pending" } } : null;
          else if (method === "get_transactions") result = { objects: window.payout
            ? [{ cells: [["input", "0x0"]], tx_hash: window.payout.hash }] : [] };
          else if (method === "get_live_cell" && window.spent) result = { status: "dead", cell: null };
          else if (method === "get_live_cell") {
            const cell = hash && params[0].tx_hash === hash
              ? { output: signed.outputs[0], data: signed.outputs_data[0] }
              : [...inputs, recovery].find(i => i.out_point.tx_hash === params[0].tx_hash);
            const output = window.altered ? { ...cell.output, capacity: "0x1" } : cell.output;
            result = { status: "live", cell: { output, data: { content: cell.data } } };
          } else throw new Error("Unexpected chain query");
          return { id, jsonrpc: "2.0", result };
        }
        if (url === "https://chain.invalid") {
          if (window.pauseChain) await window.pauseChain.promise;
          if (window.chainUnavailable) throw new Error("Synthetic chain outage");
          const body = JSON.parse(init.body);
          return Response.json(Array.isArray(body) ? body.map(chainResult) : chainResult(body));
        }
        if (typeof url !== "string" || !url.endsWith("/v1/tenant")) return send(url, init);
        if (window.unreachable) throw new Error("Synthetic provider outage");
        const { method, params } = JSON.parse(atob(init.body.split(".")[1].replaceAll("-", "+").replaceAll("_", "/")));
        if (method === "send_payment" && params.request?.dry_run && window.stopBeforeProbe) {
          window.stopBeforeProbe = false;
          throw new Error("Synthetic fee check interruption");
        }
        if (method === "submit_channel_signature" && window.stopBeforeSignature) {
          window.stopBeforeSignature = false;
          throw new Error("Synthetic disconnect before dispatch");
        }
        if (window.legacyGateway && method === "submit_payment_signature") {
          if ("include_status" in params) throw new Error("Unsupported signature option");
          window.legacyGateway.signatures++;
        }
        let response = await send(url, init);
        if (window.legacyGateway) {
          const headers = new Headers(response.headers);
          headers.delete("FiberNuts-Payment-Receipt");
          response = new Response(response.body, { headers, status: response.status });
        }
        if (method === "open_channel_with_external_funding" && response.ok && window.proposalTimeout) {
          window.proposalTimeout = false;
          return Response.json({}, { status: 504 });
        }
        if (method === "open_channel_with_external_funding" && response.ok && window.proposalOutages > 0) {
          window.proposalOutages--;
          return Response.json({}, { status: 503 });
        }
        if (method === "get_opening_status" && !params.signing && response.ok && window.statusOutages > 0) {
          window.statusOutages--;
          return Response.json({}, { status: 503 });
        }
        if (method === "create_watch_channel" && response.ok && window.watchOutages > 0) {
          window.watchOutages--;
          return Response.json({}, { status: 503 });
        }
        if (method === "get_opening_status" && params.signing && window.loseStatusAfter > 0 &&
            --window.loseStatusAfter === 0 && response.ok) {
          throw new Error("Synthetic interruption after local signature");
        }
        if (method === window.losePayment && !params.request?.dry_run && response.ok) {
          if (window.skipBeforeLoss > 0) { window.skipBeforeLoss--; return response; }
          window.losePayment = null;
          throw new Error("Synthetic response loss");
        }
        if (method === lose && response.ok) {
          lose = null;
          throw new Error("Synthetic response loss");
        }
        return response;
      };
    }, { inputs, proposal, lose, wallet, fundingHash: complete.channel_outpoint.slice(0, -8) });
  }
}

for (const method of ["popup", "redirect"]) {
  const outcome = method === "popup" ? "recovers RUSD payments after lost replies" : "reaches readiness after a lost submission";
  test("hosted setup with JoyID " + method + " " + outcome, async ({ baseURL }) => {
    test.setTimeout(method === "popup" ? 150_000 : 90_000);
    await exerciseSetup(baseURL, await simulatedJoyId(), withChannel, method);
  });
}

if (process.env.SIGNER_BENCH_MS) {
  const delay = Number(process.env.SIGNER_BENCH_MS);
  if (!Number.isSafeInteger(delay) || delay < 0 || delay > 250) throw new Error("Invalid synthetic delay");
  for (const width of [375, 1280]) {
    test("synthetic add cash timing at " + width, async ({ baseURL }) => {
      test.setTimeout(120_000);
      await exerciseSetup(baseURL, await simulatedJoyId(), withChannel, "popup", { benchmark: { width, delay } });
    });
  }
}

for (const provider of ["rei", "utxoGlobal"]) {
  test("CCC wallet selector binds " + provider + " through a lost funding reply", async ({ baseURL }) => {
    test.setTimeout(90_000);
    await exerciseSetup(baseURL, await simulatedExtension(provider), withChannel, "extension");
  });
}

test("a closed channel keeps its original cash-out change recoverable after reload", async ({ baseURL }) => {
  await exerciseSetup(baseURL, await simulatedJoyId(), withChannel, "popup", { closeWhileRecovering: true });
});

test("keyboard funding approval and channel close keep a single action through slow responses", async ({ baseURL }) => {
  await exerciseSetup(baseURL, await simulatedJoyId(), withChannel, "close");
});

test("RC2 refunds an interrupted add after a wallet disconnect before the next payment", async ({ baseURL }) => {
  test.setTimeout(100_000);
  await exerciseSetup(baseURL, await simulatedExtension("rei"), withChannel, "extension", { refund: true });
});

test("Review recovers aborts before approval and with a locally held signature", async ({ baseURL }) => {
  await exerciseSetup(baseURL, await simulatedExtension("rei"), withChannel, "aborted");
});

test("JoyID Continue recovers an interrupted commitment and never resends an accepted signature", async ({ baseURL }) => {
  test.setTimeout(90_000);
  await exerciseSetup(baseURL, await simulatedJoyId(), withChannel, "interrupted");
});

test("the peer deadline rechecks the saved proposal without prompting or opening another channel", async ({ baseURL }) => {
  await exerciseSetup(baseURL, await simulatedJoyId(), withChannel, "deadline");
});

test("a late JoyID redirect is consumed once without offering funding for a stopped peer", async ({ baseURL }) => {
  await exerciseSetup(baseURL, await simulatedJoyId(), withChannel, "late");
});

test("one opening and one funding survive lost replies, provider restart and browser interruption", async ({ baseURL }) => {
  await withChannel(baseURL, async ({ page, approval, install, restore, restart, counts, goOnline }) => {
    await install("open_channel_with_external_funding");
    const lost = await page.evaluate(async () => {
      await client.register();
      const error = await fault(() => client.channel.open(point()));
      return { error, point: point() };
    });
    expect(lost.error).toBe("Unavailable");
    expect(lost.point.stage).toBe("FundingReview");
    expect(counts().opens).toBe(1);
    await restart();
    await restore();
    await install("renew_opening");
    // Both clocks advance past the opening deadline. The tenant is still authenticated.
    const clock = Date.now;
    Date.now = () => clock() + 110_000;
    try {
      const result = await page.evaluate(async () => {
        const now = Date.now;
        Date.now = () => now() + 110_000;
        const c = client.channel;
        const bound = await c.open(point());
        const blocked = await fault(() => c.watch(bound));
        const expires = Date.now() + 120_000;
        const lost = await fault(() => c.renewOpening(point(), expires));
        return { bound, blocked, lost, expires };
      });
      expect(result.bound.stage).toBe("ProposalVerified");
      expect(result.blocked).toBe("RecoveryRequired");
      expect(result.lost).toBe("Unavailable");
      await restart();
      await restore();
      const renewed = await page.evaluate(async () => {
        const now = Date.now;
        Date.now = () => now() + 110_000;
        const c = client.channel;
        const before = c.checkpoint;
        const pending = c.renewalPending;
        const after = await c.renewOpening(before, c.intent.expires);
        const repeated = await c.renewOpening(after, c.intent.expires);
        return { before, after, repeated, pending, accepted: !c.renewalPending, expires: c.intent.expires };
      });
      expect(renewed).toMatchObject({ pending: true, accepted: true });
      expect(renewed.after).toEqual({ ...renewed.before, revision: renewed.before.revision + 1 });
      expect(renewed.repeated).toEqual(renewed.after);
      expect(await page.evaluate(async stale => {
        try { await client.channel.reviewFunding(stale); return "accepted"; }
        catch (error) { return error.reason; }
      }, renewed.before)).toBe("SignerConflict");
      expect(renewed.expires).toBe(result.expires);
      expect(renewed.after.binding).toEqual(result.bound.binding);
      expect(counts()).toMatchObject({ opens: 1, signatures: 0, submissions: 0 });
    } finally {
      Date.now = clock;
    }
    await restore();
    await install();
    const verified = await page.evaluate(async () => {
      const c = client.channel;
      const bound = point();
      const review = await c.reviewFunding(bound);
      if (review.costs.wallet_fee !== "4000" || review.costs.rusd !== "1000000") throw new Error("Unexpected debit");
      await c.watch(bound);
      const id = bound.binding.channel_id;
      window.spent = true;
      const conflict = await fault(() => c.reconcile(point()));
      window.spent = false;
      window.unreachable = true;
      const offline = await c.reconcile(point());
      window.unreachable = false;
      const blockedReview = await fault(() => client.reviewOpening(id));
      if (conflict !== "ChainConflict" || offline.problem?.reason !== "ChainConflict" ||
          blockedReview !== "SignerConflict") throw new Error("Unresolved conflict allowed a signing review");
      await c.reconcile(point());
      for (let i = 0; i < 2; i++) {
        const reviewed = await client.reviewOpening(id);
        await client.submitOpening(reviewed.ticket);
      }
      window.spent = true;
      const blocked = await fault(() => c.walletRequest(point()));
      const frozen = point();
      window.spent = false;
      if (blocked !== "ChainConflict" || frozen.stage !== "ProposalVerified" ||
          frozen.problem?.reason !== "ChainConflict") throw new Error("Spent input did not block wallet approval");
      const wallet = await c.walletRequest(point());
      sessionStorage.setItem("synthetic-digest", await digest(wallet.continuation));
      return [bound, point()];
    });
    expect(counts()).toMatchObject({ opens: 1, signatures: 2 });
    expect(verified.map(p => p.stage)).toEqual(["ProposalVerified", "AwaitingWalletSignature"]);
    await restore();
    await install();
    const interrupted = await page.evaluate(async () => {
      const c = client.channel;
      const { continuation } = await c.walletRequest(point());
      const same = await digest(continuation) === sessionStorage.getItem("synthetic-digest");
      sessionStorage.removeItem("synthetic-digest");
      const save = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function () { this.transaction.abort(); };
      const error = await fault(() => c.recordFunding(point(), continuation, signed));
      IDBObjectStore.prototype.put = save;
      return { same, error, point: point() };
    });
    expect(interrupted).toEqual({ same: true, error: "StorageFailure", point: verified[1] });
    expect(counts().submissions).toBe(0);
    await restore();
    await install("submit_signed_funding_tx");
    const submitted = await page.evaluate(async () => {
      const c = client.channel;
      const old = point();
      const { continuation } = await c.walletRequest(old);
      const recorded = await c.recordFunding(old, continuation, signed);
      const stale = await fault(() => c.recordFunding(old, continuation, signed));
      const unprotected = await fault(() => c.submitFunding(point(), async () => null));
      const expired = await fault(() => c.submitFunding(point(), async p => {
        const lease = await monitor(p);
        lease.protected_until = Date.now() + 5000;
        const sign = crypto.subtle.sign.bind(crypto.subtle);
        crypto.subtle.sign = async (...args) => {
          const signature = await sign(...args);
          crypto.subtle.sign = sign;
          const clock = Date.now;
          Date.now = () => lease.protected_until;
          window.resetTime = () => { Date.now = clock; };
          return signature;
        };
        return lease;
      }));
      window.resetTime();
      const error = await fault(() => c.submitFunding(point(), monitor));
      return { recorded, stale, unprotected, expired, error, point: point() };
    });
    expect(submitted.recorded.stage).toBe("FundingDispatchRecorded");
    expect(submitted.stale).toBe("SignerConflict");
    expect(submitted.unprotected).toBe("ProtectionUnavailable");
    expect(submitted.expired).toBe("ProtectionUnavailable");
    expect(submitted.error).toBe("Unavailable");
    expect(submitted.point.problem.reason).toBe("UnknownOutcome");
    expect(counts().submissions).toBe(1);
    await restart();
    await restore();
    await install();
    const offline = await page.evaluate(async () => {
      window.mined = true;
      return client.channel.submitFunding(point(), monitor);
    });
    expect(offline.stage).toBe("ChannelPending");
    goOnline();
    const [ready, repeat, interruptedReady, stale, waited, closing] = await page.evaluate(async () => {
      const c = client.channel;
      const ready = await c.reconcile(point(), monitor);
      const repeat = await c.reconcile(point(), monitor);
      const review = await c.reviewClose(point(), 1000, c.profile.funding.policy.funding_deps);
      window.unreachable = true;
      const stopped = await c.reconcile(point(), monitor);
      window.unreachable = false;
      // Reject a stale caller. A fresh call can clear the outage during the
      // close itself when the binding, payouts and fee still match.
      const stale = await fault(() => c.close(ready, { force: false, review }, monitor));
      // This peer stays silent. Waiting must end with an explicit pending result.
      const waited = await fault(() => c.close(point(), { force: false, review }, monitor));
      return [ready, repeat, stopped, stale, waited, point()];
    });
    expect(repeat).toEqual(ready);
    expect(ready.stage).toBe("ChannelReady");
    expect(interruptedReady).toMatchObject({ stage: "ChannelReady", binding: ready.binding,
      problem: { status: "Recoverable", reason: "UnknownOutcome" } });
    expect(stale).toBe("SignerConflict");
    expect(waited).toBe("RecoveryRequired");
    expect(closing.stage).toBe("Closing");
    expect(counts().closingPolls).toBeGreaterThan(1);
    expect(counts()).toMatchObject({ opens: 1, submissions: 1, closes: 1 });
    const states = [lost.point, ...verified, submitted.recorded, submitted.point, offline, ready, closing];
    expect(states.every(p => validate(p) && p.operation === lost.point.operation && p.tenant === approval.tenant &&
      p.profile === "0x" + approval.profile)).toBe(true);
  });
});

for (const method of ["popup", "redirect"]) {
  test("JoyID " + method + " signs only the verified proposal and recovers one submission", async ({ baseURL }) => {
    const provider = await simulatedJoyId();
    await withChannel(baseURL, async ({ page, install, restore, counts, submitted, restart, goOnline }) => {
      await provider.install(page);
      await install("submit_signed_funding_tx");
      provider.mode = "wrongNetwork";
      expect(await page.evaluate(async () => {
        window.api = await window.loadJoyId();
        return fault(() => api.JoyIdWallet.connect());
      })).toBe("ScopeMismatch");
      provider.mode = "approve";
      const review = await page.evaluate(async () => {
        const c = client.channel;
        await client.register();
        window.wallet = await api.JoyIdWallet.connect();
        window.stale = true;
        const stale = await fault(() => wallet.open(c, point()));
        window.stale = false;
        if (stale !== "ChainConflict") throw new Error("Accepted missing dependency");
        const opened = await wallet.open(c, point());
        const { costs, outpoint, ticket } = await wallet.review(c, opened);
        await c.watch(opened);
        const blocked = await fault(() => wallet.sign(ticket));
        return { blocked, costs, outpoint, point: point() };
      });
      expect(review.blocked).toBe("RecoveryRequired");
      expect(review.costs).toMatchObject({ rusd: "1000000", reserve: "18100000000", wallet_fee: "4000",
        change_rusd: "500000", change: "21299996000" });
      expect(review.outpoint).toEqual({ tx_hash: review.point.binding.funding_tx_hash, index: "0x0" });
      expect(provider.prompts).toBe(0);
      await page.evaluate(async () => {
        const c = client.channel;
        for (let i = 0; i < 2; i++) {
          const reviewed = await client.reviewOpening(point().binding.channel_id);
          await client.submitOpening(reviewed.ticket);
        }
        window.approve = async mode => {
          const review = await wallet.review(c, point());
          const pending = wallet.sign(review.ticket, mode);
          if (await fault(() => wallet.sign(review.ticket, mode)) !== "Busy") throw new Error("Concurrent approval");
          return pending;
        };
      });
      if (method === "popup") {
        const stale = await page.evaluate(async () => {
          const { ticket } = await wallet.review(client.channel, point());
          await client.logout();
          await fault(() => client.register());
          if (!client.status.expires) throw new Error("Session was not renewed");
          return fault(() => wallet.sign(ticket));
        });
        expect(stale).toBe("SignerConflict");
        expect(provider.prompts).toBe(0);
        for (const [mode, reason] of [["reject", "SignatureRejected"], ["wrongChallenge", "ScopeMismatch"],
          ["wrongSignature", "ScopeMismatch"], ["reorder", "SignerConflict"],
          ["peerWitness", "SignerConflict"], ["extraField", "UnknownData"]]) {
          provider.mode = mode;
          expect(await page.evaluate(() => fault(() => approve("popup"))), mode).toBe(reason);
          expect(await page.evaluate(() => point().stage)).toBe("AwaitingWalletSignature");
          expect(counts().submissions).toBe(0);
        }
        provider.mode = "approve";
        await page.evaluate(async () => {
          const { ticket } = await wallet.review(client.channel, point());
          await wallet.disconnect();
          if (await fault(() => wallet.sign(ticket)) !== "SignerConflict") throw new Error("Retired review");
          wallet = await api.JoyIdWallet.connect();
          await approve("popup");
        });
      } else {
        await Promise.all([
          page.waitForURL(url => url.searchParams.has("joyid-redirect"), { timeout: 15_000 }),
          page.evaluate(() => approve("redirect")),
        ]);
        await page.evaluate(async () => {
          const { takeJoyIdReturn } = await window.loadJoyId();
          const url = new URL(location.href);
          window.finish = takeJoyIdReturn();
          if (location.search || takeJoyIdReturn()) throw new Error("Unconsumed callback");
          const payload = new URLSearchParams(url.searchParams.get("_data_"));
          const data = JSON.parse(payload.get("data"));
          const wrongType = new URLSearchParams(payload);
          wrongType.set("type", "Auth");
          const duplicate = new URLSearchParams(payload);
          duplicate.append("type", "SignMessage");
          for (const value of [wrongType, duplicate]) {
            url.searchParams.set("_data_", "?" + value);
            history.replaceState(null, "", url);
            try {
              takeJoyIdReturn();
              throw new Error("Unexpected callback accepted");
            } catch (e) {
              if (e.reason !== "UnknownData" || location.search) throw new Error("Invalid callback handling");
            }
          }
          const changed = change => {
            payload.set("data", JSON.stringify({ ...data, ...change }));
            url.searchParams.set("_data_", "?" + payload);
            history.replaceState(null, "", url);
            return takeJoyIdReturn();
          };
          window.mismatch = changed({ state: "0".repeat(64) });
          window.otherAddress = changed({ address: "ckt1invalid" });
        });
        await restore(false);
        await install("submit_signed_funding_tx");
        expect(await page.evaluate(async () => {
          const c = client.channel;
          const mismatchError = await fault(() => mismatch(c));
          const wrongAccount = await fault(() => otherAddress(c));
          window.genesis = "0x" + "ff".repeat(32);
          const wrong = await fault(() => finish(c));
          window.genesis = null;
          window.altered = true;
          const changed = await fault(() => finish(c));
          window.altered = false;
          await finish(c);
          return [mismatchError, wrongAccount, wrong, changed, await fault(() => finish(c))];
        })).toEqual(["SignerConflict", "ScopeMismatch", "ScopeMismatch", "ChainConflict", "SignerConflict"]);
      }
      const prompts = provider.prompts;
      expect(await page.evaluate(() => point().stage)).toBe("FundingDispatchRecorded");
      expect(counts().submissions).toBe(0);
      expect(await page.evaluate(() => fault(() => client.channel.submitFunding(point(), monitor)))).toBe("Unavailable");
      expect(counts()).toMatchObject({ opens: 1, signatures: 2, submissions: 1 });
      await restart();
      await restore();
      await install();
      goOnline();
      const recovered = await page.evaluate(async tx => {
        window.signed = tx;
        signed.witnesses[2] = "0x4455";
        window.mined = true;
        return client.channel.reconcile(point(), monitor);
      }, submitted());
      expect(recovered).toMatchObject({ stage: "ChannelReady", binding: review.point.binding });
      expect(counts().submissions).toBe(1);
      expect(provider.prompts).toBe(prompts);
    }, provider.wallet);
  });
}
