import { walletNames } from "./config";
import type { Action, Progress, SetupFault } from "./progress";
import { terminal } from "./progress";

const labels: Record<Exclude<Action, "connect" | "disconnect" | "wallet" | "signIn">, string> = {
  load: "Retry setup", register: "Reconnect channel",
  estimate: "Check funds", edit: "Edit amount", propose: "Request proposal", resume: "Resume proposal",
  renew: "Renew for 10 minutes", sync: "Retry saved approval", review: "Continue to wallet",
  redirect: "Sign in the same tab", submit: "Submit saved funding to Fiber",
  check: "Check status", decline: "Cancel opening",
  retryReturn: "Check JoyID return again", another: "Start another setup",
  reviewClose: "Close channel", confirmClose: "Confirm close", cancelExit: "Cancel",
  reviewForce: "Review force close", confirmForce: "Confirm force close",
  reviewPayout: "Check for a delayed payout", confirmPayout: "Confirm payout",
};

function provider(view: Progress) {
  return view.account?.name ?? (view.config ? walletNames[view.config.provider] : "your wallet");
}

export function actionLabel(action: Exclude<Action, "connect">, view: Progress) {
  switch (action) {
    case "check": return view.payment && !view.payment.finished ? "Check channel status" : labels.check;
    case "signIn": return (view.fault ? "Retry sign-in with " : "Sign in with ") + provider(view);
    case "submit": return view.busy === "submit" ? "Submitting funding" : labels.submit;
    case "load": return view.signingUp ? "Refresh sign-in" : labels.load;
    case "wallet": return "Sign and fund with " + provider(view);
    case "disconnect": return "Disconnect " + provider(view);
    default: return labels[action];
  }
}

type Problem = "PeerClosing" | SetupFault | "SignerUnavailable" | "UnknownOutcome";
export const problems: Record<Exclude<Problem, "ProviderDisconnected" | "SignatureRejected">, string> = {
  ChallengeExpired: "That sign-in request expired. Refresh it here to get a new message.",
  SlowDown: "Too many requests. Wait a minute and try again.",
  RouteCapacity: "The mint route cannot carry this amount right now. Try a smaller transfer or check again later.",
  ProviderMissing: "Enable the selected CKB wallet in this browser and try again.",
  PopupBlocked: "Your browser blocked JoyID. Allow pop-ups for this site and retry sign-in.",
  WalletTimeout: "The wallet timed out. Check the saved status before trying the same proposal again.",
  InvalidWalletResponse: "The wallet reply could not be verified. Return to the original testnet account.",
  WalletMismatch: "The wallet returned a different address. Check the selected account and reconnect.",
  InvalidAmount: "Enter a positive RUSD amount with up to eight decimal places.",
  InsufficientRUSD: "Insufficient on-chain RUSD. Fund this testnet address or reduce the amount.",
  InsufficientCapacity: "Insufficient CKB. Add testnet CKB for the reserve, change and funding fee, then check again.",
  InsufficientRecovery: "Keep at least 200 CKB in one plain CKB cell after funding. Add testnet CKB to this address and check again.",
  Unavailable: "The LSP or chain service is unreachable. Check your connection and retry here. A timeout can leave work pending.",
  ScopeMismatch: "Check the CKB testnet network, RUSD asset and selected wallet account.",
  SelectAccount: "Choose a saved account or reconnect the wallet you used for this channel.",
  SignerConflict: "The device or channel records disagree. Keep browser data intact and check with the operator before retrying.",
  SignerUnavailable: "Return to the browser that holds your channel signer and check again.",
  StorageFailure: "Browser storage is unavailable. Use the original browser with storage enabled. Keep its data intact.",
  Busy: "This account is open in another tab. Close that tab and retry, or choose a different wallet.",
  SignedOut: "Register this same device again to resume.",
  AuthExpired: "Access expired. Register the original device again to continue.",
  ReapprovalRequired: "This session is no longer authorized. Reconnect the original device to retry.",
  UnknownData: "A reply could not be verified. Check your connection and retry the saved step.",
  RecoveryRequired: "The peer or signer still has work pending. Check again here and keep this device available.",
  UnknownOutcome: "The outcome is uncertain. Check the original transaction here. Never sign a replacement.",
  PeerClosing: "The peer requested a close. Review the payout before you sign.",
  ChainConflict: "The chain data has changed. Keep this device and check the original transaction again before continuing.",
  ProtectionUnavailable: "Independent protection is unavailable. Check that you still have 200 CKB in one plain cell for recovery, then try again.",
};

