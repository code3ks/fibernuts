# Hosted recovery and interoperability

The [hosted browser flow](../../wallet/signer/README.md) uses the RUSD issuer at
`https://mint.fibernuts.xyz` on CKB testnet (Pudge). The [public LSP](https://lsp.fibernuts.xyz/v1/info)
supports wallet sign-in, funding and payments. External Fiber invoices remain available
for both issuers. A healthy endpoint says nothing about available routes or mint reserves.

## Reproduce the checks

Use the [operator prerequisites](README.md) and [browser build](../../wallet/signer/README.md).
Run these commands from the repository root. Ordinary CI uses local fixtures only.

```sh
make evidence-ci lsp-ci wallet-ci signer-ci
```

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
scans these notes and the settlement manifest. The wallet tests use synthetic secrets
to check error messages. Keep raw RPC bodies, signer records, payment identifiers,
invoices, proofs and screenshots out of reports.

### Opt-in Pudge checks without funding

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
[companion Fiber Forge checkout](../devnet.md) at `2b05165fe32e5e0d8791419e749e813b8f9ad392`.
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
This tests a quiescent channel. Never restore a stale snapshot over newer signing state.

### Supervised Pudge payment result

A [separate browser run](https://github.com/code3ks/fibernuts/pull/51) used an isolated
test signer, independent monitoring, Fiber `0.11.0-rc2` and stock CDK `0.18.3` with
the RUSD mint. With no local Fiber node, the browser added 0.10 RUSD and cashed out
0.05 RUSD. Lost replies and reloads left 0.03 RUSD in ecash after fees without a
duplicate payment. The peer closed after a timeout. The final on-chain recovery was
0.9495 RUSD. The revised cooperative close passed separately on devnet.

### Self-service Pudge check on 2026-12-20

The release build used a dedicated native CKB test signer through CCC, the public
gateway, Fiber `0.11.0-rc2` and the RUSD mint on CDK `0.18.3`. A wallet message
registered the device. Fiber accepted a private 1 RUSD channel automatically.
The browser added 0.05 RUSD, cashed out 0.02 RUSD and retained 0.01 RUSD in ecash
after fees. The cooperative close returned 0.96975 RUSD and 180.99998466 CKB to
the test wallet, matching the review.
Two Pudge RPCs confirmed the payout. This run did not exercise a real JoyID passkey,
an installed MetaMask extension or unattended recovery.

## External compatibility as of 2026-12-18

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
  operation. A missing protection service blocks further signing. Public onboarding
  remains disabled. SUSD has its own issuer, proof store and liquidity requirements.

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
