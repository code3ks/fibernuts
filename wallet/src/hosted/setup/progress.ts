import type { Checkpoint, FundingReview, PaymentView } from "../channel";
import type { Phase } from "../client";
import type { WalletError, fundingPlan } from "../funding-wallet";
import type { OpeningIntent, SignerFault } from "../profile";
import type { SetupConfig, WalletId } from "./config";

export type SetupFault = SignerFault | WalletError["reason"] | "WalletMismatch" | "InvalidAmount";

export interface Progress {
  config?: Omit<SetupConfig, "monitor">;
  unconfigured?: boolean;
  choices?: WalletId[];
  account?: { provider: WalletId; address: string; supportsFunding: boolean };
  phase?: Phase;
  connected: boolean;
  expiry?: number | null;
  intent?: OpeningIntent | null;
  point?: Checkpoint | null;
  attempted?: boolean;
  renewalPending?: boolean;
  enrollment?: boolean;
  another?: boolean;
  estimate?: ReturnType<typeof fundingPlan>;
  review?: FundingReview;
  approval?: "exit" | "peer" | "replay" | "wallet";
  checked?: boolean;
  pendingReturn?: boolean;
  readyUntil?: number;
  busy?: Action;
  paying?: boolean;
  payment?: PaymentView | null;
  balances?: { local: string; remote: string } | null;
  fault?: SetupFault;
}

export type Action = "load" | "connect" | "create" | "register" | "estimate" | "edit" | "propose"
  | "resume" | "renew" | "review" | "exit" | "peer" | "replay" | "wallet" | "redirect"
  | "submit" | "check" | "disconnect" | "decline" | "retryReturn" | "another" | "sync";

export function parsePrincipal(text: string) {
  const parts = /^(0|[1-9]\d{0,30})(?:\.(\d{1,8}))?$/.exec(text.trim());
  if (!parts) return null;
  const value = BigInt(parts[1] + (parts[2] ?? "").padEnd(8, "0"));
  return value > 0n && value < 1n << 128n ? value.toString() : null;
}

// Both shannons and Pudge RUSD base units have eight decimals. Never round a
// fee to the two decimals used for Cashu balances.
export function exact(value: string | bigint | number) {
  const digits = BigInt(value).toString().padStart(9, "0");
  const fraction = digits.slice(-8).replace(/0+$/, "").padEnd(2, "0");
  return digits.slice(0, -8) + "." + fraction;
}

export function terminal(point?: Checkpoint | null) {
  return point?.stage === "Closed" || point?.problem?.status === "Failed";
}

export function afterSigning(point?: Checkpoint | null) {
  return !!point && ["FundingDispatchRecorded", "FundingSubmitted", "ChannelPending", "ChannelReady",
    "Closing", "Closed"].includes(point.stage);
}

export function ready(view: Progress, now: number) {
  return view.phase === "SignerReady" && view.point?.stage === "ChannelReady" && !view.point.problem && !view.fault && !view.busy &&
    (view.readyUntil ?? 0) > now && (view.expiry ?? 0) > now;
}

export function needsAccess(view: Progress, now: number) {
  return !!view.phase && (!view.expiry || view.expiry <= now ||
    ["SignedOut", "AuthExpired", "RegistrationPending", "ReapprovalRequired"].includes(view.phase));
}

export function nextAction(view: Progress, now: number): Action {
  const { intent, phase } = view;
  const point = view.another && terminal(view.point) ? null : view.point;
  if (!view.config) return "load";
  if (view.fault === "StorageFailure" || view.fault === "Busy") return "load";
  if (point?.stage === "Closed" && view.payment && !view.payment.finished) {
    return needsAccess(view, now) ? "register" : "check";
  }
  if (terminal(point)) return "another";
  if (view.pendingReturn) return "retryReturn";
  if (needsAccess(view, now)) return "register";
  if (afterSigning(point)) {
    if (point?.stage !== "FundingDispatchRecorded" || !view.checked || !view.review ||
        (view.readyUntil !== undefined && view.readyUntil <= now) ||
        point.problem?.reason === "ChainConflict") return "check";
    return intent && intent.expires <= now ? "renew" : view.renewalPending ? "sync" : "submit";
  }
  if (point && intent && intent.expires <= now) return "renew";
  if (view.renewalPending && point?.binding) return "sync";
  if (point?.stage === "FundingReview" && view.attempted) return "resume";
  if (!view.connected) return "connect";
  if (!phase) return "create";
  if (!point) return view.estimate ? "propose" : "estimate";
  if (point.stage === "ProposalVerified" || point.stage === "AwaitingWalletSignature") {
    return view.approval ?? "review";
  }
  return "resume";
}

export function permitted(s: Progress, action: Action, now: number) {
  if (s.busy || s.paying) return false;
  const next = nextAction(s, now);
  switch (action) {
    case "disconnect": return s.connected;
    case "edit": return next === "propose";
    case "redirect": return next === "wallet" && s.config?.provider === "joyid";
    case "resume": return next === "resume" || (next === "renew" && !!s.attempted);
    case "decline": return s.point?.stage === "FundingReview" && !s.attempted && !terminal(s.point);
    case "check": return !!s.point?.binding && !terminal(s.point);
    default: return action === next;
  }
}
