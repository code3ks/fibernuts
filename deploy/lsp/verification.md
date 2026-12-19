# Hosted recovery and interoperability

The private browser flow uses the RUSD issuer at `https://mint.fibernuts.xyz` on CKB
testnet (Pudge). The [public LSP](https://lsp.fibernuts.xyz/v1/info) exposes status
and identity only. The public wallet still uses external Fiber invoices for both
issuers. A healthy endpoint says nothing about available routes or mint reserves.

## Reproduce the checks

Use the [operator prerequisites](README.md) and [clean checkout instructions](review.md#revisions).
Run these checks from the repository root. Ordinary CI uses local fixtures only.

```sh
make evidence-ci lsp-ci wallet-ci signer-ci
```

On December 19, 2026, the full `make ci` run passed 466 tests. Three live adapter
tests stayed excluded. The opt-in checks below ran separately. For the JoyID lock
check, install `ckb-debugger` 1.1.1 and run the following from the repository root.

```sh
(cd wallet && FIBERNUTS_JOYID_VM=1 npx vitest run signer/joyid-lock.test.mjs)
```

Two Pudge endpoints agreed on the five contract cells. CKB-VM accepted the synthetic
input group's signature and rejected an altered one. The check never submitted a
transaction or requested a live passkey.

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
This tests a quiescent channel. Never restore a stale snapshot over newer signing state.

### Supervised Pudge payment result

On December 18, 2026, a [supervised browser run](https://github.com/code3ks/fibernuts/pull/51)
used a test-only CCC funding account, isolated browser signer, independent monitor,
Fiber `0.11.0-rc2` and the RUSD mint running stock CDK `0.18.3`. The client ran no FNN.
The [private wallet procedure](review.md#clean-browser-procedure) describes the separate
JoyID path. All amounts below are testnet RUSD.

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
approval inside RC2's 30-second window. It passed on a disposable devnet. A cooperative
close on Pudge, live JoyID funding and unattended protection remain unverified.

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

### Issuer isolation

**Separate SUSD result.** On December 19 the [public metadata check](verify-public.mjs)
found the independent CDK `0.18.3` issuer advertising `fiber` for `susd` in both directions.
The [browser fixture](../../wallet/signer/tests/payments.mjs) switched issuers during
RUSD change recovery, then resumed the original transfer. No hosted SUSD payment was tested.

## External compatibility as of 2026-12-19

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
