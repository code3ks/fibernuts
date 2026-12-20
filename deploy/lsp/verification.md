# Hosted recovery and interoperability

The [hosted browser flow](../../wallet/signer/README.md) uses the RUSD issuer at
`https://mint.fibernuts.xyz` on CKB testnet (Pudge). The [public LSP](https://lsp.fibernuts.xyz/v1/info)
supports wallet sign-in, funding and payments. External Fiber invoices remain available
for both issuers. A healthy endpoint says nothing about available routes or mint reserves.

## Reproduce the checks

Record `git rev-parse HEAD` for the wallet revision. This checkout pins
[Fiber v0.11.0-rc2](https://github.com/nervosnetwork/fiber/tree/b6f722f5a5459f56bc253547a713de69e4443b02),
[`fiber-lsp-sdk` 0.1.0](../../wallet/signer/Cargo.lock) and
[CDK v0.18.3](https://github.com/cashubtc/cdk/tree/b2035a3525c98b22226926bdc20fa128a1351ae5).
The [wallet lockfile](../../wallet/package-lock.json) selects CCC 1.3.6, CCC core
1.23.0, JoyID common 0.2.2 and cashu-ts 4.10.2.

Use Node 24, Rustup, rustfmt, Clippy, protoc, OpenSSL, Chrome and the
[signer build prerequisites](../../wallet/signer/README.md#build-and-test).
The signer selects Rust 1.95.0 and needs Clang with wasm32 support.
From the repository root in a clean checkout, run

```sh
npm --prefix deploy/lsp ci --ignore-scripts
npm --prefix wallet ci
npm --prefix relay ci
npm --prefix market ci
# Only if Chrome is missing. On Linux, add --with-deps for system dependencies.
(cd wallet && npx playwright install chrome)
make ci
```

Ordinary CI uses local fixtures for economic operations. The following two opt-in
checks read live public data without a wallet or local FNN.

```sh
node deploy/lsp/verify-public.mjs
node deploy/lsp/verify-payout.mjs
```

Expect `match` for `health`, `hostedLsp`, `rusdMint` and `susdMint`. The four GETs
compare the [routed provider's identity and signup settings](README.md) and each
issuer's Fiber unit and output recovery support. A changed declaration, including
registration closing at capacity, returns `mismatch`. A failed read returns
`unavailable`. Both exit nonzero. The second command checks the
[historical on-chain payouts](#check-the-historical-payouts).

To check wallet signatures locally with `ckb-debugger` 1.1.1, run

```sh
(cd wallet && FIBERNUTS_JOYID_VM=1 FIBERNUTS_NATIVE_VM=1 FIBERNUTS_EVM_VM=1 npx vitest run signer/joyid-lock.test.mjs)
```

Two Pudge endpoints agreed on the contract cells. CKB-VM accepted valid JoyID,
native CKB and EVM OmniLock input groups and rejected altered signatures.
These tests use synthetic accounts and never broadcast a transaction.

### Interruption and recovery checks

| Interruption or invalid input | Expected result and recovery | Coverage |
| --- | --- | --- |
| Registration reply lost, proof replayed, credential expired or revoked | A new proof under the original root resumes the same tenant. Expiry permits renewal. Revocation requires operator reapproval. A replay cannot dispatch again. | [Tenant lifecycle](../../wallet/signer/tests/tenant.spec.mjs), [interruptions](../../wallet/signer/tests/interruptions.spec.mjs) |
| Revoked stream or delayed signing reply | The gateway refuses both subscription topics. Suspension drops the in-flight poll and survives restart. After reapproval, query both signing queues with current credentials. | [Gateway](tenant-registry.test.mjs) |
| Rolled-back signer, second writer or interrupted nonce save | Stop signing. Preserve the current browser profile and provider ledger. A stale copy cannot resume by creating a new signer. | [Interruptions](../../wallet/signer/tests/interruptions.spec.mjs), [signing](../../wallet/signer/tests/signing.spec.mjs) |
| Wrong network, issuer, asset, channel or recovery record | Reject before sending. Switching to SUSD and reloading leaves the pending RUSD cash-out with its original issuer. Switch back to RUSD to recover change once. | [Profile](../../wallet/signer/tests/boundary.spec.mjs), [settlement](../../wallet/src/hosted/settlement.test.ts), [browser payments](../../wallet/signer/tests/payments.mjs) |
| Altered funding witness, lost submission or conflicting spend | Refuse changed bytes. Reconcile the original transaction and input spenders. Confirmed funding can reach `ChannelPending`. Only confirmed conflict plus matching abort evidence permits `FundingAborted`. | [Funding](../../wallet/signer/src/tests/recovery.rs), [browser handoff](../../wallet/signer/tests/channel.spec.mjs) |
| Channel pending or capacity too low | No new payment quote. Check channel status, wait for readiness or reduce the amount. Add cash uses local capacity. Cash out needs remote capacity and sufficient ecash for fees. | [Settlement](../../wallet/src/hosted/settlement.test.ts) |
| LSP unavailable, duplicate action or missing payment reply | Keep the original operation and reservations. Use **Check transfer** after reconnecting. Reconcile signed balances and mint state separately. Recover missing issuance or change with the original blinded outputs. | [Browser payments](../../wallet/signer/tests/payments.mjs) |
| Held invoice with missing protection, an unprotected peer commitment or too little time | Withhold the preimage. Keep checking the original transfer. The signer checks the later of device and chain time against the SDK recovery margin plus 30 seconds, including retries. | [Release boundary](../../wallet/signer/src/tests/recovery/payment.rs) |

The browser tests use synthetic chain, mint and JoyID responses. The evidence check
scans these notes, the wallet walkthrough and the settlement manifest. The wallet tests use synthetic secrets
to check error messages. Keep raw RPC bodies, signer records, payment identifiers,
invoices, proofs and screenshots out of reports.

### Opt-in Pudge checks without funding

After `make ci`, use the [operator prerequisites](README.md#verify-before-publishing)
and a local Docker engine. Keep the browser test ports available.

```sh
deploy/lsp/verify.sh
deploy/lsp/verify-signer.sh
```

Both passed with disposable Fiber `0.11.0-rc2` nodes. The first checked local HTTPS,
authorization, cold restart and encrypted restore to empty volumes. Public T, tenant
and invoice identities matched. The second ran Chrome against RC2, including a lost
registration reply, credential revocation, reapproval, an unpaid hash-only RUSD
invoice and reuse of the original opening material. No channel opened or payment moved.

### Opt-in channel restore on a disposable devnet

Use the [Fiber source](https://github.com/nervosnetwork/fiber/tree/b6f722f5a5459f56bc253547a713de69e4443b02)
at `b6f722f5a5459f56bc253547a713de69e4443b02` and the
[companion Fiber Forge checkout](../devnet.md) at
[`2b05165fe32e5e0d8791419e749e813b8f9ad392`](https://api.github.com/repositories/1293459215/commits/2b05165fe32e5e0d8791419e749e813b8f9ad392).
Build Forge with `npm ci && npm run build` in its checkout. Install the wallet dependencies
and the Rust build prerequisites for Fiber. Use a local Docker engine on a private test host.
The SDK test agent exposes a temporary loopback control port.

```sh
deploy/lsp/devnet/verify.sh /path/to/fiber /path/to/fiber-forge
```

The drill passed with CKB `0.207.0`, the project's RC2 provider image and the matching
upstream SDK test agent. It uses Forge's genesis fixture, generated wallet keys and
100,000,000 base units of synthetic `simple_udt` in one private channel. It contacts
no mint and accepts no external funding address. It stops the provider before each
restart and keeps the dev chain and local signer separate from the provider snapshot.

On both a cold restart and an encrypted restore to fresh volumes the original tenant
resumed. The two sides agreed on the private channel, asset, outpoint, balances and
empty pending TLCs. Each retained its own commitment hash. The funding cell was live,
both signing queues were clear and the saved signer resumed without registration
authority. The disposable chain, signer and provider volumes are removed on exit.
The five additional service volumes use disposable markers to check backup coverage.
This tests a quiescent channel. Never restore a stale snapshot over newer signing state.

### Supervised Pudge payment result

On December 18, 2026, a [supervised browser run](https://github.com/code3ks/fibernuts/pull/51)
used a test-only CCC funding account, isolated browser signer, independent monitor,
Fiber `0.11.0-rc2` and the RUSD mint running stock CDK `0.18.3`. The client ran no FNN.
All amounts below are testnet RUSD.

| Confirmed step | Client channel balance | Spendable ecash | Reconciliation |
| --- | ---: | ---: | --- |
| Opening | 1.0000 | 0.00 | Funding alone issued no ecash. |
| Add cash | 0.8995 | 0.10 | The channel paid 0.10 plus a 0.0005 routing fee. The mint issued 10 cents. |
| Cash out | 0.9495 | 0.03 | The channel received 0.05. The mint charged 0.05 plus the full 0.02 routing reserve. Mint input and LSP service fees were zero. |

After lost responses and reloads, reconciliation recovered the original outputs.
Two spendable proofs totaled 0.03. The 0.02 is the fee charged in whole ecash cents.
Do not infer a raw node fee from it or add the reserve twice.

**Close incident.** The peer published a commitment after the closing handshake timed
out. Monitoring continued through the settlement delay. The residual commitment
still needed a separate spend. The client recovered 0.9495 RUSD and the provider
received 0.0505 RUSD. Together they account for the original 1.0000 RUSD.

The [revised close procedure](../../wallet/signer/README.md#private-channel-recovery)
reviews both outputs and fee allocation before shutdown to avoid a second interactive
approval inside RC2's 30-second window. It passed on a disposable devnet and in the subsequent
self-service Pudge runs below.

### Check the historical payouts

Run `node deploy/lsp/verify-payout.mjs` from the repository root with Node 24.
The [reader](verify-payout.mjs) checks Pudge genesis and the same four blocks
through `testnet.ckb.dev` and `testnet.ckbapp.dev`. It follows the spent outpoints,
checks the RUSD script and amounts and reconciles the original funding inputs.
It requires no account or local FNN and cannot submit a transaction. A failed read
leaves the evidence unconfirmed. Chain data alone cannot verify Cashu issuance,
off-chain routing or the wallet approval experience.

| Pudge block | Transaction index (zero-based) | Result in test CKB |
| ---: | ---: | --- |
| 23428727 | 7 | Funding locked 362. The client supplied 181 plus 0.00001962 of the total 0.00002856 opening fee. |
| 23428828 | 3 | The unilateral close spent the funding output and left 361.99999405 in the commitment. |
| 23430636 | 11 | The provider received 181.99998272 net after deducting the extra CKB it supplied. The residual held 180. |
| 23430663 | 2 | The client withdrew 179.99998796 from that residual. Total closing and settlement fees were 0.00002932. |

The client received less CKB than its opening reserve because the first withdrawal
left only the residual cell's occupied capacity. The provider received more than its
initial reserve. Closing costs reconcile as `362 − 179.99998796 − 181.99998272 = 0.00002932` CKB.

### Self-service Pudge checks

Use the [wallet walkthrough](wallet.md) to try the public deployment with a
persistent browser profile, a supported testnet account and your own test RUSD
and CKB. This opens a real testnet channel. Only proceed if you can keep the
signer available and follow settlement through withdrawal.

On December 20, 2026, a [native CKB test signer through CCC](https://github.com/code3ks/fibernuts/pull/54)
signed in through the public gateway. The provider accepted the matching private
channel. Starting with 1 RUSD, the browser added 0.05 to ecash and paid 0.00025
in routing. Cashing out 0.02 left 0.01 in ecash after fees. The cooperative close
returned 0.96975 RUSD and 180.99998466 CKB to the test wallet. Two Pudge endpoints
confirmed the payout.

An [isolated Chrome run with an EVM test signer](https://github.com/code3ks/fibernuts/pull/61)
also funded, added cash, cashed out and closed cooperatively. Dropping five
responses in a separate opening still produced one proposal, two commitments
and one funding submission. These tests did not use an installed MetaMask
extension or a live JoyID passkey.

The [fee-inclusive review](https://github.com/code3ks/fibernuts/pull/62) treats
the entered amount as a maximum. A separate Pudge add-cash check with a 1 RUSD
limit produced 0.99 in ecash, a 0.00495 routing fee and a 0.00505 remainder in
the channel. The new balance and single activity entry survived reload.

### Signing and storage limits

- The wallet signature authorizes signup. The device signs channel updates and
  the funding wallet separately approves the frozen transaction. Preserve the
  original device, encrypted signing state, provider ledger and browser ecash
  store. The [node backup](README.md#backup-and-restore) cannot restore the device.
- A single writer persists the nonce allocation and exact response before release.
  Missing state, a stale cursor or a different request blocks progress. Browser
  storage cannot protect against origin compromise or coordinated rollback.
- The signer checks the invoice, funding cell, both protected commitments and
  recovery window before releasing a held payment's preimage. The public observer
  shares a host with the LSP. An outage can interrupt both. Keep monitoring
  settlement deadlines. The close tests do not establish unattended recovery.
- See the [credential limits](../../wallet/signer/README.md#authorization-and-recovery-limits),
  [dependency notes](../../wallet/signer/README.md#dependency-review) and
  [private reporting policy](../../SECURITY.md). This is testnet evidence with
  no independent audit or mainnet approval.

### Issuer isolation

**Separate SUSD result.** On December 20 the [public metadata check](verify-public.mjs)
found the independent CDK `0.18.3` issuer advertising `fiber` for `susd` in both directions.
The [browser fixture](../../wallet/signer/tests/payments.mjs) switched issuers during
RUSD change recovery, then resumed the original transfer. No hosted SUSD payment was tested.

## External compatibility as of 2026-12-20

- **Fiber team service.** The [wallet](https://www.fiber.world/docs/build/sdk/hosted-lsp)
  and [operator](https://www.fiber.world/docs/operate/hosted-lsp) examples use
  `0.11.0-rc1`. Neither guide nor the [announcement](https://talk.nervos.org/t/fiber-lsp-the-last-piece-of-the-puzzle-for-mobile-wallets/11408)
  identified a team-operated Pudge registration endpoint with a published Public T key.
  No external tenant was registered. The external service version and interoperability
  are unknown. Keep using the project setup. When a service is available, verify the
  operator, key, chain, RPC version and registration policy before an unfunded run.
- **Signer availability.** [RC2](https://github.com/nervosnetwork/fiber/blob/b6f722f5a5459f56bc253547a713de69e4443b02/docs/lsp.md)
  leaves existing subscriptions open after revocation. The browser uses authenticated
  polling. Keep the signing tab online and use **Check status** after interruption.
  The [reported slowdown on older channels](https://github.com/nervosnetwork/fiber/issues/1834)
  was not measured here. A timeout requires reconciliation and independent payout
  monitoring. Keep the original device and ledger. There is no cross-device restore.
- **Payment limits.** Hosted receipt uses one part. If the route lacks capacity,
  try a smaller new transfer or the external invoice flow after resolving any pending
  operation. A missing protection service blocks further signing. SUSD has its
  own issuer, proof store and liquidity requirements.

### Loop and rebalancing

The [Loop proposal](https://github.com/nervosnetwork/fiber/pull/1643) was open at
[revision 14d6f8c](https://github.com/nervosnetwork/fiber/blob/14d6f8c8384b6a2fcfd04e88ded155755d064f17/docs/specs/liquidity-management.md).
Loop In exchanges on-chain funds for Fiber balance. Loop Out exchanges Fiber balance
for an on-chain payout. The proposal reports gaps in UDT Loop Out payment propagation
and refund handling. This comparison is based on source review only.

FiberNuts calls neither swap. Each would require its own provider quote, fees, chain
locks, deadlines and refund recovery. Operators manage directional channel liquidity
separately for each asset. Rebalancing cannot settle a Cashu receive, replace a
missing mint response or authorize a second payment.
