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
with native Rust after interruptions on either side of the durable write.

For the opt-in test, start Docker with Compose and run `deploy/lsp/verify-signer.sh` after
building. It provisions a disposable RC2 node, connects to Pudge and tests registration,
lost-response recovery, nonce allocation, reload, renewal, epoch revocation and operator
reapproval in Chrome.
The test does not contact the RUSD mint, open a channel, use a funded key or move value.
It checks for zero open and pending channels and removes the disposable installation.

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
- A Web Lock serializes one origin. A strict IndexedDB transaction compares the previous
  revision and random tag, then commits the entire AES-GCM snapshot, including opaque SDK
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
  Installing verified bindings, dispatching funding, submitting signatures and handling
  watchtower spends require the separate channel and wallet integration. The private
  gateway exposes none of these mutations.
- Recovery requires the same browser storage, both non-exportable CryptoKeys, the current
  signer records and a current, independently retained provider ledger. Clearing storage
  can permanently lose signing capability. A root alone cannot restore channels.
  Browser encryption cannot defend against malicious same-origin code, a compromised
  device or simultaneous rollback of both stores. There is no cross-device restore.
  Existing Cashu proof storage is unchanged.

## Dependency review

Run `cargo audit --file Cargo.lock` and inspect the target graph with
`cargo tree --locked --target wasm32-unknown-unknown` from `wallet/signer`.
The pinned SDK uses unmaintained [bincode](https://rustsec.org/advisories/RUSTSEC-2025-0141.html).
[Paste](https://rustsec.org/advisories/RUSTSEC-2024-0436.html) is a build-time macro and
[chrono](https://rustsec.org/advisories/RUSTSEC-2026-0543.html) is absent from the browser target.
The [faster-hex AVX2 warning](https://rustsec.org/advisories/RUSTSEC-2026-0306.html) concerns
an x86 path. The affected [rand version](https://rustsec.org/advisories/RUSTSEC-2026-0097.html)
comes through a compile-time integer macro without the custom logging feature. Recheck these
dependencies before changing the SDK pin or adding a native signing target.
