import { afterEach, describe, expect, it, vi } from "vitest";
import { createSettlementContext } from "../../domain/settlement-context";
import { PUBLIC_RUSD_MINT } from "../../lib/mint-profiles";
import { script } from "../chain";
import type { Checkpoint, FundingReview } from "../channel";
import { PUDGE, RUSD } from "../profile";
import { protectionMonitor, supportsSetup } from "./config";
import { actionLabel, currentIssue, guidance, problemMessage } from "./guidance";
import { exact, nextAction, parsePrincipal, permitted, ready, watchingChannel, type Progress } from "./progress";

const binding = { funding_tx_hash: "funding", channel_id: "channel" };
const point: Checkpoint = { stage: "ProposalVerified", operation: "operation", binding,
  version: 1, profile: "profile", revision: 1, tenant: "tenant" };
const profile = { mint: PUBLIC_RUSD_MINT, unit: "rusd" as const, asset: RUSD, origin: "https://lsp.invalid",
  chain: PUDGE, wallet: RUSD, shutdown: RUSD, node: "node" };
const intent = { operation: point.operation, expires: 200, counterparty: profile.node, asset: RUSD,
  amount: "1000000", tenant: point.tenant, chain: PUDGE };
const view: Progress = { point, intent, connected: true, phase: "SignerReady", expiry: 300,
  config: { address: "address", profile, preview: true, provider: "joyid" } };

