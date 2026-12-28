import type { Checkpoint, CloseReview, FundingReview, PaymentView, PayoutReview } from "../channel";
import { matches, script } from "../chain";
import type { Phase } from "../client";
import type { WalletError, fundingPlan } from "../funding-wallet";
import type { OpeningIntent, SignerError, SignerFault, PublicIdentity } from "../profile";
import type { SetupConfig, WalletId } from "./config";

export type SetupFault = SignerFault | WalletError["reason"] | "WalletMismatch" | "InvalidAmount";

export type PaymentAction = "review" | "resume" | "refresh" | "confirm" | "change" | "cancel" | "check" | "auto";

export interface Progress {
  unavailableService?: SignerError["service"];
  config?: Omit<SetupConfig, "monitor">;
  selecting?: boolean;
  saved?: { profile: string; address: string }[];
  choices?: WalletId[];
  account?: { provider?: WalletId; name: string; address: string; supportsFunding: boolean };
  phase?: Phase;
  connected: boolean;
  expiry?: number | null;
  intent?: OpeningIntent | null;
  point?: Checkpoint | null;
  attempted?: boolean;
  renewalPending?: boolean;
  signingUp?: boolean;
  signInOnConnect?: boolean;
  signInUntil?: number;
  another?: boolean;
  estimate?: ReturnType<typeof fundingPlan>;
  review?: FundingReview;
  exit?: CloseReview | PayoutReview;
  closing?: PublicIdentity["closing"];
  forceReview?: boolean;
  approval?: "wallet";
  checked?: boolean;
  pendingReturn?: boolean;
  fundingCheckAt?: number;
  stopped?: boolean;
  readyUntil?: number;
  busy?: Exclude<Action, "connect">;
  background?: boolean;
  paying?: PaymentAction;
  payment?: PaymentView | null;
  balances?: { local: string; remote: string } | null;
  fault?: SetupFault;
}

export type Action = "load" | "connect" | "signIn" | "register" | "estimate" | "edit" | "propose"
  | "resume" | "renew" | "review" | "wallet" | "redirect"
  | "submit" | "check" | "disconnect" | "decline" | "retryReturn" | "another" | "sync"
  | "reviewClose" | "reviewPayout" | "confirmClose" | "confirmPayout" | "cancelExit" | "reviewForce" | "confirmForce";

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

export function walletOutput({ exit, config }: Progress) {
  if (!exit || !config) return;
  const { outputs, outputs_data } = exit.transaction;
  const { shutdown, asset } = config.profile;
  const indices = outputs.flatMap((o, i) =>
    matches(o.lock, script(shutdown)) && matches(o.type, script(asset)) ? [i] : []);
  if (indices.length !== 1 || !/^0x[0-9a-f]{32}$/.test(outputs_data[indices[0]])) return;
  return { capacity: outputs[indices[0]].capacity, data: outputs_data[indices[0]] };
}

export function afterSigning(point?: Checkpoint | null) {
  return !!point && ["FundingDispatchRecorded", "FundingSubmitted", "ChannelPending", "ChannelReady",
    "Closing", "Closed"].includes(point.stage);
}

export function ready(view: Progress, now: number) {
  return view.phase === "SignerReady" && view.point?.stage === "ChannelReady" && !view.point.problem && !view.fault && !view.busy &&
    (view.readyUntil ?? 0) > now && (view.expiry ?? 0) > now;
}

export function watchingChannel(view: Progress, now: number) {
  if (view.fault || (view.busy && view.busy !== "check") || view.paying ||
      (view.payment && !view.payment.finished) || !view.point?.binding || nextAction(view, now) !== "check") return false;
  return view.point.stage === "ChannelReady" ? !ready(view, now)
    : ["FundingSubmitted", "ChannelPending", "Closing"].includes(view.point.stage);
}

export function needsAccess(view: Progress, now: number) {
  return !!view.phase && (!view.expiry || view.expiry <= now ||
    ["SignedOut", "AuthExpired", "RegistrationPending", "ReapprovalRequired"].includes(view.phase));
}

export function nextAction(view: Progress, now: number): Action {
  const { intent, phase } = view;
  const point = view.another && terminal(view.point) ? null : view.point;
  if (!view.config) return view.selecting && !view.account?.supportsFunding ? "connect" : "load";
  if (view.signingUp) {
    if (!view.connected) return "connect";
    if (!view.signInUntil || view.signInUntil <= now || ["Unavailable", "SlowDown", "ChallengeExpired", "SignerConflict",
      "StorageFailure", "Busy", "ScopeMismatch"].includes(view.fault ?? "")) return "load";
    return "signIn";
  }
  if (view.fault === "StorageFailure" || view.fault === "Busy") return "load";
  if (point?.stage === "Closed" && view.payment && !view.payment.finished) {
    return needsAccess(view, now) ? "register" : "check";
  }
  if (terminal(point)) return "another";
  if (view.pendingReturn) return "retryReturn";
  if (needsAccess(view, now)) return "register";
  if (view.forceReview) return "confirmForce";
  if (view.exit) return "request_id" in view.exit ? "confirmPayout" : "confirmClose";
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
  if (!phase) return "signIn";
  if (!point) return view.estimate ? "propose" : "estimate";
  if (point.stage === "ProposalVerified" || point.stage === "AwaitingWalletSignature") {
    return view.approval ?? "review";
  }
  return "resume";
}

function canForceClose(s: Progress) {
  if (!s.point?.binding || s.point.problem?.reason === "ChainConflict" || (s.payment && !s.payment.finished)) return false;
  if (s.point.stage === "ChannelReady") return !!s.point.problem || !!s.fault;
  return s.point.stage === "Closing" && !!s.closing && !s.closing.spent && !s.closing.signed &&
    (!s.closing.force || !s.closing.accepted);
}

export function permitted(s: Progress, action: Action, now: number) {
  if (s.busy || s.paying) return false;
  const next = nextAction(s, now);
  switch (action) {
    case "reviewClose": return next === "check" && (!s.payment || s.payment.finished) && (ready(s, now) ||
      (s.point?.stage === "ChannelReady" && s.point.problem?.reason === "PeerClosing") ||
      (s.point?.stage === "Closing" && canForceClose(s) && !s.closing?.force && !s.closing?.accepted));
    case "reviewForce": return next === "check" && canForceClose(s);
    case "confirmForce": return action === next && canForceClose(s);
    case "reviewPayout": return next === "check" && s.point?.stage === "Closing" && s.closing?.spent !== false;
    case "cancelExit": return !!s.exit || !!s.forceReview;
    case "confirmClose": return action === next && (s.point?.stage === "ChannelReady" ||
      (s.point?.stage === "Closing" && canForceClose(s) && !s.closing?.force && !s.closing?.accepted)) &&
      !!walletOutput(s) && (!s.payment || s.payment.finished);
    case "confirmPayout": return action === next && s.point?.stage === "Closing" && !!s.exit &&
      "request_id" in s.exit && s.exit.expires_at_ms > now && !!walletOutput(s) && s.closing?.spent !== false &&
      (!s.exit.wallet_input || !!s.exit.replay || s.connected);
    case "disconnect": return s.connected;
    case "edit": return next === "propose";
    case "redirect": return next === "wallet" && s.config?.provider === "joyid";
    case "resume": return next === "resume" || (next === "renew" && !!s.attempted);
    case "decline": return s.point?.stage === "FundingReview" && !terminal(s.point) && (!s.attempted || !needsAccess(s, now));
    case "check": return !!s.point?.binding && !terminal(s.point);
    default: return action === next;
  }
}
