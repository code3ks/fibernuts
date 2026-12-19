# Reviewing a hosted RUSD channel on Pudge

**The public LSP serves status only.** A supervised test on a separate private provider
completed both payment directions and recovered the channel payout. It used a test
account with CCC. The JoyID browser tests use a simulated wallet. Live passkey funding
and unattended recovery still need evidence. Keep public hosted access disabled.

## What you can reproduce

| Check | Environment | What it establishes |
| --- | --- | --- |
| `node deploy/lsp/verify-public.mjs` | Four HTTPS GETs, no login | The reference node reports the pinned Pudge identity, asset and closed public controls. Each mint advertises its own Fiber unit and output recovery. |
| `make ci` | Local fixtures and Chrome | A clean browser exercises both JoyID return paths, interrupted setup, payment recovery and switching issuers. All economic inputs are synthetic. |
| [Operator and browser drills](verification.md#opt-in-pudge-checks-without-funding) | Disposable RC2 nodes on Pudge | Registration, renewal, revocation, restart, restore and an unpaid invoice. No funded channel. |
| [Channel restore](verification.md#opt-in-channel-restore-on-a-disposable-devnet) | Local CKB, synthetic UDT | One quiescent private channel and its original signer survive a cold restart and an encrypted restore. |
| [Historical payout check](verification.md#check-the-historical-payouts) | Two read-only Pudge RPCs | Funding, the commitment spend and both net payouts agree on chain. No wallet is required. |
| [Supervised payment record](verification.md#supervised-pudge-payment-result) | Pudge RUSD | Historical test with no FNN on the client. Repeating it requires an operator, an independent monitor and approved test funding. |

For the public check, expect `match` for `health`, `readOnlyLsp`, `rusdMint` and
`susdMint`. A different declaration gives `mismatch`. An unreadable endpoint gives
`unavailable`. Either exits nonzero. The SUSD result is independent. Metadata cannot
prove liquidity, reserves, signer availability or a successful payment.

### Revisions

The [reviewed wallet and signer](https://github.com/code3ks/fibernuts/tree/cdd07f90a3de040005634fab07675a33cceb5cbf/wallet)
include the [payment implementation](https://github.com/code3ks/fibernuts/pull/51)
and [recovery checks](https://github.com/code3ks/fibernuts/pull/52). These results
update the earlier [compatibility targets](../../docs/compatibility.md).

| Component | Pin |
| --- | --- |
| FNN and `fiber-lsp-sdk` | [Fiber v0.11.0-rc2](https://github.com/nervosnetwork/fiber/tree/b6f722f5a5459f56bc253547a713de69e4443b02), SDK crate `0.1.0`. Check the [image digest and Public T](README.md) and [SDK lock](../../wallet/signer/Cargo.lock). |
| Processor and stock mint | [CDK v0.18.3](https://github.com/cashubtc/cdk/tree/b2035a3525c98b22226926bdc20fa128a1351ae5). The [RUSD deployment](../compose.yaml) pins the mint image. |
| Private wallet | [Lockfile](../../wallet/package-lock.json) with `@ckb-ccc/ccc` 1.3.6, `@ckb-ccc/core` 1.23.0, `@joyid/common` 0.2.2 and `@cashu/cashu-ts` 4.10.2. The private entry uses CCC directly. |

From a clean checkout, record `git rev-parse HEAD`. Use Node 24, Rustup, rustfmt,
Clippy, protoc, OpenSSL, Chrome and a [WASM-capable compiler](../../wallet/signer/README.md#build-and-test).
The signer selects Rust 1.95.0. Install Chrome if missing. On Linux the Playwright
installer can also install system dependencies with `--with-deps`.

```sh
npm --prefix wallet ci
npm --prefix relay ci
npm --prefix market ci
# Only if Chrome is missing
(cd wallet && npx playwright install chrome)
make ci
```

Run opt-in drills separately. The signer tests need two consecutive loopback ports
starting at `SIGNER_TEST_PORT` (default 15180). To build the private entry with the
project RUSD settings after CI, review [the build variables](../../wallet/.env.example)
and run the following in a clean shell. Keep credentials out of the build.

```sh
(cd wallet && node --env-file=.env.example --run build:hosted)
```

The private build goes to `wallet/signer/target/hosted/`. The normal public build has
no hosted setup.

## Before you start

The following procedure is for a supervised test with a **new** account. Keep any
existing profile intact. Stop before funding if any prerequisite is missing.

1. The operator supplies a separately provisioned Pudge provider with a routable
   RUSD channel to [the mint](https://mint.fibernuts.xyz/v1/info). Verify both
   directions, the provider's own Public T and the mint's Fiber payee key independently.
   The [status installation](README.md) must remain unfunded.
2. Follow [private wallet setup](../../wallet/signer/README.md#private-wallet-setup)
   on a dedicated HTTPS origin. Pin the native JoyID testnet main-key lock for funding
   and shutdown, current cell dependencies, an independent chain RPC, fee and delay
   limits and a separate protection monitor. Use `preview` set to `false` and configure
   [payment access](../../wallet/signer/README.md#private-rusd-payments) on both sides.
   This repository provides a monitor client. The operator must arrange actual coverage
   and a tested exit procedure through settlement, including when the browser is offline.
3. Use a fresh persistent browser profile and a testnet wallet with RUSD and test CKB.
   The [capacity estimate](../../wallet/src/hosted/joyid.ts) allows 181 CKB for the
   client reserve including the shutdown allowance, 144 CKB if RUSD change is needed
   and 63 CKB for a separate plain change cell when required. Budget for chain fees
   and recovery too. Change remains in the wallet. Check the actual proposal.

## Clean browser procedure

1. Open the private `hosted.html` and select the RUSD mint. Choose **Fiber channel
   setup**, **Connect JoyID**, **Create device signer** and **Download public enrollment**.
   Send the public enrollment privately to the operator. After [device approval](../../wallet/signer/README.md#enrollment-and-access)
   choose **Register device**. On a lost reply resume with the same device and root.
2. Enter the approved channel amount and choose **Check funds**, then **Request
   proposal**. Compare Pudge, the [full RUSD script](README.md), peer, inputs, return
   lock, outputs, RUSD, CKB reserve and change, your opening fee, total transaction
   fee and LSP fee. Your opening fee is part of the total. Stop on any difference.
3. Approve each opening commitment on its own review. Wait for the verified signed
   local exit. Choose **Sign with JoyID** or **Sign in the same tab**. JoyID signs
   the frozen transaction. **Submit saved funding to Fiber** authorizes broadcast.
   On interruption use **Check status** on this device. Wait for the original funding
   cell, confirmations, peer, signer and fresh protection before expecting `ChannelReady`.
4. Choose **Add cash from channel**. Review the principal, exact routing fee and channel
   debit before confirming. Check the new signed balances, Fiber success and paid mint
   quote. Spendable ecash increases only after the browser saves fresh proofs from the mint.
5. Choose **Cash out to channel**. Check inbound capacity, mint input fee, LSP fee,
   route reserve and maximum ecash debit. Confirm once. A held invoice stays pending.
   Verify the channel credit, paid melt, actual fee and saved change independently.
6. After a lost reply, reopen **Fiber channel setup** or **View Fiber channel** in
   the same browser. Use **Check transfer** for the original operation. Compare
   both sides with the [worked example](verification.md#supervised-pudge-payment-result).
   Exercise deliberate interruptions with the fixtures first. Preserve ambiguous
   reservations and reconcile them before authorizing any new transfer.
7. Arrange [supervised closure and payout checks](../../wallet/signer/README.md#private-channel-recovery)
   before ending coverage. Keep the signer online. Confirm the spend and every required
   net payout on chain, then reconcile any outstanding ecash separately.

## Security limits

| Boundary | What must hold | When to stop |
| --- | --- | --- |
| Login and credentials | The gateway checks one enrolled device, HTTPS origin, tenant, scope, signed deadline and durable cursor. Credentials stay out of URLs. | Renewal and logout do not revoke older tokens. Suspend the device, revoke its epoch and disconnect old streams on suspected exposure. RC2 can leave subscriptions open. The client polls. |
| Signatures and nonces | One writer commits the encrypted signer record, V2 nonce allocation and exact response before release. Use only the original records and matching provider ledger. | A changed request, stale cursor, competing writer or missing state blocks signing. A root alone cannot restore a channel. There is no cross-device recovery. |
| Browser and backup | Device keys stay in the browser. Cashu proofs and prepared outputs use a separate browser snapshot. The [node backup](README.md#backup-and-restore) covers neither browser store. | Origin compromise or data loss can expose or destroy value. Encryption cannot prevent coordinated rollback. Preserve the device and investigate inconsistencies privately. |
| Funding | The signer checks live cells, approved witnesses, dependencies, fees, verified exit and independent protection. Fiber broadcasts once authorized. | A missing reply or spent input alone cannot justify replacement funding. Resolve the original outpoint and any conflicting spend. |
| Invoice and preimage | Require a single part, bound terms, live funding, both protected commitment histories and enough recovery time on every release attempt. | Withhold the preimage on stale evidence. Keep reservations through missing replies. Use the original blinded outputs for recovery. |
| Settlement | The mint is custodial. The LSP can delay service. A receipt, channel close or delivered token alone cannot credit ecash. | Monitor timeouts and on-chain deadlines. The supervised withdrawal covers settled balances without outstanding TLCs. Public unattended recovery remains unverified. |

See the [signer limitations and dependency notes](../../wallet/signer/README.md#dependency-review),
[upstream and Loop boundaries](verification.md#loop-and-rebalancing) and
[private reporting policy](../../SECURITY.md). This review is limited to the evidence above.
No formal third-party audit or mainnet approval is implied.