export function currentIssue(view: Progress): Problem | undefined {
  if (view.fault) return view.fault;
  if (view.busy && ["propose", "resume", "renew", "sync", "review", "wallet", "redirect"].includes(view.busy)) return;
  const problem = view.point?.problem;
  if (problem?.status === "Recoverable" && problem.reason !== "UnknownOutcome") return problem.reason;
}

export function problemMessage(issue: Problem, view: Progress) {
  if (issue === "ChainConflict" && view.point?.stage === "Closing") {
    return "The closing payout is unverified. It may need more confirmations or the chain data may have changed. Keep this browser data and check again.";
  }
  if (issue === "Unavailable" && view.point?.stage === "FundingReview" && view.attempted) {
    if (view.unavailableService === "proposal") {
      return "Fiber couldn’t prepare the funding transaction. You haven’t signed it. The previous attempt can take up to 5 minutes to clear. Resume the same request here.";
    }
    return view.unavailableService === "chain"
      ? "The CKB testnet check was interrupted. Resume to verify the inputs for your saved proposal."
      : "Fiber hasn’t returned your proposal yet. Resume to check the same request. You haven’t signed the funding transaction.";
  }
  const opening = view.point?.stage === "ProposalVerified" || view.point?.stage === "AwaitingWalletSignature";
  if (issue === "RecoveryRequired" && opening) {
    return "Fiber hasn’t confirmed this opening yet. Continue to recheck the same proposal. Keep this browser data.";
  }
  if (issue === "Unavailable" && opening) {
    if (view.unavailableService === "chain") {
      return "The CKB testnet check was interrupted. Continue again to recheck the inputs for this proposal.";
    }
    if (view.unavailableService === "lsp") {
      return "Fiber didn’t confirm the last step. Continue again to check the saved proposal before signing.";
    }
  }
  if (issue === "ProviderDisconnected") return view.config?.provider === "joyid"
    ? "JoyID did not connect. Allow pop-ups, open JoyID testnet and try again."
    : "Check that " + provider(view) + " is unlocked on CKB testnet. Reconnect the original account.";
  if (issue === "SignatureRejected" && view.signingUp) return "Sign-in cancelled. You can retry or switch wallets. No funds moved.";
  if (issue === "WalletTimeout" && view.signingUp) return "Sign-in timed out. Request a new message to continue.";
  if (issue === "SignatureRejected") return provider(view) + " declined the signature. Review this proposal again to continue.";
  return problems[issue];
}

