import { HttpResponseError, NetworkError } from "@cashu/cashu-ts";
import { SignerError } from "../profile";

export type Retry = "network" | "lsp" | "chain" | "mint" | "pending" | "protection" | "slow";

export function retryFor(error: unknown): Retry | undefined {
  if (error instanceof SignerError) {
    switch (error.reason) {
      case "Unavailable": return error.service === "proposal" ? undefined : error.service ?? "network";
      case "RecoveryRequired": return "pending";
      case "ProtectionUnavailable": return "protection";
      case "SlowDown": return "slow";
    }
  }
  if (error instanceof HttpResponseError) {
    if (error.status === 429) return "slow";
    if (error.status === 408 || error.status >= 500) return "mint";
  }
  if (error instanceof NetworkError) return "mint";
  if (error instanceof DOMException && ["TimeoutError", "NetworkError"].includes(error.name)) return "network";
}

export function retryMessage(retry?: Retry) {
  switch (retry) {
    case "lsp": return "Waiting for the channel service. Retrying automatically.";
    case "chain": return "Waiting for the CKB network. Retrying automatically.";
    case "mint": return "Waiting for the mint. Retrying automatically.";
    case "network": return "Connection interrupted. Retrying automatically.";
    case "slow": return "Too many requests. Retrying in a minute.";
    default: return "Checking automatically.";
  }
}

export function checkDelay(retry: Retry | undefined, attempts: number, balanced: boolean) {
  if (retry === "slow") return 60_000;
  if (retry === "protection") return 15_000;
  if (retry) return Math.min(30_000, 2_000 * 2 ** Math.min(4, Math.max(0, attempts - 1)));
  // The mint may observe payment just after the final signed balance.
  // Check promptly, then return to the normal cadence on a longer delay.
  return balanced ? Math.min(12_000, 1_000 * 2 ** Math.min(4, attempts)) : 3_000;
}

// Exactly one check may run per schedule. A tab can be frozen without ever going offline.
export function scheduleCheck(delay: number, run: () => void) {
  let used = false;
  const due = Date.now() + delay;
  const check = () => {
    if (used || document.hidden || !navigator.onLine) return;
    window.clearTimeout(timer);
    const remaining = due - Date.now();
    if (remaining > 0) {
      timer = window.setTimeout(check, remaining);
      return;
    }
    used = true;
    run();
  };
  let timer = window.setTimeout(check, delay);
  window.addEventListener("pageshow", check);
  window.addEventListener("online", check);
  document.addEventListener("visibilitychange", check);
  return () => {
    used = true;
    window.clearTimeout(timer);
    window.removeEventListener("pageshow", check);
    window.removeEventListener("online", check);
    document.removeEventListener("visibilitychange", check);
  };
}
