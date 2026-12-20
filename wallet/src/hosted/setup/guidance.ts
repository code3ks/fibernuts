import { walletNames } from "./config";
import type { Action, Progress, SetupFault } from "./progress";
import { terminal } from "./progress";

const labels: Record<Exclude<Action, "connect" | "disconnect" | "wallet">, string> = {
  load: "Retry setup", create: "Create device signer", register: "Register device",
  estimate: "Check funds", edit: "Edit amount", propose: "Request proposal", resume: "Resume proposal",
  renew: "Renew for 10 minutes", sync: "Retry saved approval", review: "Check proposal",
  exit: "Approve my commitment", peer: "Approve peer commitment", replay: "Resend saved signature",
  redirect: "Sign in the same tab", submit: "Submit saved funding to Fiber",
  check: "Check status", decline: "Cancel opening",
  retryReturn: "Check JoyID return again", another: "Start another setup",
};

function provider(view: Progress) {
  return view.config ? walletNames[view.config.provider] : "your wallet";
}

export function actionLabel(action: Exclude<Action, "connect">, view: Progress) {
  switch (action) {
    case "wallet": return "Sign with " + provider(view);
    case "disconnect": return "Disconnect " + provider(view);
    default: return labels[action];
  }
}

type Problem = SetupFault | "SignerUnavailable" | "UnknownOutcome";
export const problems: Record<Exclude<Problem, "ProviderDisconnected" | "SignatureRejected">, string> = {
  ProviderMissing: "Enable the selected CKB wallet in this browser and try again.",
  WalletTimeout: "The wallet timed out. Check the saved status before trying the same proposal again.",
  InvalidWalletResponse: "The wallet reply could not be verified. Return to the original testnet account.",
  WalletMismatch: "This account does not match the funding address. Choose the approved testnet account.",
  InvalidAmount: "Enter a positive RUSD amount with up to eight decimal places.",
  InsufficientRUSD: "Insufficient on-chain RUSD. Fund this testnet address or reduce the amount.",
  InsufficientCapacity: "Insufficient CKB. Add testnet CKB for the reserve, change and funding fee, then check again.",
  Unavailable: "The LSP or chain service is unreachable. Check your connection and retry here. A timeout can leave work pending.",
  ScopeMismatch: "Check the approved Pudge network, RUSD type script, wallet account and operator profile.",
  SignerConflict: "The device or channel records disagree. Keep browser data intact and check with the operator before retrying.",
  SignerUnavailable: "Return to the browser that holds your channel signer and check again.",
  StorageFailure: "Browser storage is unavailable. Use the original browser with storage enabled. Keep its data intact.",
  Busy: "Close the other tab using this device signer, then retry here.",
  SignedOut: "Register this same device again to resume.",
  AuthExpired: "Access expired. Register the original device again to continue.",
  ReapprovalRequired: "Ask the LSP operator to approve this device again, then retry registration.",
  UnknownData: "A reply could not be verified. Check the operator settings and retry the saved step.",
  RecoveryRequired: "The peer or signer still has work pending. Check again here and keep this device available.",
  UnknownOutcome: "The outcome is uncertain. Check the original transaction here. Never sign a replacement.",
  ChainConflict: "The chain data has changed. Keep this device and check the original transaction again before continuing.",
  ProtectionUnavailable: "Independent protection is unavailable. Contact the monitor operator and check again before proceeding.",
};

export function problemMessage(issue: Problem, view: Progress) {
  if (issue === "ProviderDisconnected") return view.config?.provider === "joyid"
    ? "JoyID did not connect. Allow pop-ups, open JoyID testnet and try again."
    : "Check that " + provider(view) + " is unlocked on CKB testnet. Reconnect the approved account.";
  if (issue === "SignatureRejected") return provider(view) + " declined the signature. Review this proposal again to continue.";
  return problems[issue];
}