describe("hosted setup", () => {
  it("keeps testnet RUSD and CKB values exact, including the smallest fee and the u128 limit", () => {
    for (const invalid of ["0", ".", "+1", "-2", "03", "1e-8", "0.000000001", "1.", "3,50", exact(1n << 128n)]) {
      expect(parsePrincipal(invalid)).toBeNull();
    }
    for (const value of [1n, 4000n, 1000000n, (1n << 128n) - 1n]) {
      expect(parsePrincipal(exact(value))).toBe(value.toString());
    }
    expect(exact("0x1")).toBe("0.00000001");
    expect(exact(18_100_004_000)).toBe("181.00004");
  });

  it("requires the exact operator-declared Pudge RUSD profile and issuer", () => {
    const ctx = createSettlementContext({ mintUrl: profile.mint, unit: "rusd",
      operatorDeclaration: { mintUrl: profile.mint, network: "CKB Testnet / Fiber", assetTypeScript: RUSD } });
    for (const value of ["CKB Testnet", "CKB Testnet / Fiber", "Pudge Testnet / Fiber"]) {
      expect(supportsSetup(profile.mint, { ...ctx, network: { ...ctx.network!, value } })).toBe(true);
    }
    expect(supportsSetup(profile.mint, { ...ctx, network: { value: "CKB Testnet", source: "mint_response" } })).toBe(false);
    expect(supportsSetup(profile.mint, { ...ctx, network: { ...ctx.network!, value: "CKB Testnet (dev)" } })).toBe(false);
    expect(supportsSetup(profile.mint, { ...ctx, network: { ...ctx.network!, value: "CKB Testnet" },
      assetTypeScript: undefined })).toBe(false);
    expect(supportsSetup("https://susd.fibernuts.xyz", ctx)).toBe(false);
    expect(supportsSetup(profile.mint, { ...ctx, network: { ...ctx.network!, value: "Mainnet" } })).toBe(false);
    expect(supportsSetup(profile.mint, { ...ctx, unit: { ...ctx.unit, value: "SUSD" } })).toBe(false);
    expect(supportsSetup(profile.mint, { ...ctx, assetTypeScript: { source: "mint_response", value: RUSD } })).toBe(false);
    expect(supportsSetup(profile.mint, { ...ctx, assetTypeScript: { source: "operator_configuration",
      value: { ...RUSD, args: "0x00" } } })).toBe(false);
  });

  it("fences approvals while busy, after a lost opening, or past either deadline", () => {
    const approved = { ...view, approval: "wallet" as const };
    expect(permitted(approved, "wallet", 199)).toBe(true);
    expect(permitted({ ...approved, busy: "wallet" }, "wallet", 199)).toBe(false);
    expect(nextAction(approved, 200)).toBe("renew");
    expect(nextAction(approved, 300)).toBe("register");
    expect(nextAction({ ...approved, renewalPending: true }, 199)).toBe("sync");
    const pending = { ...view, point: { ...point, stage: "FundingReview" as const, binding: undefined } };
    expect(permitted(pending, "decline", 100)).toBe(true);
    const attempted = { ...pending, attempted: true, connected: false };
    expect(permitted(attempted, "decline", 100)).toBe(true);
    expect(permitted(attempted, "resume", 200)).toBe(true);
    expect(nextAction(attempted, 199)).toBe("resume");
    expect(problemMessage("Unavailable", attempted)).toMatch(/Resume to check the same request/);
    expect(problemMessage("Unavailable", { ...attempted, unavailableService: "chain" })).toMatch(/verify the inputs/);
    expect(problemMessage("Unavailable", { ...attempted, unavailableService: "proposal" }))
      .toMatch(/prepare the funding transaction.*5 minutes.*same request/);
    expect(guidance({ ...view, busy: "review" }, "review", false)[0]).toBe("Preparing wallet approval");
    expect(nextAction({ ...view, pendingReturn: true }, 100)).toBe("retryReturn");
  });

  it("shows the current opening step instead of a stale warning while rechecking", () => {
    const saved: Progress = { ...view, point: { ...point, problem: { status: "Recoverable", reason: "ScopeMismatch" } } };
    expect(currentIssue(saved)).toBe("ScopeMismatch");
    for (const busy of ["resume", "propose", "renew", "sync", "review"] as const) {
      expect(currentIssue({ ...saved, busy })).toBeUndefined();
      expect(currentIssue({ ...saved, busy, fault: "ChainConflict" })).toBe("ChainConflict");
    }
    expect(guidance({ ...saved, busy: "propose" }, "resume", false)[0]).toBe("Preparing your proposal");
    expect(guidance({ ...saved, busy: "renew" }, "renew", false)[0]).toBe("Checking the saved opening");
    expect(guidance({ ...saved, busy: "estimate" }, "estimate", false)[0]).toBe("Checking your funds");
  });

  it("keeps a quote and an automatic channel refresh distinct from a manual status check", () => {
    const funded: Progress = { ...view, point: { ...point, stage: "ChannelReady" } };
    expect(guidance({ ...funded, paying: "review" }, "check", false)[0]).toBe("Reviewing transfer");
    expect(guidance(funded, "check", false, true)[0]).toBe("Refreshing channel status");
    expect(guidance(funded, "check", false)[0]).toBe("Check channel readiness");
    expect(guidance(funded, "check", true)[0]).toBe("Channel ready");
  });

  it("keeps a shallow or conflicting closing payout unverified", () => {
    const closing = { ...view, point: { ...point, stage: "Closing" as const } };
    expect(problemMessage("ChainConflict", closing)).toMatch(/unverified.*more confirmations.*chain data/);
    expect(problemMessage("ChainConflict", view)).toMatch(/original transaction/);
    expect(nextAction(closing, 100)).toBe("check");
    expect(ready(closing, 100)).toBe(false);
  });

  it("offers same-tab signing only for an approved JoyID review", () => {
    const signing = { ...view, approval: "wallet" as const, point: { ...point, stage: "AwaitingWalletSignature" as const } };
    expect(permitted(signing, "redirect", 100)).toBe(true);
    for (const provider of ["rei", "utxoGlobal"] as const) {
      const native = { ...signing, config: { ...view.config!, provider } };
      expect(permitted(native, "wallet", 100)).toBe(true);
      expect(permitted(native, "redirect", 100)).toBe(false);
      expect(permitted({ ...native, connected: false }, "wallet", 100)).toBe(false);
    }
  });

  it("never offers a fresh signature for signed bytes, including through reload and recovery", () => {
    const saved: Progress = { ...view, connected: false, point: { ...point, stage: "FundingDispatchRecorded" } };
    expect(nextAction(saved, 100)).toBe("check");
    const retry = { ...saved, checked: true, review: { binding, intent } as FundingReview, readyUntil: 150 };
    expect(nextAction(retry, 100)).toBe("submit");
    expect(nextAction(retry, 150)).toBe("check");
    for (const stage of ["FundingSubmitted", "ChannelPending", "Closing"] as const) {
      expect(nextAction({ ...retry, point: { ...point, stage } }, 100)).toBe("check");
    }
  });

  it("separates a peer cancellation from proof that the signer never released funding", () => {
    const saved: Progress = { ...view, stopped: true, point: { ...point, stage: "FundingDispatchRecorded" } };
    expect(nextAction(saved, 100)).toBe("check");
    expect(guidance(saved, "check", false)[1]).toMatch(/earlier submission/);
    for (const stage of ["ProposalVerified", "AwaitingWalletSignature", "FundingDispatchRecorded"] as const) {
      const problem: Checkpoint["problem"] = { status: "Failed",
        reason: stage === "FundingDispatchRecorded" ? "FundingAborted" : "OpeningRejected" };
      const stopped = { ...view, point: { ...point, stage, problem } };
      expect(nextAction(stopped, 100)).toBe("another");
      expect(guidance(stopped, "another", false)[0]).toBe("Funding stopped");
      expect(permitted(stopped, "check", 100)).toBe(false);
      expect(permitted(stopped, "submit", 100)).toBe(false);
    }
    expect(problemMessage("RecoveryRequired", view)).toMatch(/same proposal/);
  });

  it("requires a live, unexpired, problem-free observation for readiness", () => {
    const observed: Progress = { ...view, point: { ...point, stage: "ChannelReady" }, readyUntil: 180 };
    expect(ready(observed, 179)).toBe(true);
    expect(ready(observed, 180)).toBe(false);
    expect(ready({ ...observed, readyUntil: undefined }, 100)).toBe(false);
    expect(ready({ ...observed, phase: "SignedOut" }, 100)).toBe(false);
    expect(ready({ ...observed, expiry: 100 }, 100)).toBe(false);
    expect(ready({ ...observed, point: { ...observed.point!, problem: {
      status: "Recoverable", reason: "ProtectionUnavailable" } } }, 100)).toBe(false);
  });

  it("tracks automatic channel checks across request gaps and stops at a decision or fault", () => {
    for (const stage of ["FundingSubmitted", "ChannelPending", "Closing", "ChannelReady"] as const) {
      const pending: Progress = { ...view, point: { ...point, stage } };
      expect(watchingChannel(pending, 100)).toBe(true);
      expect(watchingChannel({ ...pending, busy: "check" }, 100)).toBe(true);
      expect(watchingChannel({ ...pending, busy: "reviewClose" }, 100)).toBe(false);
      expect(watchingChannel({ ...pending, fault: "Unavailable" }, 100)).toBe(false);
      expect(watchingChannel({ ...pending, paying: "check" }, 100)).toBe(false);
      expect(watchingChannel(pending, 300)).toBe(false);
    }
    expect(watchingChannel({ ...view, point: { ...point, stage: "ChannelReady" }, readyUntil: 150 }, 100)).toBe(false);
    expect(watchingChannel({ ...view, point: { ...point, stage: "FundingDispatchRecorded" } }, 100)).toBe(false);
    expect(watchingChannel(view, 100)).toBe(false);
  });

  it("describes the active task even when its one-use wallet approval has already been cleared", () => {
    expect(guidance({ ...view, busy: "wallet" }, "review", false)[0]).toMatch(/Waiting for JoyID/);
    const signed: Progress = { ...view, busy: "submit", point: { ...point, stage: "FundingDispatchRecorded" } };
    expect(guidance(signed, "check", false)[0]).toBe("Submitting funding");
    expect(actionLabel("submit", signed)).toBe("Submitting funding");
    expect(permitted(signed, "submit", 100)).toBe(false);
    expect(guidance({ ...view, busy: "confirmClose" }, "check", false)[0]).toBe("Closing the channel");
  });

  it("keeps a closed channel's unfinished transfer accessible across credential expiry", () => {
    const payment = { id: "synthetic", mintKey: "node", amount: 1, inbound: true, hash: "hash",
      expires: 160, fee: "0", status: "Paid" as const, prepared: "digest", signedUpdates: 8,
      released: true, balanced: true, finished: false };
    const closed: Progress = { ...view, point: { ...point, stage: "Closed" }, payment };
    expect(permitted(closed, "another", 250)).toBe(false);
    expect(permitted(closed, "register", 300)).toBe(true);
    expect(permitted({ ...closed, payment: { ...payment, finished: true } }, "another", 300)).toBe(true);
  });

  it("requires a separate decision to force a stalled close and stops after a signature or spend", () => {
    const closing = { accepted: true, signed: false, force: false, spent: false };
    const stalled: Progress = { ...view, point: { ...point, stage: "Closing" }, closing };
    expect(permitted(stalled, "reviewForce", 100)).toBe(true);
    expect(permitted(stalled, "reviewClose", 100)).toBe(false);
    expect(permitted(stalled, "confirmForce", 100)).toBe(false);
    expect(permitted(stalled, "reviewPayout", 100)).toBe(false);
    expect(permitted({ ...stalled, forceReview: true }, "confirmForce", 100)).toBe(true);
    expect(watchingChannel({ ...stalled, forceReview: true }, 100)).toBe(false);
    expect(permitted({ ...stalled, closing: { ...closing, accepted: false } }, "reviewClose", 100)).toBe(true);
    for (const change of [{ signed: true }, { spent: true }, { force: true }]) {
      expect(permitted({ ...stalled, closing: { ...closing, ...change }, forceReview: true }, "confirmForce", 100)).toBe(false);
    }
    const peer: Progress = { ...view, point: { ...point, stage: "ChannelReady",
      problem: { status: "Recoverable", reason: "PeerClosing" } } };
    expect(permitted(peer, "reviewClose", 100)).toBe(true);
    expect(ready(peer, 100)).toBe(false);
  });

  it("checks the unique wallet payout, pending payment and delayed exit expiry before approval", () => {
    const observed: Progress = { ...view, point: { ...point, stage: "ChannelReady" }, readyUntil: 180 };
    expect(permitted(observed, "reviewClose", 179)).toBe(true);
    expect(permitted(observed, "reviewClose", 180)).toBe(false);
    const output = { lock: script(profile.shutdown), type: script(RUSD), capacity: "0x435ddee00" };
    const transaction = { inputs: [], outputs: [output], outputs_data: ["0x" + "00".repeat(16)],
      version: "0x0", witnesses: [], header_deps: [], cell_deps: [] };
    const exit = { transaction, local_fee: 1, remote_fee: 0, fee_rate: 2000 };
    expect(permitted({ ...observed, exit }, "confirmClose", 100)).toBe(true);
    const duplicate = { ...exit, transaction: { ...transaction, outputs: [output, output] } };
    expect(permitted({ ...observed, exit: duplicate }, "confirmClose", 100)).toBe(false);
    const closing: Progress = { ...view, point: { ...point, stage: "Closing" },
      exit: { transaction, fee_rate: 2000, request_id: "payout", expires_at_ms: 130, fee: 200 } };
    expect(permitted(closing, "confirmPayout", 129)).toBe(true);
    expect(permitted(closing, "confirmPayout", 130)).toBe(false);
    expect(permitted({ ...closing, exit: undefined }, "reviewClose", 100)).toBe(false);
  });
});

