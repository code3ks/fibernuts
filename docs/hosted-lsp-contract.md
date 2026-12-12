# Hosted Fiber adapter contract v1

This specification defines the FiberNuts client boundary for a private RUSD channel between a
hosted tenant and its provider's public trampoline node (Public T) on CKB testnet. A user
authorizes on-chain funding with a CKB wallet and retains the channel signer on their device.
The mint remains custodial. The contract is a design target. Existing devnet evidence covers
a reference signer receiving a hosted payment. Public browser onboarding still requires the
checks below. [Compatibility and evidence](compatibility.md#hosted-lsp-target)

## Protocol identity and ownership

Use FNN, `fiber-json-types`, and `fiber-lsp-sdk` from Fiber **v0.11.0-rc2** at
`b6f722f5a5459f56bc253547a713de69e4443b02`. The SDK crate identifies itself as
`0.1.0`. The Git revision pins its behavior. Use JoyID through the CCC versions in the
compatibility table. A new upstream revision or durable record version requires explicit
compatibility review before an existing signer can write. [Pinned SDK][sdk]

| Authority | Holds | May disclose or authorize |
| --- | --- | --- |
| CKB wallet | Funding keys and wallet approval | Public funding/shutdown scripts and witnesses for reviewed wallet inputs. A wallet redirect must return to the same persisted operation. |
| Client signer | RootSigner secret, per-channel keys, secret nonce state, recovery commitments and invoice preimages | Registration proofs, public opening material, reviewed signatures and authorized preimage releases. A root-key backup alone cannot recover active channels. |
| LSP | Its operator credentials, Biscuit issuer, Public T and tenant **protocol** keys | Issues tenant access, signs tenant invoices, proposes transactions, runs the private peer and can delay or deny service. |
| Mint | Cashu signing keys, quotes and spent-proof database | Authoritative issuance, proof state and melt accounting. An LSP event cannot update spendable ecash. |

Before registration, assign an immutable local 32-byte profile ID. Resolve it on every restore
against the approved HTTPS LSP origin, Public T pubkey, CKB testnet genesis hash, wallet and
shutdown locks, [RUSD type script](integration-contract.md#8-rusd-and-rounding), mint URL and
unit `rusd`. Construct `OpeningNetwork` from pinned funding and commitment lock scripts with
empty arguments, the commitment dependency count, epoch duration in milliseconds and minimum
shutdown fee. Fix actual cell dependencies, allowed delays, fee limits and confirmation depth
in the profile before requesting a proposal. A change requires a new profile. Preserve
existing signers and recovery duties.

Check chain data independently against that network. One mint unit is 1,000,000 RUSD base
units. CKB capacity and chain fees use shannons. Use checked integer arithmetic and the
[settlement rounding rules](spec.md#4-units-and-rounding). V1 supports only this RUSD profile.

## Typed operations

The table names the RC2 request and result types. Serialize with the pinned codecs. Public
keys use compressed secp256k1 hex and the RPC quantity types use unsigned hexadecimal
strings of the declared width. Treat missing required fields, duplicate keys, unknown variants,
unknown adapter versions, overflow, or a conflicting identity as validation failures before
mutating money or signer state. Only accept optional fields with defined semantics at the pin.
Use an authenticated tenant transport for every data-plane operation, including reads.

| Operation | Input → result | Required binding |
| --- | --- | --- |
| Register or renew | `RegisterLspTenantParams → RegisterLspTenantResult` via the provider's registration service | RootSigner and trusted Public T. Only the provider calls operator RPC `lsp_register_tenant`. |
| Restore a session | RootSigner + `SignerStore` + `HostedSessionState → HostedSession` | Same profile, derived tenant, channel-key directory and current writer. Restore pending requests before enabling mutations. |
| Prepare opening | `OpenChannelWithExternalFundingParams → OpenChannelWithExternalFundingResult` via `open_channel_with_external_funding` | Same pending signer and exact saved intent. Require Public T as peer, `public: false`, RUSD script, wallet funding and shutdown scripts, external signer material, explicit delay and commitment fee rate. |
| Submit funding | `SubmitSignedFundingTxParams → SubmitSignedFundingTxResult` via `submit_signed_funding_tx` | Compare returned channel ID and funding transaction hash to the frozen proposal. The provider handles broadcast. |
| Sign a channel transition | `get_channel_signing_status(GetChannelSigningStatusParams) → GetChannelSigningStatusResult`, `submit_channel_signature(SubmitChannelSignatureParams) → SubmitChannelSignatureResult` | Tenant, channel, request ID, verified transition, signer revision and approved response. |
| Sign a settlement spend | `get_watchtower_signing_status(GetWatchtowerSigningStatusParams) → GetWatchtowerSigningStatusResult`, `submit_watchtower_signature(SubmitWatchtowerSignatureParams) → SubmitWatchtowerSignatureResult` | Same request binding plus reviewed transaction, wallet funding and deadline. |
| Observe or close | `list_channels(ListChannelsParams) → ListChannelsResult`, `shutdown_channel(ShutdownChannelParams) → null` | Match channel ID, funding outpoint, peer and full script. An acknowledgement starts reconciliation. |
| Create or settle a hosted invoice | `new_invoice(NewInvoiceParams) → InvoiceResult`, `get_invoice(GetInvoiceParams) → GetInvoiceResult`, `settle_invoice(SettleInvoiceParams) → SettleInvoiceResult` | Match tenant invoice key, signed Public T hint, testnet currency, hash algorithm, payment hash, amount, asset and expiry to saved intent. |
| Pay a mint invoice | `send_payment(SendPaymentCommandParams)` and `get_payment(GetPaymentCommandParams)` both return `GetPaymentCommandResult` | Same tenant, mint quote, exact invoice, payment hash, amount, signer authorization and routing fee cap. |
| Receive signer events | `subscribe(SubscriptionTopic, SubscriptionOptions) → subscription ID` followed by `SubscriptionEvent` with `type` and `data` | Subscribe to `channel_signing` and `watchtower_signing` for bound channel IDs only. The `removed` event carries `data.channel_id` and prompts a status query. |

Use the upstream types for the complete wire shapes. Local profile, checkpoint and CAS revision
fields never enter an RPC that does not declare them. The tenant allowlist excludes
`open_channel`, `abandon_channel` and LSP administration. Keep operator credentials behind the
provider registration boundary. The authenticated Biscuit carries tenant, node, permissions and
token epoch. Let the gateway derive identity from the token. Omit optional tenant selectors.
Never supply an operator key or a watchtower `local_settlement_key`. Use the SDK's
`watch_channel_params` to provide `local_settlement_key_pubkey`. Public opening material
includes funding and TLC public keys, commitment points and freshly allocated public nonces.
[Wire types][wire] · [RPC allowlist][allowlist]

## Authentication, replay and rotation

1. Create a cryptographically random 32-byte request ID for each proof. Use
   `HostedSession::begin_registration` to sign the RC2 `TenantRegistryPayload`. Its canonical
   encoding concatenates the `fiber-hosted-lsp-tenant-registry/v2` domain, compressed Public T
   key, compressed RootSigner key, request ID and big-endian u64 Unix milliseconds in order.
   Use the SDK's digest and compact ECDSA encoding. RC2 accepts a proof up to five minutes old
   or 30 seconds ahead.
   The verifier reconstructs Public T from its own node. The registry consumes each
   (RootSigner pubkey, request ID) once. Persist one current attempt per root.
2. The response lacks a request ID. Accept it only on the current attempt's authenticated
   exchange with the configured provider. Fence late replies after timeout or logout.
   Before `finish_registration`, require the derived ID (`TenantId::from_root_signer_pubkey`),
   matching `tenant.root_signer_pubkey`, continuity of `tenant.invoice_pubkey` on renewal,
   a nonempty token and local `now_ms < expires_at_ms`. The SDK alone checks only tenant ID,
   token presence and nonzero expiry. Commit the credential, expiry and session binding
   together in protected storage before use. After a lost reply, use a **fresh proof from
   the same root**. RC2 has no identity-preserving root rotation.
3. Renew with a fresh proof before expiry (operator default token lifetime is 30 days).
   Replace the credentials for the same verified tenant while preserving pending openings
   and signers. Ordinary renewal leaves older tokens valid until expiry or epoch revocation. Suspected
   theft requires operator epoch revocation, authorized re-enrolment and new transports.
   Neither expiry nor revocation terminates an established subscription. The gateway must
   close affected streams or enforce expiry/epoch at delivery. The client must fence stale
   callbacks and discard queued work from the old session. Reconcile with fresh credentials.
   Local logout drops access and disconnects transports. Preserve signers, outstanding
   operations and recovery duties.
   [Registration encoding][registry] · [Provider behavior][hosted]

Send the tenant Biscuit as an HTTPS bearer credential only to the approved origin. For
browser subscriptions, use the provider's pinned dedicated WSS listener. Offer `fiber-rpc`
and `base64url.bearer.authorization.fiber.<token>` with the unpadded token. Require the
server to select only `fiber-rpc`. Never put credentials in URLs, combine authentication
methods or log the handshake headers. Fall back to authenticated HTTPS polling if those
conditions cannot be met. [Subscription transport][subscriptions]

The browser serializes writers across tabs. Persist `HostedSessionState` and use the SDK's
compare-and-swap (CAS) for opaque `SignerStore` records. A browser lock coordinates only one
origin. A second device must establish both current signer state and exclusive writer
ownership. A stale backup stays read-only even if it can acquire a new lock.

Persist secret nonce material **before** advertising public nonces. Require the V2 binding
(channel, commitment owner and allocated public nonce), nonce slot (purpose and commitment
number) and SDK content hash for that exact signing context. Never reuse a nonce for changed
content. A changed request under one ID, pool exhaustion, rollback or competing signer pauses
signing. [Signer store][store] · [Session implementation][session] · [Channel signer][signer]

## Durable channel lifecycle

The [checkpoint schema](hosted-channel-checkpoint.schema.json) indexes private evidence for
one opening. Allocate a random 16-byte operation ID and derive the tenant ID before enrolment.
Start at `Unregistered`, revision zero. Compare the immutable profile, tenant, operation and
expected revision on every write. Increment the revision once per durable change, including a
problem change. Never wrap, reuse an ID or replace an existing binding. This counter is
independent of the SDK signer revision. Duplicates are no-ops.

Persist evidence before advancing the checkpoint. For separate stores, reconcile partial
writes on restart before new side effects. Keep unknown versions intact and read-only.
Serialize openings while the SDK has a pending signer. Each new opening gets a new operation
and channel signer.

| Checkpoint | Evidence required to advance |
| --- | --- |
| `CredentialIssued` | Verified credentials are durable for this profile and derived tenant. A current verified session may be reused. |
| `SignerRestored` | Exclusive writer owns the matching signer store and has reconciled the saved session and pending requests. |
| `FundingReview` | Use `allocate_pending_channel` for public opening material. Persist the exact request and pending signer via `open_tenant_channel` and `OpeningPersistence` before the RPC. Review wallet debits, RUSD, reserved CKB, change, LSP fee and funding fee. Block unknown costs without an enforceable approved cap. |
| `ProposalVerified` | Require `opening_context`, channel ID and unsigned funding transaction. The wallet's independent `FundingVerifier` checks live inputs in order, owners, debit, peer contribution, funding output zero, change, reserves, scripts, dependencies and fees. Persist the SDK-verified baseline, proposal and binding to channel ID and raw funding transaction hash. |
| `AwaitingWalletSignature` | Drive both initial V2 signing lanes. Require `has_verified_opening_exit()` and a durable, fully signed local recovery commitment before requesting a wallet signature. |
| `FundingDispatchRecorded` | Verify the wallet return, then persist the exact signed transaction and binding **before** `submit_signed_funding_tx`. It must be safe to lose the reply. |
| `FundingSubmitted` | The submit reply matches both identifiers or independent chain observation establishes the same funding transaction. Required confirmations may still be pending. |
| `ChannelPending` | Independently verify the frozen funding transaction at the required confirmation depth and the live output zero with the agreed script, asset, amount and capacity. The private peer may still be offline. |
| `ChannelReady` | The authenticated tenant reports `ChannelReady` for that ID, outpoint, Public T and asset, with `is_public: false`, V2 `channel_features: 0x1` and an enabled channel. Require current signer state and protection. Recheck readiness, direction and available liquidity before each payment. |
| `Closing` | Record an approved close intent before dispatch, or verify a spend of the funding outpoint. Reconcile any pending TLCs and settlement deadlines. |
| `Closed` | Chain evidence confirms the spend, all required settlements and wallet payouts. Fiber's `Closed` with `WAITING_ONCHAIN_SETTLEMENT` stays in `Closing`. |

Advance in order and verify intervening evidence on catch-up. On confirmed funding, a
reviewed force close can enter `Closing` before peer readiness. A verified spend can also
enter `Closing` directly after checking the original funding output in chain history.
Never require that a spent output still be live. Contradictions freeze new exposure.

### Funding and close recovery

- Resume an interrupted preparation with the **same** saved intent and pending signer.
  A wallet redirect consumes a single-use continuation bound to the profile, operation,
  account, network and proposal. Require signing only. Compare raw transaction bytes and
  every witness outside the approved wallet inputs. The CKB transaction hash excludes
  witnesses. A missing redirect return leaves the original intent pending.
- After possible submission, poll the tenant's `list_channels` and the independent chain
  before retry. Query `only_pending: true` separately from `include_closed: true`. A stale,
  missing or synthetic failed-opening row cannot establish a spend. An unresolved attempt
  blocks replacement. Retry only the saved bytes for the same still-outstanding request.
- Before dispatch, require definitive rejection and proof that no outstanding opening or
  signature can complete before recording a terminal failure. Only a conclusively rejected,
  unbound pending signer can be retired with `abandon_pending_channel_opening`. Preserve
  bound signers. The node RPC `abandon_channel` is unavailable to tenants.
- After dispatch, require both matching `FUNDING_ABORTED` evidence and an independently
  confirmed **different** transaction consuming a specific frozen funding input at the
  required depth for `Failed/FundingAborted`. A spent input by itself could be the original
  funding. Deliberately creating a conflict before broadcast requires a separately reviewed
  wallet transaction. Never automate it on a timeout.
- For a cooperative close, require the reviewed shutdown script and fee rate with
  `force: false`. A force close uses the saved commitment and a separate approval for
  `force: true`. Verify a local exit and monitor chain settlement even if the LSP disappears.
  [Opening verifier][opening] · [Funding lifecycle][funding] · [Channel queries][channels]

A synthetic example shows the record retained when a funding submission times out.

```json
{
  "version": 1,
  "revision": 7,
  "operation": "11111111111111111111111111111111",
  "profile": "0x2222222222222222222222222222222222222222222222222222222222222222",
  "tenant": "3333333333333333333333333333333333333333333333333333333333333333",
  "stage": "FundingDispatchRecorded",
  "binding": {
    "channel_id": "0x4444444444444444444444444444444444444444444444444444444444444444",
    "funding_tx_hash": "0x5555555555555555555555555555555555555555555555555555555555555555"
  },
  "problem": { "status": "Recoverable", "reason": "UnknownOutcome" }
}
```

The schema rejects this example without its binding, with a credential or with
`Failed/OpeningRejected`. Run `npm --prefix wallet ci` and `npm --prefix wallet test` to check
the example and allowed record shapes. Passing these checks cannot establish history,
ownership or chain evidence. Enforce the transition rules separately.

## Signing and event handling

Subscription events are hints. On reconnect, expiry, removal, duplicate or reordered events,
poll both status methods for the bound channels. Reject another tenant, channel or transport
generation before looking up a key. Handle channel requests with `handle_channel_status`,
local time and `SigningPolicy::Manual`. For `NeedConfirmation`, review the exact pending
request and recheck authorization at confirmation. `Idle` and `Denied` produce no submission.

| Transition | Required verification before signing |
| --- | --- |
| `SendCommitmentSigned`, `CompleteReceivedCommitment` | Reconstruct the commitment and settlement from local balances, authorized TLCs, owner, counters and peer evidence. Check the correct opening or payment intent. |
| `SendRevokeAndAck`, `CompleteReceivedRevokeAndAck` | Identify the exact prior commitment and its successor. Require a durable enforceable replacement before revoking the local exit. Verify the peer revocation evidence before retiring its state. |
| `SendClosingSigned` | Persist `authorize_close` with exact total fee and both fee shares. Check both balances, destinations and the cooperative transaction against the reviewed intent. |
| `SignChannelAnnouncement` or unknown | Reject. Only private channels are in scope. |

For watchtower `ExternalFundingRequired`, use `handle_watchtower_status_result` with the
wallet-funded transaction, `OnchainSpendAuthorization` and independent `ChainVerifier`.
Preserve the template's first input, first witness and any residual commitment output.
Review additional inputs, dependencies, payout, change, fees, maturity and any
`required_expiry_since`. Use `confirm_external_funding_onchain` to recheck the funded
spend. Block expired requests. Respect `Backoff.retry_after_ms` while monitoring deadlines.
Neither `Backoff` nor `NoSignatureRequired` establishes healthy protection.

Submit only `ReadyToSubmit` for a current, approved request. Persist the signer transition
and exact response before transmission. On interruption reconcile both stores and current
status. Replay only for the identical outstanding request, including the original watchtower
`signature` and `signed_transaction` with every funding witness. Never re-sign a retry.
`Applied` and `AlreadyApplied` acknowledge the signature. Require separate channel and
chain evidence for settlement. [Session implementation][session] · [SDK policy][sdk]

## Payment and invoice settlement

Before dispatch, bind the profile, tenant, mint URL, unit, quote, decoded invoice and fee
limits to one durable operation and one channel signer. A hash in `PaymentRegistry` is
insufficient. Require immutable `PaymentAuthorization` terms for one time-locked contract
(TLC) per payment hash. Reject a second channel, partial amount, multipart payment (MPP),
keysend or self-payment.

- Match `payment_hash`, `hash_algorithm`, `inbound` and exact positive u128 `amount` in
  RUSD base units on the **private channel**. For outgoing payments this may include routing
  fees. Block if the first-hop debit cannot be established and approved within the fee cap.
- Use local time before `expires_at_ms`. Require positive `min_tlc_expiry_delta_ms` and
  `max_tlc_expiry_ms > expires_at_ms`. At first acceptance, check remaining lifetime against
  that minimum after rounding the TLC expiry down to seconds. Compare the full expiry
  against the maximum. Reject overflow and expired quotes. [Commitment checks][commitment]

### Add cash

Validate the mint invoice against the quote, network, asset, amount, payee and expiry.
Reject invoices advertising MPP in v1. Call `authorize_payment` with `inbound: false`.
Persist intent before `send_payment`, enforcing both `max_fee_amount` and `max_fee_rate`.
Only the approved channel may sign. Require a verified matching preimage for
`authorize_fulfillment` or definitive cancellation for `authorize_cancellation`.

Poll by the original hash. `Created` and `Inflight` remain pending. A lost reply or unknown
payment blocks another dispatch. Fiber `Failed` describes only the payment session.
After `Success`, reconcile the mint quote and persist the issued proofs before credit.
[Mint settlement authority](integration-contract.md)

### Cash out

Generate and privately persist a fresh preimage. Call `authorize_invoice` with
`inbound: true` and the matching preimage. The SDK checks it without storing it. Request a
`Fibt` RUSD hold invoice with `payment_hash` and `allow_mpp: false`. Omit `payment_preimage`.
Check `expiry` in seconds and `final_expiry_delta` in milliseconds. Verify the invoice
signature, tenant invoice key, Public T hint and terms before offering it to the mint.
Persist the melt quote, reserved inputs, fees and prepared change before dispatch.

`Open` is unpaid and `Received` means held. Persist release intent and call
`authorize_preimage_release` with local time and an independent `ChainVerifier`. Require
live funding, the exact TLC in the latest complete unrevoked local commitment and protection
in **every** unrevoked peer commitment, with at least one such peer commitment. The TLC
expiry rounded down to seconds must exceed the later of local and chain median time plus
the SDK recovery margin. Withhold the preimage on any failed check.

Authorization durably records fulfillment. Treat the secret as potentially public from
that moment and never authorize a refund of that TLC. Immediately call `settle_invoice`.
After interruption, query the same invoice and repeat the safety checks before any
outstanding release. An empty acknowledgement cannot establish `Paid`. Reconcile invoice
status, the signed balance transition and mint quote independently. `Cancelled` or `Expired`
alone cannot release reserved ecash. Preserve ambiguous melts and recover missing change
from the original outputs without paying again. Track chain, routing, service and mint fees
in their respective units. [Release checks][signer]

## Errors and recovery

Classify errors locally. Never emit credentials, preimages, bearer proofs, raw invoices,
signed transactions or user-linked identifiers in logs, URLs, analytics or error text.
Persist a channel `problem` alongside the last evidenced stage when possible. An interrupted
payment keeps its own quote and recovery state. A malformed reply never authorizes a mutation.

| Recoverable reason | Required action |
| --- | --- |
| `AuthExpired` | Reauthenticate the same tenant and poll. An authorization error never resolves a payment. |
| `ScopeMismatch`, `UnknownData` | Reject the payload. Check profile, identity, version and typed fields before resuming. |
| `SignerUnavailable`, `SignerConflict`, `StorageFailure` | Suspend new side effects. Recover the current records and writer. Never restore an older nonce snapshot. |
| `UnknownOutcome`, `ChainConflict` | Reconcile the same request, hash, transaction or channel with independent evidence. Quarantine inconsistent chain views and reorgs. |
| `ProtectionUnavailable` | Pause new exposure. Monitor deadlines and use the independently verified recovery path. |

`Recoverable` preserves the stage, binding and existing protections. Clear it only on verified
reconciliation. `Failed` freezes the operation at its last stage. Use `UserDeclined` or
`OpeningRejected` only from `FundingReview` through `AwaitingWalletSignature`, and
`FundingAborted` only at `FundingDispatchRecorded` or `FundingSubmitted`, subject to the
[recovery evidence](#funding-and-close-recovery). Timeouts never qualify. A failed opening
cannot transition to `Closed`. Leave terminal records immutable and investigate any later
contradiction separately before allowing new exposure.

## Conformance and public-testnet gates

A conforming implementation must demonstrate these cases with deterministic fixtures and
interruption tests before enabling public onboarding. They are acceptance criteria.

| Input or interruption | Expected result |
| --- | --- |
| Registration reply lost, old proof replayed, fresh proof submitted | Replay rejected. A fresh proof returns the same tenant. Existing signer bindings survive. |
| Old stream emits after revocation, or tenant A supplies tenant B's channel | Drop before key lookup or state mutation and poll only inside the current tenant. |
| Same pending signer, changed opening amount or script | Reject before dispatch. An exact retry resumes the original opening. |
| Missing opening context, redirected change, extra wallet witness or absent local exit | No funding submission. An absent exit prevents even requesting a wallet signature. |
| Funding reply lost and an input is spent | Identify the spender. The original confirmed funding leads to `ChannelPending`. Only a confirmed conflicting spend plus matching abort evidence permits `Failed/FundingAborted`. |
| Funding confirmed but the peer is offline, or a force close awaits payouts | Keep `ChannelPending` or `Closing` respectively. Neither case enables payment or proves a payout. |
| Correct hash with a changed first-hop fee, direction, channel or expiry outside bounds | Refuse the commitment. A matching hash does not authorize the debit. |
| Store fails after signing, before submit acknowledgement, or after preimage release | Recover the original durable request and compare authoritative state. No second opening, payment, issuance or balance change. |
| A second writer, rolled-back nonce state or changed contents under the same request ID | Fence signing, retain evidence and surface a recoverable conflict. No fallback signer. |
| Signer offline at a TLC deadline, watchtower unavailable or quota exhausted | Independently monitor the chain and deadline. Require a verified exit, a usable wallet CKB reserve and a tested self-broadcast path. |
| Incoming hosted MPP, unrecognized transition, wrong genesis or wrong RUSD script | Reject. RC2 lacks incoming hosted MPP aggregation and a durable exactly-once signer mailbox. |
| Held invoice missing from one unrevoked peer commitment, or insufficient recovery time | Withhold the preimage. A buffered delivery or an HTTP success cannot settle ecash. |
| Lost watchtower acknowledgement | Reconcile and replay only the saved signature and byte-identical transaction for the outstanding unexpired request. |

RC2 lacks production push and a fenced long-lived signer session. Browser key storage,
cross-device recovery, authorization expiry on open streams, independent chain monitoring
and funded watchtower recovery need implementation evidence. Until those gates pass,
public hosted onboarding stays disabled.
[Watchtower and preimage policy][sdk] · [Existing threat model](failure-model.md#hosted-lsp-and-client-signer)

[hosted]: https://github.com/nervosnetwork/fiber/blob/b6f722f5a5459f56bc253547a713de69e4443b02/docs/lsp.md
[sdk]: https://github.com/nervosnetwork/fiber/blob/b6f722f5a5459f56bc253547a713de69e4443b02/crates/fiber-lsp-sdk/README.md
[wire]: https://github.com/nervosnetwork/fiber/tree/b6f722f5a5459f56bc253547a713de69e4443b02/crates/fiber-json-types/src
[allowlist]: https://github.com/nervosnetwork/fiber/blob/b6f722f5a5459f56bc253547a713de69e4443b02/crates/fiber-lib/src/rpc/tenant.rs
[registry]: https://github.com/nervosnetwork/fiber/blob/b6f722f5a5459f56bc253547a713de69e4443b02/crates/fiber-types/src/hosted_lsp.rs
[store]: https://github.com/nervosnetwork/fiber/blob/b6f722f5a5459f56bc253547a713de69e4443b02/crates/fiber-lsp-sdk/src/store.rs
[session]: https://github.com/nervosnetwork/fiber/blob/b6f722f5a5459f56bc253547a713de69e4443b02/crates/fiber-lsp-sdk/src/session.rs
[opening]: https://github.com/nervosnetwork/fiber/blob/b6f722f5a5459f56bc253547a713de69e4443b02/crates/fiber-lsp-sdk/src/opening.rs
[funding]: https://github.com/nervosnetwork/fiber/blob/b6f722f5a5459f56bc253547a713de69e4443b02/docs/external-funding.md
[channels]: https://github.com/nervosnetwork/fiber/blob/b6f722f5a5459f56bc253547a713de69e4443b02/crates/fiber-lib/src/rpc/channel.rs
[signer]: https://github.com/nervosnetwork/fiber/blob/b6f722f5a5459f56bc253547a713de69e4443b02/crates/fiber-lsp-sdk/src/signer.rs
[commitment]: https://github.com/nervosnetwork/fiber/blob/b6f722f5a5459f56bc253547a713de69e4443b02/crates/fiber-lsp-sdk/src/commitment.rs
[subscriptions]: https://github.com/nervosnetwork/fiber/blob/b6f722f5a5459f56bc253547a713de69e4443b02/crates/fiber-lib/src/rpc/subscription.rs