export function guidance(view: Progress, action: Action, isReady: boolean, watching = false): [string, string] {
  const stage = view.point?.stage;
  // The controller clears the last approval as soon as it starts using it.
  // Keep the current step visible until the new checkpoint is available.
  switch (view.busy) {
    case "estimate": return ["Checking your funds", "Checking RUSD, the CKB reserve and fees on Pudge."];
    case "propose": return ["Preparing your proposal", "Checking the funding inputs and requesting your channel terms from Fiber."];
    case "resume": return ["Checking your proposal", "Looking up the same opening with Fiber. Your amount and wallet stay the same."];
    case "renew": case "sync": return ["Checking the saved opening", "Checking whether Fiber still has this proposal before renewing approval."];
    case "wallet":
    case "redirect": return ["Waiting for " + provider(view), "Approve the funding transaction in your wallet or cancel there to return."];
    case "submit": return ["Submitting funding", "Waiting for Fiber to confirm the saved transaction. Do not sign a replacement."];
    case "reviewClose": return ["Checking the channel payout", "Review the return amount and closing fee before confirming."];
    case "confirmForce": return ["Submitting force close", "Checking the latest commitment and waiting for Fiber to publish it."];
    case "confirmClose": return ["Closing the channel", "Waiting for both signatures and the closing transaction."];
    case "reviewPayout": return ["Checking the delayed payout", "Checking the original close and the payout to your funding account."];
    case "confirmPayout": return ["Submitting the payout", "Keep this browser available while the payout is recorded."];
  }
  if (action === "confirmForce") return ["Force close this channel?", "This publishes the latest signed commitment on Pudge. You cannot undo it."];
  if (action === "confirmClose") return ["Return funds to your wallet", "Confirm to close this channel with the peer. Keep this tab open while both sides sign."];
  if (action === "confirmPayout") return ["Claim your delayed payout", "The browser can sign this payout to your original funding address."];
  if (view.payment && !view.payment.finished && (stage === "Closing" || stage === "Closed") && action !== "register") {
    return [stage === "Closing" ? "Waiting for settlement" : "Channel closed",
      "Check your saved transfer separately from the channel payout. Keep this browser data."];
  }
  if (terminal(view.point) && !view.another && action !== "register") {
    if (stage === "Closed") return ["Channel closed", "The signer confirmed the closing payout. Your ecash balance is separate."];
    switch (view.point?.problem?.reason) {
      case "FundingAborted": return ["Funding stopped", stage === "FundingSubmitted"
        ? "A different confirmed transaction spent a funding input. Check your funding wallet."
        : "This channel did not open. Start another setup to check the funds available in your wallet."];
      case "OpeningRejected": return ["Funding stopped", "Fiber cancelled this proposal before funding was sent. Start another setup to check your funds and get a fresh proposal."];
      default: return ["Opening cancelled", "The device stopped before sending an opening request."];
    }
  }
  if (view.paying === "review" && stage === "ChannelReady") {
    return ["Reviewing transfer", "Checking the mint route and the fee for this amount."];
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
  if (stage === "ChannelReady" && watching && !view.point?.problem) {
    return ["Refreshing channel status", "Checking the peer and protection before your next transfer."];
  }
  switch (action) {
    case "load": return view.busy ? ["Preparing sign-in", "Checking this browser for an existing channel."]
      : view.signingUp ? ["Refresh sign-in", "Get a fresh message for this account. This does not move funds."]
      : view.fault ? ["Setup unavailable", "Keep your original browser data and retry here."]
      : ["Checking setup", "Looking for your channel in this browser."];
    case "connect": return ["Connect your wallet", view.config
      ? "Connect this account to continue, or choose another wallet to open its own channel."
      : "Choose a wallet to sign in for an RUSD channel on CKB testnet. Signing in is free."];
    case "signIn": return view.busy === "signIn"
      ? ["Check " + provider(view), "Approve the sign-in message in your wallet. It links this browser to your account and moves no funds."]
      : view.fault ? ["Sign-in paused", "Retry with this account or disconnect to choose another wallet."]
      : ["Sign in with " + provider(view), "Signing in links this browser to your account and moves no funds."];
    case "register": return ["Restore device access", "Reconnect this browser to your saved channel. Your funds stay linked to the original account."];
    case "estimate": return ["Choose channel funds", "How much on-chain RUSD do you want to put into your private Fiber channel?"];
    case "propose": return ["Review the estimate", "Request a proposal when you’re ready to sign. Fiber can cancel an unsigned proposal after 5 minutes."];
    case "resume": return ["Resume the opening", "Continue the saved channel request with the LSP. The amount and signer stay the same."];
    case "renew": return ["Opening approval expired", "Renew your approval for the same amount and proposal. This does not extend Fiber’s own deadline."];
    case "sync": return ["Confirm the saved approval", "The LSP has not confirmed the new deadline. Retry with the same expiry."];
    case "review": return view.busy === "review"
      ? ["Preparing wallet approval", "Checking the funding inputs and both channel commitments. Your wallet will ask you to sign separately."]
      : ["Review channel funding", "Sign both commitments here. Approve in your wallet within 5 minutes of the proposal."];
    case "wallet": {
      const deadline = view.fundingCheckAt
        ? "Fiber can cancel this proposal around " + new Date(view.fundingCheckAt).toLocaleTimeString() + "."
        : "Fiber can cancel the proposal after 5 minutes.";
      return ["Approve in " + provider(view), deadline + " Your wallet signs the transaction. Fiber broadcasts it to lock the displayed RUSD and CKB in your channel."];
    }
    case "retryReturn": return ["Check the wallet reply", "Keep this tab open while we verify the JoyID response against the saved proposal."];
    case "submit": return ["Funding signed", "Send the saved transaction to Fiber for broadcast. This can lock your RUSD and CKB. Only submit if the amounts match."];
    case "check":
      switch (stage) {
        case "FundingDispatchRecorded": return ["Signed funding saved", view.stopped
          ? "Fiber cancelled the opening, but this browser can’t rule out an earlier submission. Keep the saved transaction and check its status here. Avoid signing a replacement."
          : "Check whether Fiber received the transaction. Keep this browser and avoid signing a replacement."];
        case "FundingSubmitted": return ["Waiting for confirmations", "Funding was submitted. The channel needs confirmation on CKB testnet before it can be used."];
        case "ChannelPending": return ["Waiting for the peer", "Funding is confirmed. The peer, signer and protection must all be available before the channel is ready."];
        case "Closing": return ["Waiting for settlement", "A close is in progress. Keep monitoring until your wallet payout is confirmed."];
        default: return ["Check channel readiness", "Recheck the funding output, peer connection and independent protection. A saved status can be out of date."];
      }
    default: return ["Fiber channel", "Keep this page open until the current step finishes."];
  }
}