export function guidance(view: Progress, action: Action, isReady: boolean): [string, string] {
  const stage = view.point?.stage;
  if (view.unconfigured) return ["Channel funding needs approval",
    "You can connect here. To fund a channel, share only your public CKB testnet address with the operator. Retry setup once your profile is ready."];
  if (view.payment && !view.payment.finished && (stage === "Closing" || stage === "Closed") && action !== "register") {
    return [stage === "Closing" ? "Waiting for settlement" : "Channel closed",
      "Check your saved transfer separately from the channel payout. Keep this browser data."];
  }
  if (terminal(view.point) && !view.another && action !== "register") {
    if (stage === "Closed") return ["Channel closed", "The signer confirmed the closing payout. Your ecash balance is separate."];
    switch (view.point?.problem?.reason) {
      case "FundingAborted": return ["Funding stopped", "A different confirmed transaction spent a funding input. Check your funding wallet."];
      case "OpeningRejected": return ["Opening rejected", "The peer stopped the opening before funding. You can start a new proposal."];
      default: return ["Opening cancelled", "The device stopped before sending an opening request."];
    }
  }
  if (view.payment && !view.payment.finished && action !== "register") {
    return ["Fiber channel", "Keep this browser data until your channel and mint both confirm the result."];
  }
  if (isReady) return ["Channel ready", view.config?.mintNode
    ? "Move RUSD between this channel and your browser’s ecash balance."
    : "Funding is confirmed, the peer is online and protection is current. Hosted payments are still disabled."];
  if (action === "check" && (stage === "ChannelPending" || stage === "ChannelReady") &&
      view.point?.problem?.reason === "ProtectionUnavailable") {
    return ["Waiting for protection", "Funding was confirmed. Recheck the monitor before relying on this channel."];
  }
  switch (action) {
    case "load": return view.fault ? ["Setup unavailable", "Keep your original browser data and retry here."]
      : ["Checking setup", "Checking the private profile and looking for a saved device signer."];
    case "connect": return ["Connect your wallet", (view.choices?.length ?? 0) > 1
      ? "Choose your approved testnet account from " + view.choices!.map(id => walletNames[id]).join(", ") + ". Connecting does not move funds."
      : "Use the approved " + provider(view) + " testnet account. Connecting does not move funds."];
    case "create": return ["Keep this device", "Create a channel signer in this browser. Your funding wallet alone cannot restore it. Clearing browser data can make funds inaccessible."];
    case "register": return view.enrollment
      ? ["Register this device", "Send the public enrollment file privately to your LSP operator. Once approved, register here with the same browser."]
      : ["Restore device access", "Register the same signer again with your LSP. Your saved funding stays linked to this device."];
    case "estimate": return ["Choose channel funds", "How much on-chain RUSD do you want to put into your private Fiber channel?"];
    case "propose": return ["Review the estimate", "Request a proposal for this amount. Approval lasts 10 minutes. You’ll review the final inputs and costs before signing."];
    case "resume": return ["Resume the opening", "Continue the saved channel request with the LSP. The amount and signer stay the same."];
    case "renew": return ["Opening approval expired", "Allow another 10 minutes for the same opening. This keeps the amount and existing signatures unchanged."];
    case "sync": return ["Confirm the saved approval", "The LSP has not confirmed the new deadline. Retry with the same expiry."];
    case "review": return ["Review channel funding", "Check the exact proposal and ask the peer which approval it needs next."];
    case "exit": return ["Approve your commitment", "Your device signs the recovery transaction for your side of this channel."];
    case "peer": return ["Approve the peer commitment", "Your device signs the peer’s opening commitment for these same terms."];
    case "replay": return ["Signature still requested", "The peer still requests this exact commitment. Resend the stored signature without signing again."];
    case "wallet": return ["Approve in " + provider(view), "Both channel commitments are in place. Your wallet signs the funding transaction. You’ll submit it separately."];
    case "retryReturn": return ["Check the wallet reply", "Keep this tab open while we verify the JoyID response against the saved proposal."];
    case "submit": return ["Funding signed", "Send the saved transaction to Fiber for broadcast. This can lock your RUSD and CKB. Only submit if the amounts match."];
    case "check":
      switch (stage) {
        case "FundingDispatchRecorded": return ["Signed funding saved", "Check whether Fiber received the transaction. Keep this browser and avoid signing a replacement."];
        case "FundingSubmitted": return ["Waiting for confirmations", "Funding was submitted. Check again for confirmation on CKB testnet."];
        case "ChannelPending": return ["Waiting for the peer", "Funding is confirmed. The peer, signer and protection must all be available before the channel is ready."];
        case "Closing": return ["Waiting for settlement", "A close is in progress. Keep monitoring until your wallet payout is confirmed."];
        default: return ["Check channel readiness", "Recheck the funding output, peer connection and independent protection. A saved status can be out of date."];
      }
    default: return ["Fiber channel", "Keep this page open until the current step finishes."];
  }
}
