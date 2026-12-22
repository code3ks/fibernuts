# Browser channel signer

The [testnet wallet](https://fibernuts.xyz) keeps a separate device signer for each
CKB funding address for RUSD at `https://mint.fibernuts.xyz`. The [provider](../../deploy/lsp/README.md)
checks a fresh wallet signature and proofs from this browser before registering the
device. There is no address submission, enrollment file or operator review for the
hosted testnet wallet. The separate SUSD mint has no hosted channel flow.

## Build and test

Use Node 24, Rustup, OpenSSL with `req -addext`, Chrome and a Clang with the wasm32 backend.
On macOS install Homebrew LLVM or set `CC_wasm32_unknown_unknown` and
`AR_wasm32_unknown_unknown`. From the repository root run

```sh
npm --prefix deploy/lsp ci --ignore-scripts
npm --prefix wallet ci
(cd wallet && npx playwright install chrome)
make lsp-ci
npm --prefix wallet run typecheck
npm --prefix wallet test
make signer-ci
```

The Rust toolchain file selects Rust 1.95.0 and the wasm32 target. The lockfile pins
[Fiber v0.11.0-rc2](https://github.com/nervosnetwork/fiber/tree/b6f722f5a5459f56bc253547a713de69e4443b02/crates/fiber-lsp-sdk)
and the matching wasm-bindgen runtime and build library. `wallet/signer/build.sh` generates
the browser module under `target/browser`. The standard wallet build works without it.

The ordinary tests use local HTTPS, synthetic credentials and an unfunded synthetic channel.
Rust verifies both opening MuSig2 partial signatures against a synthetic peer. A private
Unix socket carries those test vectors to Chrome. The browser tests exercise Web Crypto,
IndexedDB, Web Locks, the WASM signer and the provider cursor. They compare both signatures
with native Rust after interruptions on either side of the durable write. The channel
tests also drop opening and funding replies, restart the private gateway, abort a
wallet-return write and check the resulting checkpoints against the published schema.
Chrome runs the pinned CCC signers against a simulated JoyID origin and simulated
Rei Wallet and UTXO Global extensions. The payment test checks 16 more partial
signatures, interrupts both payment directions and restores issued ecash and
cash-out change after lost replies.
The peer, mint, CKB responses, protection monitor and wallet accounts are synthetic.

To check the wallet witnesses with `ckb-debugger` 1.1.1 installed, run
`(cd wallet && FIBERNUTS_JOYID_VM=1 FIBERNUTS_NATIVE_VM=1 FIBERNUTS_EVM_VM=1 npx vitest run signer/joyid-lock.test.mjs)`.
Each flag enables one input lock. These opt-in tests fetch public contract cells
from two Pudge nodes and run the locks locally on synthetic RUSD openings with
valid and corrupted signatures. They never broadcast, contact the mint or validate
the other scripts.

For the opt-in test, start Docker with Compose and run `deploy/lsp/verify-signer.sh` after
building. It provisions a disposable RC2 node, connects to Pudge and tests registration,
lost-response recovery, nonce allocation, reload, renewal, epoch revocation and operator
reapproval in Chrome. It also creates a hash-only RUSD invoice on the disposable
tenant and checks the open status, expiry bounds, payee and Public T hint.
The test does not contact the RUSD mint, open a channel, use a funded key or move value.
It checks for zero open and pending channels and removes the disposable installation.

## Connect and fund

1. Select RUSD, choose **Connect wallet** and select an installed CCC wallet or
   JoyID Passkey. Installation links are separate. The supported funding locks
   are JoyID testnet main keys, native secp256k1 through Rei Wallet or UTXO Global,
   and EVM accounts with the CCC OmniLock address and personal signing support.
   Some other CCC wallets can connect to show an address only.
2. On first use FiberNuts requests a sign-in message as soon as you choose a
   supported account. Approve it in your wallet to continue to the channel amount.
   This links the browser, testnet provider and account without moving funds.
   Cancelling stops sign-in until you retry or choose another wallet. Reloading
   after a lost response checks the same registration.
3. Enter testnet RUSD held at the displayed CKB address. Budget for the 181 CKB
   reserve, network fee, any change cells and a plain 200 CKB recovery cell.
   The monitor checks recovery capacity again on the actual proposal. Keep that
   CKB available while the channel is open. Check route capacity in the direction
   you need. A new channel starts with all the RUSD on your side.
4. Check funds, request the proposal and review the address, inputs, amount, change
   and fees. **Continue to wallet** signs the two commitments for this exact proposal
   with the device key. **Sign and fund** requests your funding wallet signature.
   If the connection drops, continue with the same proposal. The browser checks
   where Fiber stopped before asking for another signature. It submits only
   the verified transaction to Fiber for broadcast.
   The same-tab JoyID return requires an explicit submission. Fiber can cancel
   after five minutes. If the wallet confirms **Funding stopped**, choose
   **Start another setup** to review a new proposal.
5. Wait for confirmation, peer connectivity and the protection check. Keep the tab
   open while signing. **Add cash from channel** and **Cash out to channel** use
   the custodial RUSD mint. Your RUSD ecash and on-chain wallet are separate.
6. Choose **Close channel** to review the exact cooperative payout and fee before
   confirming. Keep this browser available until the payout is confirmed. A peer
   closure may instead require a delayed settlement and a separate payout signature.

Use **Switch wallet** to choose another account. The first sign-in for a new
address runs automatically. Choosing the same address again, even through a
different supported connector, reopens its saved signer. After a reload with
multiple accounts, open **Fiber channel setup** and choose a saved address.
Switching leaves each channel and its payout address in place. RUSD ecash stays
with the browser and issuing mint. Select a pending transfer in **Activity** to
reopen its original channel.

**Keep your original browser data.** Disconnecting a wallet ends that connection.
The channel signer and ecash live in this browser. Reconnecting the same wallet in
a different browser does not restore them. After an interruption, open **Fiber
channel setup** on the original device to check the saved operation. Never sign a
replacement for an unknown result.

## Public build

Run `npm --prefix wallet run build:public` with Node 24. The wallet bundles the
browser entry into `dist/index.html`. The build checks both signer artifacts against
[their SHA-256 pins](../scripts/prepare-signer.mjs), fetching missing files from the
provider at build time. The browser loads the signer from its own origin. When the
signer changes, rebuild it, verify and publish both artifacts, then update the pins.
Deploy the gateway with `get_opening_status` and `confirm_unfunded_opening`
support before updating the wallet.
The separate `build:hosted` target produces `hosted.html` for integration tests.
Only the configured wallet origin is allowed to use the deployed service.

## Single-device operator drill

The following low-level setup is for isolated deployments using the single-device
gateway. The hosted wallet uses [self-service sign-in](../../deploy/lsp/self-service.mjs).

1. Configure the approved HTTPS origin and Public T key independently. Bind the Pudge
   genesis, RUSD type script, issuer, unit, wallet lock and shutdown lock. Call
   `HostedSigner.create(profile)` once. Save the public profile ID for deliberate restore.
2. Compare the client's public `approval` with the intended device and profile over an
   authenticated operator channel. It contains the profile ID and context digest, origin,
   Public T, RootSigner public key, derived tenant and device public key. This private gateway has no
   self-enrollment endpoint.
3. Call `register()` for a fresh RC2 proof. The provider attaches its registration
   credential only on loopback. The browser checks tenant, root, invoice key continuity
   and expiry before saving access. If the reply is lost, call `register()` again with
   the same signer. Each attempt gets a fresh request ID. Use `needsRenewal()` to renew
   before expiry. An `AuthExpired` session may register again. A signed-out session
   waits for explicit sign-in.
4. After reload, use `HostedSigner.restore(profile, profileId)` and `resume()`.
   Both renewal and resume query the tenant's channel inventory and poll channel and
   watchtower signing status for every binding. Unknown channels, inconsistent evidence
   and unresolved signatures block new work. `SignerReady` describes the signer alone.
5. `logout()` aborts pending network work and clears local access. Any outstanding
   cursor check waits for an explicit `register()`. `close()` releases writer ownership.
   Both invalidate review tickets. Neither operation revokes an already issued Fiber
   token or deletes recovery material.

The private [gateway](../../deploy/lsp/tenant-gateway.mjs) binds to loopback at the
approved HTTPS port and expects the RC2 RPC and [identity service](../../deploy/lsp/README.md)
in the same network namespace. Keep `PROVIDER_DIR` outside the checkout, mode 0700.
Provide the reviewed `approval.json`, exact `wallet-origin`, `tls.crt`, `tls.key` and a
short-lived operator `registration.token` with Fiber's `write("lsp")` permission. Run
`node deploy/lsp/tenant-gateway.mjs enroll` once, then use the `serve` subcommand.
The service requires its original SQLite file and matching approval on restart. On first
open, a ledger from the earlier private gateway gains a nullable `bearer_expires` column.
The existing device, cursor, replay history, hold and opening reservation remain intact.
The device must register again because the old ledger did not store credential expiry.

For suspected token theft, use the `suspend` subcommand and revoke the tenant token epoch
at Fiber. If Fiber rejects an unexpired tenant credential, the gateway suspends the
device and the browser reports `ReapprovalRequired`. Normal expiry permits renewal.
Verify ownership and current storage before using `reapprove`, then obtain a fresh proof.
Reapproval retains the original device, replay cursor and pending opening. A compromised
root, device or untrusted snapshot requires separate recovery. Keep the hold in place.

## Authorization and recovery limits

- The browser uses HTTPS polling with a short-lived [ES256 JWS](https://www.rfc-editor.org/rfc/rfc7518#section-3.4)
  signed by the enrolled device. It covers the full method and parameters, scope, previous
  cursor, request ID, times and tenant token digest when present. The gateway verifies and
  records the request before RPC dispatch. A delayed reply cannot reserve opening material
  after the signed deadline or a suspension. Fiber receives only its declared parameters.
  The tenant Biscuit travels in the authorization header. Registration uses the SDK's
  separate secp256k1 proof and can run without an existing token.
- A Web Lock allows one writer per profile. Self-service registration checks the
  funding lock and device ID for uniqueness in the same transaction that saves the
  signer. Changed provider settings for a known lock block enrollment. The private
  single-device drill still requires an empty store. Subsequent IndexedDB writes compare
  the previous revision and random tag, then commit the entire AES-GCM snapshot, including opaque SDK
  records, registration attempt, nonce pool, authorization and replay cursor. Only then
  may the vault release output. Restore validates the cursor and proves that the device
  key matches the enrolled public key. The provider recognizes only the last local cursor or
  its recorded in-flight successor after a lost response.
- `prepareOpening(intent)` locks one operation, peer, amount in RUSD base units, asset,
  tenant, chain and expiry to the allocated V2 material. The provider records an intent
  and material fingerprint. This operation cannot request funding or open a channel.
- `reviewOpening(channel)` and `confirmOpening(ticket)` require an independently verified
  local funding binding. Both channel listings must agree on the opening. For the RC2
  external funder, complete the incoming commitment first. Signing the peer's commitment
  requires the SDK's verified local exit and a matching transaction hash in the listing.
  Confirmation rechecks the request and persists the exact response before another
  authenticated poll. An identical outstanding request can reuse the saved response.
  A changed request, elapsed authorization or missing acknowledgement blocks progress.
- Recovery requires the same browser storage, both non-exportable CryptoKeys, the current
  signer records and a current, independently retained provider ledger. Clearing storage
  can permanently lose signing capability. A root alone cannot restore channels.
  Browser encryption cannot defend against malicious same-origin code, a compromised
  device or simultaneous rollback of both stores. There is no cross-device restore.
  Existing Cashu proof storage is unchanged.

## Private channel recovery

The normal `serve` command retains the signer-only boundary. The separate
`serve-channels` command is for a deliberately enrolled channel profile. It also needs
a private `status.token` with Fiber's `read("lsp")` permission. Only a boolean for this
tenant's bound channel can leave the provider's liveness check. Never expose either
operator credential to the browser. Keep the original ledger across restarts. It stores
the unsigned proposal, public keys, approved shutdown lock, request digests and matched
watch, funding and close acknowledgements. An authenticated retry of an acknowledged request
uses the saved receipt. The browser keeps the signed funding transaction and recovery
commitments in the sealed signer snapshot. Neither service exposes payment or
`abandon_channel` RPCs.

Use the private `HostedSigner.channel` interface with the [checkpoint contract](../../docs/hosted-lsp-contract.md#durable-channel-lifecycle).
Supply the independent HTTPS Pudge RPC origin and the reviewed `ChannelConfig.policy`
in the profile **before enrollment**. Pin the peer funding lock, contract scripts,
exact cell dependencies, delay, rates, fee and reserve limits and confirmation depth.
RC2 assembles a set of dependencies. The signer checks the complete set, including
dependency kinds, then freezes the order returned in the proposal.
Changing those values selects a different profile. The independent RPC must support
CKB transaction, block, live-cell and indexer queries. A missing cell alone cannot
identify a spend. An incomplete indexer search leaves the operation unresolved.

1. Call `channel.begin(null, amount, expires)` with positive decimal RUSD base units
   and a Unix millisecond deadline. Pass the current `channel.checkpoint` to each
   subsequent action. Register or resume the signer, then call `channel.prepare`.
   Only an unpublished request may be declined locally. After an interrupted
   `channel.open`, use the same operation and saved request. After expiry an attempted
   opening can still retrieve its exact cached proposal. A cache miss cannot dispatch
   a new opening. Review `channel.intent` and any bound proposal and explicitly call
   `channel.renewOpening(checkpoint, expires)` to approve a fresh deadline for the same
   operation. After a lost renewal reply, retry with the saved `channel.intent.expires`.
   The first acknowledgment advances the checkpoint revision once. Refresh the checkpoint
   before continuing. Renewal preserves keys, witnesses and earlier signatures. It cannot
   submit funding or extend Fiber's external funding timeout.
2. Inspect `channel.reviewFunding` before approving either signature. Costs show RUSD
   base units and CKB shannons. This implementation accepts a single wallet lock group
   starting at input zero, one peer funding lock and no separate service fee.
   Reconcile the saved proposal before renewing it or installing a watch. One
   `get_opening_status` request reads the two Fiber channel lists separately and,
   when needed, both signing queues. A lost status reply allows one repeat after
   reconciling the saved cursor. Signature submissions require a fresh review on retry.
   RC2 can remove a failed actor while retaining a matching `FUNDING_ABORTED`
   record in the pending list. Verify the rejection and independently confirm
   unchanged live inputs or a different transaction spending a frozen input at
   the required depth. After commitment review starts, require a removed actor
   and matching gateway evidence. A watch-only ledger can resolve an interrupted
   first review. After either commitment is sent, `confirm_unfunded_opening`
   checks the operation, channel, funding hash and both inventories. It records
   a rejection that prevents late dispatch only if no funding attempt exists.
   Keep the bound signer. A new setup uses fresh keys and references the rejected
   channel. A missing record or elapsed deadline alone cannot release it.
   For a live proposal install the public watch data with `channel.watch`. Review each opening lane with
   `reviewOpening` and submit only its current ticket with `submitOpening`.
3. `channel.walletRequest` requires both lanes and a verified local exit. It rechecks
   every frozen input against the independent RPC before each wallet handoff. Its
   continuation can accept one sign-only return through `channel.recordFunding`.
   This operation stores the signed bytes. Until their first release, the
   signer can still record `FundingAborted` with the gateway rejection above
   and all inputs live. It durably clears this permission before returning the
   bytes. Older signed records without this marker remain potentially submitted.
   `channel.submitFunding` rechecks the independent chain, current tenant
   request and protection before sending those
   bytes to Fiber for broadcast. On timeout, restore and call `channel.reconcile`
   before considering a retry. Never sign a replacement to resolve uncertainty.
4. Inspect both stage and problem. A past `ChannelReady` checkpoint cannot authorize
   a payment. The caller must supply fresh independent protection evidence for the
   same operation and binding. A missing monitor blocks dispatch and readiness.
5. For a cooperative close, call `channel.reviewClose(checkpoint, feeRate, cellDeps)`
   with the independently verified closing dependencies. Check both destination
   scripts, amounts and fee shares before calling
   `channel.close(checkpoint, { force: false, review }, monitor)`. Keep the device
   online. RC2 can publish a commitment after 30 seconds without a signature.
   The signer checks the live funding cell, both commitments, the current request
   and the entire approved transaction before answering. If interrupted, reconcile
   and use `channel.continueClose(checkpoint, monitor)` for the original approval.
   An RPC acknowledgement or Fiber's waiting flag cannot establish payout.
   Keep monitoring the original funding outpoint and any residual commitment
   until settlements are confirmed.
   A cooperative close needs both agreed payouts. A force close needs the matching
   commitment and net wallet payout after deducting any CKB supplied for settlement.
   Missing source transactions keep the close pending. If reconciliation changes the
   checkpoint, review it again before approving a close.
6. If a peer publishes its commitment, reconcile the original channel. When
   the watchtower requests a final balance withdrawal, use
   `channel.reviewPayout(checkpoint, feeRate, cellDeps)` with the reviewed
   CommitmentLock, authentication and RUSD dependencies. The chain RPC must
   support `get_header`, block median time and pool-aware live cells. The signer
   checks the published commitment, exact epoch delay or confirmed residual,
   destination, RUSD amount and fee. It only supports settled balances with
   no outstanding TLCs. The payout itself covers the fee. No extra wallet
   inputs are accepted. The last party can recover less CKB than its original
   reserve because the first withdrawal leaves only the residual cell's
   occupied capacity.

   Approve that transaction with `channel.submitPayout(checkpoint, review)`.
   After interruption, check the chain and current request before resuming.
   An identical outstanding request reuses the saved response. A spent input,
   changed request, expired deadline or watchtower backoff requires another
   observation. Keep the device and ledger until the confirmed withdrawal and
   the terminal channel state agree.

## RUSD payments

The website pins the RUSD mint node in the shared [provider policy](../src/hosted/provider.ts).
For a standalone operator drill, put the mint node public key in `PROVIDER_DIR/mint-node`
and run `node deploy/lsp/tenant-gateway.mjs serve-payments` with the existing
enrollment, ledger and channel credentials. The signer pins that key on first
use. The independent chain RPC must also support JSON-RPC batches, `get_tip_header`,
`get_block_median_time` and pool-aware live-cell checks.

For local timing, run the following from the wallet directory after building the
signer. The synthetic peer and mint exercise the real browser signer. The test adds
80 ms to each request after confirmation, checks persisted ecash, and reports
elapsed time, request counts and signer writes. The mobile case uses touch
emulation at 375 px and 4× CPU throttling. No public funds are involved.

```sh
SIGNER_BENCH_MS=80 npx --no-install playwright test --config signer/playwright.config.ts --grep "synthetic add cash timing"
```

- **Add cash from channel** verifies the signed mint invoice and routes
  through the approved public LSP node as the single trampoline. RC2 includes
  the full trampoline fee budget in the first hop. Review the exact channel
  debit, including the routing fee of up to 0.5% of the invoice. A changed
  first-hop debit cannot be signed.
  The wallet waits for a verified payment preimage, both signed balances and
  the original paid mint quote before requesting ecash.
- **Cash out to channel** creates a hash-only invoice. The mint can charge
  the input fee and up to the routing reserve. The signer checks live funding,
  both commitment histories and the recovery window before releasing the
  preimage. Channel credit and spendable browser change are separate results.
- **Check transfer** resumes the original operation after an interruption.
  Keep the tab open while signing. Preserve this browser's data and the
  provider ledger if any service is unavailable. A missing payment or melt
  reply never triggers another payment. The channel client disables automatic
  NUT-19 retries. It checks CDK's paid and issued totals and uses NUT-09
  with the original blinded outputs for lost issuance or missing change. Cancel
  review is available only before the dispatch record.

The separate private gateway retains request digests and fee bounds. The
encrypted device store holds signing material and the hold preimage. The
existing wallet snapshot stores Cashu proofs, reservations and prepared
outputs. All three records are needed for recovery. The two browser stores
commit separately, so an interrupted handoff may need an explicit review or
status check. A pending or conflicting result blocks another channel payment.

## Private JoyID integration

Import `JoyIdWallet` and `takeJoyIdReturn` from `wallet/src/hosted/joyid.ts` only in
the private client. Funding requires a native P-256 main key on JoyID testnet.
Subkeys can display an address but need additional transaction data for funding.

1. Pass the connected CCC signer to `JoyIdWallet.fromSigner(signer)` or call
   `JoyIdWallet.connect()` directly on a clean, secure page. Show `wallet.address` and
   use `wallet.lock` for both wallet and shutdown. Before enrollment, use
   `await JoyIdWallet.dependencies(rpc)` to resolve CCC's JoyID Type IDs on Pudge.
   Review and pin these outpoints in `wallet_deps` and include them alongside the
   reviewed RUSD and peer dependencies in `funding_deps`. An upgraded or missing
   contract blocks signing. Never rewrite the profile of an outstanding operation.
2. `wallet.discover(channel, amount)` estimates spendable inputs, the opening
   reserve, change capacity and fee headroom. It excludes cellbase, unrelated
   data and other assets including SUSD. Use `wallet.open(channel, checkpoint)`
   after preparation. RC2 chooses the actual inputs. Recover an interrupted open
   through `channel.open` with the original checkpoint and signer.
3. Inspect `await wallet.review(channel, checkpoint)` and complete both opening
   lanes as above. Show the exact account, network, mint, peer, ordered inputs,
   funding output, change, costs and device recovery warning. On explicit approval
   call `wallet.sign(ticket)`. The popup uses CCC's `signOnlyTransaction`. The
   signer persists the checked result at `FundingDispatchRecorded`. Only
   `channel.submitFunding` with fresh protection can hand it to Fiber.
4. For `wallet.sign(ticket, "redirect")`, JoyID signs a challenge derived from
   the frozen transaction. Use a dedicated return page without query logging,
   third-party scripts or referrers. Call `takeJoyIdReturn()` immediately to remove
   the SDK query, restore the same signer and pass its channel to the returned
   function. The callback checks the device continuation, account, passkey
   assertion, network and inputs. A lost or rejected return stays pending.
   A fresh approval retires the old continuation. Once recorded, reconcile the
   same outpoint without asking JoyID to sign again.

## Native CKB extensions

For Rei Wallet and UTXO Global, use the CKB signer with the standard Pudge
`Secp256k1Blake160` lock and 20-byte args. Call `nativeDependencies(rpc)` from
[`native-wallet.ts`](../src/hosted/native-wallet.ts) to check the genesis dep group.
Pin it in `wallet_deps` and include it exactly once in `funding_deps`, even if
the peer uses the same dep group. A plain change cell needs 61 CKB and an RUSD
change cell needs 142 CKB. The RC2 opening reserve still uses padded shutdown args.

Use `NativeWallet.fromSigner(signer)` with the selected CCC signer. The direct
helpers `NativeWallet.connect("rei")` and `NativeWallet.connect("utxoGlobal")` use the
same discovery, review and submission steps as JoyID. They have no redirect step.
An account or network change invalidates the current approval. Reconnect the
original testnet account to review again. Once funding is saved, check the
existing submission even if the extension is unavailable.

## EVM accounts

A connected EVM account uses its testnet CKB OmniLock address. Send only testnet
CKB and the pinned RUSD asset to that address. The adapter checks the recovered
account on the login message and the exact CKB transaction digest before accepting
the signature. The connector never requests an Ethereum transfer.

## Dependency review

The adapter uses the [pinned CCC release](../../docs/compatibility.md#browser-funding-target)
and its matching JoyID redirect helpers. The MIT-licensed React connector provides
discovery and the wallet picker. Its peer pairing option is disabled. The pinned
ethers development dependency exercises EVM signatures in tests.
The wallet lockfile overrides the nested
`ethers` WebSocket dependency to address [GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr).
The CKB utilities still pull in [elliptic](https://github.com/advisories/GHSA-848j-6mx2-7j84).
The wallet holds the funding key. The adapter uses Web Crypto for JoyID
assertions and CCC for native CKB signatures.
Check `npm --prefix wallet audit --omit=dev` before upgrading.

Run `cargo audit --file Cargo.lock` and inspect the target graph with
`cargo tree --locked --target wasm32-unknown-unknown` from `wallet/signer`.
The pinned SDK uses unmaintained [bincode](https://rustsec.org/advisories/RUSTSEC-2025-0141.html).
[Paste](https://rustsec.org/advisories/RUSTSEC-2024-0436.html) is a build-time macro and
[chrono](https://rustsec.org/advisories/RUSTSEC-2026-0543.html) is absent from the browser target.
The [faster-hex AVX2 warning](https://rustsec.org/advisories/RUSTSEC-2026-0306.html) concerns
an x86 path. The affected [rand version](https://rustsec.org/advisories/RUSTSEC-2026-0097.html)
comes through a compile-time integer macro without the custom logging feature. Recheck these
dependencies before changing the SDK pin or adding a native signing target.
