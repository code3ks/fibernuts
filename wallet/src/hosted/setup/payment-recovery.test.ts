import { HttpResponseError, NetworkError } from "@cashu/cashu-ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SignerError } from "../profile";
import { checkDelay, retryFor, retryMessage, scheduleCheck } from "./payment-recovery";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function browser() {
  vi.useFakeTimers();
  const tab = Object.assign(new EventTarget(), { hidden: true });
  const page = Object.assign(new EventTarget(), { setTimeout, clearTimeout });
  const network = { onLine: true };
  vi.stubGlobal("window", page);
  vi.stubGlobal("document", tab);
  vi.stubGlobal("navigator", network);
  return { tab, page, network };
}

describe("automatic channel checks", () => {
  it("waits for the active connected page and coalesces wakeups", () => {
    const { tab, page, network } = browser();
    const run = vi.fn();
    const stop = scheduleCheck(2_000, run);
    vi.advanceTimersByTime(3_000);
    network.onLine = false;
    tab.hidden = false;
    tab.dispatchEvent(new Event("visibilitychange"));
    expect(run).not.toHaveBeenCalled();
    network.onLine = true;
    page.dispatchEvent(new Event("online"));
    page.dispatchEvent(new Event("pageshow"));
    tab.dispatchEvent(new Event("visibilitychange"));
    expect(run).toHaveBeenCalledOnce();
    stop();
  });

  it("resumes a suspended tab without bypassing backoff or running after account changes", () => {
    const { tab, page } = browser();
    const run = vi.fn();
    const stop = scheduleCheck(60_000, run);
    tab.hidden = false;
    page.dispatchEvent(new Event("pageshow"));
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60_000);
    expect(run).toHaveBeenCalledOnce();
    stop();
    const cancel = scheduleCheck(3_000, run);
    cancel();
    vi.advanceTimersByTime(10_000);
    page.dispatchEvent(new Event("pageshow"));
    expect(run).toHaveBeenCalledOnce();
  });

  it("keeps a future check scheduled when the browser timer fires before the deadline", () => {
    const { tab } = browser();
    tab.hidden = false;
    const run = vi.fn();
    const stop = scheduleCheck(3_000, run);
    vi.setSystemTime(Date.now() - 10);
    vi.advanceTimersByTime(3_000);
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(10);
    expect(run).toHaveBeenCalledOnce();
    stop();
  });

  it("checks a lagging mint promptly after balance confirmation without shortening rate limits", () => {
    expect([0, 1, 2, 3, 4, 10].map(i => checkDelay(undefined, i, true)))
      .toEqual([1000, 2000, 4000, 8000, 12000, 12000]);
    expect(checkDelay(undefined, 0, false)).toBe(3000);
    expect(checkDelay("slow", 0, true)).toBe(60_000);
    expect(checkDelay("protection", 0, true)).toBe(15_000);
  });

  it("backs off on transient failures and stops on invalid data or changed permission", () => {
    expect(retryFor(new SignerError("ProtectionUnavailable"))).toBe("protection");
    expect(retryFor(new SignerError("RecoveryRequired"))).toBe("pending");
    expect(retryFor(new SignerError("Unavailable"))).toBe("network");
    expect(retryMessage(retryFor(new SignerError("Unavailable", "lsp")))).toContain("channel service");
    expect(retryMessage(retryFor(new SignerError("Unavailable", "chain")))).toContain("CKB network");
    expect(retryMessage(retryFor(new NetworkError("offline")))).toContain("the mint");
    expect(retryFor(new HttpResponseError("busy", 503))).toBe("mint");
    expect(retryFor(new HttpResponseError("limit", 429))).toBe("slow");
    expect(checkDelay("slow", 1, false)).toBe(60_000);
    expect([1, 2, 3, 4, 5, 50].map(i => checkDelay("network", i, false)))
      .toEqual([2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
    for (const reason of ["SignerConflict", "StorageFailure", "AuthExpired", "ScopeMismatch",
      "UnknownData", "ChainConflict", "ReapprovalRequired", "SignedOut"] as const) {
      expect(retryFor(new SignerError(reason))).toBeUndefined();
    }
    expect(retryFor(new HttpResponseError("invalid", 400))).toBeUndefined();
    expect(retryFor(new Error("unexpected"))).toBeUndefined();
  });
});
