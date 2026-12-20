# Private hosted signer

This is the device signer for a single, operator-approved browser profile on CKB testnet
(Pudge), scoped to RUSD at `https://mint.fibernuts.xyz`. It follows the
[hosted adapter contract](../../docs/hosted-lsp-contract.md). The public wallet bundle and
the public LSP routes have no registration, signing or hosted payment controls.

## Build and test

Use Node 24, Rustup, OpenSSL with `req -addext`, Chrome and a Clang with the wasm32 backend.
On macOS install Homebrew LLVM or set `CC_wasm32_unknown_unknown` and
`AR_wasm32_unknown_unknown`. From the repository root run

```sh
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
the private module under `target/browser`. The standard wallet build works without it.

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
`(cd wallet && FIBERNUTS_JOYID_VM=1 FIBERNUTS_NATIVE_VM=1 npx vitest run signer/joyid-lock.test.mjs)`.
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

## Private wallet setup

The separate `hosted.html` entry adds **Connect wallet** and **Fiber channel setup**
to the RUSD home screen. SUSD keeps its existing invoice path. Use the same device and browser
profile to return to a saved opening or payment. Clearing site data can lose the
channel signer and ecash even if the funding wallet still works. Funding a
channel alone never credits a Cashu balance.

After building the signer, use the reviewed RUSD values in
[`.env.example`](../.env.example) and set `VITE_SUSD_MINT_URL=https://susd.fibernuts.xyz`
for the second issuer. Run `npm --prefix wallet run build:hosted`. Serve
`wallet/signer/target/hosted/` on a dedicated private HTTPS origin. Disable request
query logging for the JoyID return and use no third-party resources. Keep this
origin stable and separate from the public wallet.

Open **Connect wallet** in a regular browser to use the
[CCC React connector](https://docs.ckbccc.com/en/docs/packages/core-packages/connector-react).
Choose **JoyID Passkey** and approve the sign-in on `testnet.joyid.dev`, or
select an installed Rei Wallet or UTXO Global CKB extension set to testnet.
Check the displayed CKB address against the wallet. Connecting requires no
channel profile, creates no device signer and requests no funding signature.
The picker remembers the provider name. After reload, reconnect explicitly.
**Disconnect** ends the app connection and discards pending approvals.
It leaves saved channel and payment records intact.

For channel funding, supply `/channel-profile.json` privately, outside the checkout and build output,
as compact `application/json` with no trailing whitespace. Set `preview` to `false`
and choose one of the following configuration formats.

- `profile` contains one [HostedProfile](../src/hosted/profile.ts). A JoyID
  main-key lock permits JoyID funding. A standard CKB secp256k1 lock permits
  Rei Wallet and UTXO Global for the same address.
- `wallets` maps one or more of `joyid`, `rei` and `utxoGlobal` to a complete
  HostedProfile for each approved account.

Use the same LSP origin, node, Pudge RPC and independent HTTPS `funding.monitor`
origin across profiles. Each profile must use the same lock for funding and
shutdown and include its reviewed [funding policy](../src/hosted/channel.ts).
Keep the enrolled profile available and unchanged. After enrollment, only
wallets matching that exact profile can resume setup. Never include credentials
or private keys in this file.

**Fiber channel setup** reuses the connected CCC signer after checking the
provider and address against the profile. With no profile (HTTP 404), a new
device can still connect and copy its address for the operator. An enrolled
device needs its original profile to resume.

The tester connects the approved wallet, creates the device signer and shares
the public enrollment file privately with the operator. Verify it before installing
it as `approval.json` and enabling [channel access](#private-channel-recovery).
The tester registers, checks funds, requests a proposal and approves each
commitment separately. The wallet signs only. The separate submit action asks Fiber
to broadcast. After an interruption, check the original transaction on this device.

An independent monitor must accept a credentialless JSON POST to `/v1/protection`
from the approved wallet origin. Only after establishing current coverage for
the specified channel and funding hash may it return the same `operation`,
`binding` and fresh `challenge`, plus `protected_until` in Unix milliseconds, as
compact JSON. A challenge echo alone cannot establish coverage. This repository
does not supply a live monitor. Missing or stale evidence blocks dispatch and
readiness. The UI requires a new check after navigation, reload, disconnection,
credential expiry or at most 30 seconds. Payments require a separate opt-in.

The browser suite runs both JoyID paths and both extensions from an empty wallet
with simulated funding and protection, including a lost reply and an issuer change. Run
`make signer-ci` to reproduce it without an account, operator or funded node.

## Enrollment and access

1. Configure the approved HTTPS origin and Public T key independently. Bind the Pudge
   genesis, RUSD type script, issuer, unit, wallet lock and shutdown lock. Call
   `HostedSigner.create(profile)` once. Save the public profile ID for deliberate restore.
2. Compare the client's public `approval` with the intended device and profile over an
   authenticated operator channel. It contains the profile ID and context digest, origin,
   Public T, RootSigner public key, derived tenant and device public key. There is no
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
- A Web Lock allows one writer per profile. Enrollment checks that the origin's signer
  store is empty in the same transaction that saves the device. Two tabs with different
  operator settings cannot create competing profiles. Subsequent IndexedDB writes compare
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
funding and close acknowledgements. An authenticated retry of an acknowledged request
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
   before continuing. Renewal preserves keys, witnesses and earlier signatures and cannot submit funding.
2. Inspect `channel.reviewFunding` before approving either signature. Costs show RUSD
   base units and CKB shannons. This implementation accepts a single wallet lock group
   starting at input zero, one peer funding lock and no separate service fee.
   Install the public watch data with `channel.watch`. Review each opening lane with
   `reviewOpening` and submit only its current ticket with `submitOpening`.
3. `channel.walletRequest` requires both lanes and a verified local exit. It rechecks
   every frozen input against the independent RPC before each wallet handoff. Its
   continuation can accept one sign-only return through `channel.recordFunding`.
   This operation stores the signed bytes. `channel.submitFunding` rechecks the
   independent chain, current tenant request and protection before sending those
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

## Private RUSD payments

Use a private, approved test setup with an independent protection service and a
working RUSD route. Keep the public endpoints read-only. To enable the payment
controls, add a top-level `mintNode` alongside `profile` and `preview`. Use the
RUSD mint's independently confirmed Fiber payee key, a compressed public key in
lowercase hex without `0x`. Put the same public key in `PROVIDER_DIR/mint-node`
and run `node deploy/lsp/tenant-gateway.mjs serve-payments` with the existing
enrollment, ledger and channel credentials. The signer pins that key on first
use. The independent chain RPC must also support `get_block_median_time` and
pool-aware live-cell checks.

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

Public hosted onboarding remains disabled. The supervised test path still needs
long-lived independent protection, recovery coverage and funded verification
with the actual wallets before public use.

## Dependency review

The private adapter uses the [pinned CCC release](../../docs/compatibility.md#browser-funding-target)
and its matching JoyID redirect helpers. The MIT-licensed React connector provides
discovery and the wallet picker in the private build. Its peer pairing option
is disabled. The public wallet entry imports neither the picker nor the signer.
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
