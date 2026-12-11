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

Before registration, bind a local profile to the trusted HTTPS LSP endpoint, its Public T pubkey,
the testnet genesis hash, the trusted funding and commitment deployments, the full RUSD type
script, the mint URL and unit `rusd`. Use a locally assigned immutable 32-byte profile ID.
Resolve that ID against the stored values on every restore. An endpoint, identity or asset
change selects a different profile. Verify independent chain data against the expected network.
The reference asset has eight decimals. One mint unit is 1,000,000 RUSD base units. CKB capacity
and chain fees use shannons. Never use floating point for these values. [Settlement units](spec.md#4-units-and-rounding)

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
| Sign channel / watchtower request | Poll `get_channel_signing_status` / `get_watchtower_signing_status`. The SDK consumes the typed result and emits `SubmitChannelSignatureParams` / `SubmitWatchtowerSignatureParams` after approval | Tenant, bound channel, request ID, request contents, signer revision and transition. Only the matching submit method receives the result. |
| Observe or close | `ListChannelsParams → ListChannelsResult` via `list_channels`. Start closure with `shutdown_channel(ShutdownChannelParams)` | Match the channel ID, funding outpoint, peer and full script. A close acknowledgement starts reconciliation. |
| Create or settle a hosted invoice | `new_invoice(NewInvoiceParams) → InvoiceResult`, `get_invoice(GetInvoiceParams) → GetInvoiceResult`, `settle_invoice(SettleInvoiceParams) → SettleInvoiceResult` | Match tenant invoice key, signed Public T hint, testnet currency, hash algorithm, payment hash, amount, asset and expiry to saved intent. |
| Pay a mint invoice | `send_payment(SendPaymentCommandParams) → GetPaymentCommandResult`. Polling `get_payment(GetPaymentCommandParams)` returns the current session | Same tenant, mint quote, exact decoded invoice, payment hash, amount and approved routing fee cap. |
| Receive signer events | `subscribe(topic, SubscriptionOptions) → SubscriptionEvent` | Filter to bound channel IDs. Accept `channel_signing`, `watchtower_signing`, or `removed` from the active authenticated stream. A removal prompts a status query. |

Use the upstream types for the complete wire shapes. Local profile, checkpoint and CAS revision
fields never enter an RPC that does not declare them. The tenant allowlist excludes
`open_channel`, `abandon_channel` and LSP administration. Keep operator credentials behind the
provider registration boundary. The authenticated Biscuit carries tenant, node, permissions and
token epoch. The gateway derives tenant identity from the token and accepts only supported
operations. [Wire types][wire] · [RPC allowlist][allowlist]

## Authentication, replay and rotation

1. Create a cryptographically random 32-byte request ID for each proof. Use
   `HostedSession::begin_registration` to sign the RC2 `TenantRegistryPayload`. Its canonical
   encoding concatenates the `fiber-hosted-lsp-tenant-registry/v2` domain, compressed Public T
   key, compressed RootSigner key, request ID and big-endian u64 Unix milliseconds in order. Use the SDK's digest and
   compact ECDSA encoding. RC2 accepts a proof up to five minutes old or 30 seconds ahead.
   The verifier reconstructs Public T from its own node. The registry consumes each
   (RootSigner pubkey, request ID) once. Serialize registration attempts per root on the client.
2. On reply, verify the derived tenant ID (`TenantId::from_root_signer_pubkey`), root pubkey,
   tenant invoice key continuity on renewal, nonempty token and future exclusive
   `expires_at_ms`. Commit the token, expiry and session binding together in protected local
   storage before use. A lost registration response requires a **fresh proof from the same
   root**. A new root derives a different tenant. RC2 has no identity-preserving root rotation.
3. Renew with a fresh proof before expiry (operator default token lifetime is 30 days).
   Replace the credentials for the same verified tenant while preserving pending openings
   and signers. Ordinary renewal leaves older tokens valid until expiry or epoch revocation. Suspected
   theft requires operator epoch revocation, authorized re-enrolment and new transports.
   Neither expiry nor revocation terminates an established subscription. The gateway must
   close affected streams or enforce expiry/epoch at delivery. The client must fence stale
   callbacks and discard queued work from the old session. Reconcile with fresh credentials.
   Use tenant-authenticated HTTPS polling when the browser cannot authenticate a WebSocket
   securely. A bearer token must never appear in a WebSocket URL.
   [Registration encoding][registry] · [Provider behavior][hosted]

The browser owns durable storage and synchronization. Serialize session changes across tabs,
CAS opaque SDK signer records and persist secret nonce material **before** advertising public
nonces. A response is reusable only for the same tenant, channel, request ID and verified
content. Bind each nonce to the SDK slot (channel, owner, commitment number, purpose) and its
exact context. A changed request, exhausted pool, rollback or competing signer pauses signing.
A browser lock coordinates tabs on one origin. A second device must establish both current
signer state and exclusive writer ownership. A stale backup stays read-only even if it can
acquire a new lock. [Signer store][store] · [Session implementation][session]

## Durable channel lifecycle

The [checkpoint schema](hosted-channel-checkpoint.schema.json) indexes the evidence for one
opening. Allocate a random 16-byte operation ID once. Derive the tenant ID before enrolment.
Both IDs and the profile are immutable. Store a checkpoint advance and its evidence durably
before reporting the new stage. Across separate stores, write required evidence first, CAS
the checkpoint second, and reconcile incomplete writes on restart. Keep an unknown-version
record intact and read-only. Serialize open attempts per session while an SDK opening is pending. A new channel gets a fresh operation and channel signer.

| Checkpoint | Evidence required to enter or advance |
| --- | --- |
| `Unregistered` → `CredentialIssued` → `SignerRestored` | Verified registration is durable. The client has opened the matching SDK signer store, acquired writer ownership and reconciled pending session state. An existing tenant can reuse this verified session for another opening. |
| `FundingReview` | Persist the exact opening request and pending signer before contacting the LSP. Show wallet debits, asset, reserved CKB, change destinations, LSP fee, funding fee and fee limits before authorization. An unknown debit blocks approval until the user can approve an exact cost or enforceable cap. |
| `ProposalVerified` | Require `opening_context`, channel ID and unsigned funding transaction. Use trusted `OpeningNetwork` and independent `FundingVerifier` to resolve live inputs and check their owners, wallet debit, peer contribution, funding output, change, reserves, scripts, deps and fees. Persist the verified proposal, SDK binding and baseline. The checkpoint refers to the raw CKB transaction hash and funding output zero. |
| `AwaitingWalletSignature` | Drive both initial V2 signing lanes and require the bound signer's `has_verified_opening_exit()` and a durable, completely signed local recovery commitment. Only now release a wallet signing request. Compare raw transaction bytes and every unauthorized witness against the frozen proposal after the wallet returns. |
| `FundingDispatchRecorded` | Persist the exact signed transaction and its channel binding **before** submitting it. Only approved wallet witnesses may differ. A lost response, redirect or restart reuses the same intent, binding and transaction. |
| `FundingSubmitted` | Match the submit result or independently observe the exact transaction on chain. While confirmations or the private peer are pending, retain this stage. |
| `ChannelReady` | Tenant-scoped channel state is `ChannelReady` for the bound peer, outpoint and asset, with chain confirmation, synchronized signer and usable protected channel. Recheck readiness and directional liquidity before each payment. |
| `Closing` → `Closed` | Persist close intent before dispatch, or enter closing on verified unilateral spend. Confirm the spending transaction, each required settlement and wallet payout from chain evidence before declaring closure. A force-close awaiting settlement stays in `Closing`. |

Advance stages in table order for the same operation. A recovery read may catch up multiple
stages only when all intervening evidence checks pass. An observed spend of the bound funding
output can lead directly to `Closing` even if the client missed the ready event. A repeated
observation is a no-op. A contradiction retains the binding and opens recovery.

After an interrupted prepare, resume the SDK's **same** saved opening request and pending signer.
After signed submission may have occurred, query the tenant channel and independent CKB outpoint
before any retry. An ambiguous submission blocks a replacement opening. A wallet rejection is
terminal only with evidence that no signed submission or outstanding opening can later complete.
Only a definitively rejected, unbound pending signer can be retired using the SDK's
`abandon_pending_channel_opening`. The separate node RPC `abandon_channel` is operator-only.
[Opening verifier][opening] · [SDK recovery ordering][sdk]

A synthetic example shows the record retained when a funding submission times out.

```json
{
  "version": 1,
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

The schema rejects this example if the binding is missing, a credential is added or the problem
is changed to `Failed/OpeningRejected`. Schema validation checks shape. The transition rules
also require matching evidence in the signer, wallet and chain before advancing a valid record.

## Settlement and error contracts

For add cash, persist quote identity, mint unit, exact invoice, principal and fee cap before
dispatch. Authorize only that outgoing payment in the channel signer. `Created` and `Inflight`
remain pending. After `Success`, reconcile the mint quote and persist the issued proofs before
credit. A terminal Fiber `Failed` applies to that payment session. Keep a missing response or
unknown payment recoverable without dispatching again. [Mint settlement authority](integration-contract.md)

For cash out, persist a client-generated preimage privately and register its payment hash with
the signer. Create a testnet RUSD hold invoice with the hash only and incoming MPP disabled.
Verify the returned invoice before offering it to the mint. Persist melt inputs, prepared change,
mint fee and quote as in the existing cash-out flow. `Received` means the TLC is held. Use
`authorize_preimage_release` with a verified local commitment, matching incoming TLC, independent
chain view and adequate recovery window. Persist release intent before `settle_invoice` and
release immediately after authorization. Following interruption, query the invoice and recheck
the current chain window and commitment before any outstanding disclosure. Reconcile invoice `Paid`, the signed channel balance transition, and the mint's terminal quote
and change. Never infer success from an LSP delivery notification or reduce reserved proofs
twice. Track LSP service, Fiber routing, mint and chain fees separately in their own units.

An interruption stores a typed `problem` alongside the last evidenced checkpoint. Money,
nonce state and existing protection survive rejection of an invalid response. Unknown data
never takes a success or retry branch. If persistence fails, retain the last durable stage and
suspend all side effects until storage can be reconciled.

| Classification | Required action |
| --- | --- |
| `AuthExpired` | Reauthenticate the same tenant and poll. An authorization error never resolves a payment. |
| `ScopeMismatch`, `UnknownData` | Reject the payload. Check the trusted profile, tenant and version before resuming. |
| `SignerUnavailable`, `SignerConflict`, `StorageFailure` | Suspend signing and recover the current records or writer. Never restore an older nonce snapshot to make progress. |
| `UnknownOutcome`, `ChainConflict` | Inspect the same request, hash, tx or channel and independent chain evidence. A spent input alone cannot identify the spending transaction. |
| `ProtectionUnavailable` | Pause new exposure. Monitor existing deadlines and use the independently verified recovery path. |
| `Failed(UserDeclined or OpeningRejected)` | Terminal for this opening only after definitive rejection and proof that funding cannot still complete. After dispatch is recorded, retain recoverable state until reconciled. |

Subscription notifications are hints. On reconnect, expiry, removal, duplicate or reordered
events, poll both signing-status methods for the bound channels. Verify current intent, typed
content and peer evidence with the SDK, apply the local policy, CAS the verified transition and
its receipt, then submit. Bind approval to the SDK content hash, nonce, commitment owner,
locally reconstructed settlement and authorized payment or close intent. The reference agent's
auto-approval policy is unsuitable for wallet use. Replay an identical durable response only
for the same outstanding request. An event from an earlier credential or another channel cannot authorize signing.
Never emit credentials, preimages, bearer proofs, raw invoices, signed transactions or
user-linked identifiers in logs, URLs, analytics or error text.

## Conformance and public-testnet gates

A conforming implementation must demonstrate these cases with deterministic fixtures and
interruption tests before enabling public onboarding. They are acceptance criteria.

| Input or interruption | Expected result |
| --- | --- |
| Registration reply lost, old proof replayed, fresh proof submitted | Replay rejected. A fresh proof returns the same tenant. Existing signer bindings survive. |
| Old stream emits after revocation, or tenant A supplies tenant B's channel | Drop before key lookup or state mutation and poll only inside the current tenant. |
| Same pending signer, changed opening amount or script | Reject before dispatch. An exact retry resumes the original opening. |
| Missing opening context, changed change output, extra wallet witness or absent local exit | No funding submission. An absent exit prevents even requesting a wallet signature. |
| Store fails after signing, before submit acknowledgement, or after preimage release | Recover the original durable request and compare authoritative state. No second opening, payment, issuance or balance change. |
| A second writer, rolled-back nonce state or changed contents under the same request ID | Fence signing, retain evidence and surface a recoverable conflict. No fallback signer. |
| Signer offline at a TLC deadline, watchtower unavailable or quota exhausted | Independently monitor the chain and deadline. Require a verified exit, a usable wallet CKB reserve and a tested self-broadcast path. |
| Incoming hosted MPP, unrecognized transition, wrong genesis or wrong RUSD script | Reject. RC2 lacks incoming hosted MPP aggregation and a durable exactly-once signer mailbox. |
| Held invoice without the matching safe recovery state | Withhold the preimage. A buffered delivery or an HTTP success cannot settle ecash. |

Tenant-funded watchtower settlement is a separate wallet review. Preserve the template's
commitment input, witness and applicable residual output. Verify maturity, payout, approved
additional inputs and fees independently before confirmation. RC2 lacks production push and
a fenced long-lived signer session. Browser key storage, cross-device recovery, authorization
expiry on open streams, independent chain monitoring and funded watchtower recovery need
implementation evidence. Until those gates pass, public hosted onboarding stays disabled.
[Watchtower and preimage policy][sdk] · [Existing threat model](failure-model.md#hosted-lsp-and-client-signer)

[hosted]: https://github.com/nervosnetwork/fiber/blob/b6f722f5a5459f56bc253547a713de69e4443b02/docs/lsp.md
[sdk]: https://github.com/nervosnetwork/fiber/blob/b6f722f5a5459f56bc253547a713de69e4443b02/crates/fiber-lsp-sdk/README.md
[wire]: https://github.com/nervosnetwork/fiber/tree/b6f722f5a5459f56bc253547a713de69e4443b02/crates/fiber-json-types/src
[allowlist]: https://github.com/nervosnetwork/fiber/blob/b6f722f5a5459f56bc253547a713de69e4443b02/crates/fiber-lib/src/rpc/tenant.rs
[registry]: https://github.com/nervosnetwork/fiber/blob/b6f722f5a5459f56bc253547a713de69e4443b02/crates/fiber-types/src/hosted_lsp.rs
[store]: https://github.com/nervosnetwork/fiber/blob/b6f722f5a5459f56bc253547a713de69e4443b02/crates/fiber-lsp-sdk/src/store.rs
[session]: https://github.com/nervosnetwork/fiber/blob/b6f722f5a5459f56bc253547a713de69e4443b02/crates/fiber-lsp-sdk/src/session.rs
[opening]: https://github.com/nervosnetwork/fiber/blob/b6f722f5a5459f56bc253547a713de69e4443b02/crates/fiber-lsp-sdk/src/opening.rs