describe("independent protection monitor", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("sends only public identifiers and rejects replayed, unrelated or stale evidence", async () => {
    const origin = "https://monitor.invalid";
    const monitor = protectionMonitor(origin);
    const signal = new AbortController().signal;
    const protected_until = Date.now() + 60_000;
    const requests: RequestInit[] = [];
    let reply: Record<string, unknown> = {};
    vi.stubGlobal("fetch", vi.fn(async (url, options) => {
      expect(url).toBe(origin + "/v1/protection");
      const body = JSON.parse(options.body);
      requests.push(options);
      return Response.json({ ...body, protected_until, ...reply });
    }));
    expect(await monitor(point, signal)).toEqual({ binding, operation: point.operation, protected_until });
    expect(requests[0]).toMatchObject({ credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
      method: "POST", headers: { "Content-Type": "application/json" } });
    const sent = JSON.parse(String(requests[0].body));
    expect(sent).toEqual({ binding, operation: point.operation, challenge: expect.stringMatching(/^[0-9a-f]{64}$/) });
    for (reply of [{ challenge: sent.challenge }, { operation: "other" }, { binding: { ...binding, channel_id: "other" } },
      { binding: { ...binding, funding_tx_hash: "other" } }, { protected_until: Date.now() }, { extra: true }]) {
      expect(await monitor(point, signal)).toBeNull();
    }
  });
});
