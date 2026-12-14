# Compatibility targets

This document separates historical live evidence from the versions supported by the current
implementation. Exact versions, commits, and release-image digests are used because the CDK payment
trait, Fiber wire behavior, and hosted-LSP interfaces can change independently.

Last reviewed: 2026-12-10.

## Status vocabulary

- **Deterministic-tested:** exercised by the current repository suite without a live node.
- **Live-tested:** exercised by a named environment with recorded versions and economic effects.
- **Pinned:** selected for implementation and review, but not yet a supported FiberNuts release.
- **External:** owned upstream and not controlled by FiberNuts.
- **Blocked:** must not be presented as working until the stated gate passes.
- **Unsupported:** outside the current protocol boundary.

## Version matrix

| Surface | Exact target | Status | FiberNuts use |
|---|---|---|---|
| Historical Fiber baseline | `nervos/fiber:0.9.0-rc7` | Live-tested | Original devnet and public-testnet evidence only; not accepted with the current CDK processor |
| Previous stable Fiber | `v0.10.1`, commit `d9b6bbd74faf5b168244e3ddea5b6762a04e0a71`, image digest `sha256:a808a66e9b3d0f8b31fc848e6a96b7e225add71213b266f01e1a5780abdfbbab` | Live-tested | November 22 direct-settlement baseline |
| Fiber release candidate | `v0.11.0-rc2`, commit `b6f722f5a5459f56bc253547a713de69e4443b02`, image digest `sha256:825825143a5a36e4fc745ba3f52613e3ca32e44114f8aa175a3f6d20e5db25ec` | Live-tested on local devnet | Current direct-node and faucet image for devnet and testnet only |
| Historical CDK baseline | `cdk-common =0.17.2`, `cdk-payment-processor =0.17.2`, `cashubtc/mintd:0.17.2` | Live-tested | Original stock-mint evidence only; not accepted with the current processor |
| Stable CDK | `v0.18.3`, commit `b2035a3525c98b22226926bdc20fa128a1351ae5`, image digest `sha256:83b80f8f57f2e9bdac57f50e21bbc7faed5c1f5aa4b09ae116d3cf9ce152884b` | Live-tested | Current adapter, processor, stock `cdk-mintd`, and canonical database-backed configuration; validated in the cycle below |
| Browser Fiber client | `@nervosnetwork/fiber-js@0.11.0-rc2` | External | Browser API evaluation target. The reference wallet does not depend on it. |
| Hosted LSP | `fiber-lsp-sdk` and FNN at the Fiber release-candidate commit above | Hosted cash-out live-tested on devnet | The upstream SDK signer received a FiberNuts payment. Browser signing, restart recovery, and public-testnet onboarding remain open. |
| Hosted-LSP design | Fiber issue [#1625](https://github.com/nervosnetwork/fiber/issues/1625) | External | Security and lifecycle requirements; the issue describes a prototype, not production readiness |
| CKB browser connector | `@ckb-ccc/ccc@1.3.6`, `@ckb-ccc/connector-react@2.2.2`, release commit `9ffef01a181751dacf1edde83ed43fcfb4646ded` | Pinned | First supported provider path is JoyID through CCC on public testnet |
| External funding example | `joii2020/fiber-wallet` commit `77decbbe17ef39f1e443015bae41e74e6dd3960d` | External reference | Transaction conversion, JoyID redirect signing, and witness-only merge behavior |
| Fiber Loop | Fiber PR [#1643](https://github.com/nervosnetwork/fiber/pull/1643), commit `14d6f8c8384b6a2fcfd04e88ded155755d064f17` | External, optional | Compatibility observation only; not an onboarding or settlement dependency |

Fiber RC2 requires V2 peers and channels. Use the migration procedure below for existing testnet nodes.

## Direct settlement support

The devnet and testnet direct-settlement targets are:

1. `cdk-common`, `cdk-payment-processor`, and stock `cdk-mintd` are exactly `0.18.3`.
2. The direct-node RPC contract and both Fiber deployment images target `v0.11.0-rc2`.
3. The deterministic suite covers mint quote creation, paid-only credit, dry-run fee pricing,
   cash-out, pending/unknown outcomes, duplicate-dispatch prevention, network and asset rejection,
   stable-response compatibility, and preimage redaction.
4. The stock mint configuration is validated with `cdk-mintd 0.18.3`; the Compose model is parsed
   before release.

### Release-candidate devnet evidence

On 2026-12-10, a disposable Fiber Forge devnet (Forge revision `2b05165`) ran three nodes
reporting `0.11.0-rc2` (`b6f722f-dirty` from the published image). With two public
`simple_udt` channels, all three opt-in adapter tests
passed after the directional route updates propagated. Against stock `cdk-mintd 0.18.3`, the
reference wallet minted 200 ecash units and cashed out 100. The external invoice reached `Paid`.
Fiber charged 100,000 base units, rounded to 1 ecash unit against a reserve of 2, leaving 99.
This run used fresh stores and a local 8-decimal test asset.

A separate disposable devnet used the RC2 release binaries, its upstream SDK reference signer,
and the [hosted multi-asset fixture](https://github.com/nervosnetwork/fiber/tree/b6f722f5a5459f56bc253547a713de69e4443b02/tests/bruno/e2e/lsp-multi-asset).
The fixture funded private tenant and payer channels with enough synthetic `simple_udt` for
1,000,000 base units per ecash unit. The stock 0.18.3 mint and FiberNuts wallet adapter issued
200 units after a direct incoming payment. The wallet then melted 100 units against a fresh
hosted invoice that advertised the LSP's trampoline route hint. The tenant saw `Received`,
its signer authorized preimage release, and the invoice reached `Paid`. The mint's Fiber node
reported `Success` and a fee of 2,000,000 base units. The CDK quote reached `PAID`, consumed
the two-unit fee reserve, and left 98 spendable units. Public-testnet RUSD settlement on RC2
still requires a run against the upgraded deployment.

On a separate two-node devnet, both `v0.10.1` nodes were stopped after a successful UDT payment.
RC2 migrated both stores and preserved the node identities, channel IDs, local and remote balances,
and the payment and invoice results. After reconnecting the peers, a 50,000,000-base-unit payment
settled in the reverse direction on the existing UDT channel.

### Previous stable devnet evidence

On 2026-11-22, a disposable three-node Fiber Forge devnet ran the previous stable image, with all
nodes reporting `0.10.1` and commit `d9b6bbd`. The exact stock `cdk-mintd 0.18.3` binary used the
repository processor and a fresh database initialized from the shipped canonical configuration.

- All three opt-in live adapter tests passed: settled-invoice credit, held-TLC non-credit, and
  unknown outgoing-payment recovery.
- A wallet paid a Fiber invoice and received exactly 200 `rusd` ecash units from the stock mint.
- The same wallet cashed out 100 units to an external Fiber invoice. CDK reserved 2 units, Fiber
  spent a 1-unit fee, the external invoice reached `Paid`, and 99 spendable units remained.
- The cycle used the devnet `simple_udt` asset with 8 decimals. It is protocol compatibility
  evidence, not public-testnet RUSD, operator solvency, or production-availability evidence.

Every public deployment migration must record its own versions and results. Historical `0.17.2`
plus `0.9.0-rc7` evidence is not evidence for the stable pair. Mixing one upgraded side with one
historical side is unsupported.

## Migration requirements

### CDK 0.17 to 0.18

- Stop the mint and back up the complete mint database and mnemonic before running 0.18.
- Keep the original mnemonic and database. Never initialize an existing liability set with
  `--new-mint`.
- CDK 0.18 rejects `--config` as a startup input. Configuration is imported once into the mint
  database and later managed with `config apply` / `config rollback`.
- FiberNuts ships the canonical `[payment_backend]` form. For an existing mint, run
  `config init --existing-mint --file deploy/mintd.host.toml`; Compose does this when
  `MINT_CONFIG_INIT_MODE=existing-mint` is set for the first 0.18 start.
- `[grpc_processor].address` is a bare host in 0.18. Configure mTLS for separate hosts, or set
  `allow_insecure = true` only for the shared loopback namespace used by the reference Compose
  deployment.

### Fiber 0.10.1 to 0.11.0-rc2 on testnet

- Inventory the mint and faucet nodes separately. RC2 removes V1. Resolve unfinished V1 channels
  on the old binary before migrating. An active V2 nonce-counter mismatch also blocks migration.
  Keep the original node available to resolve the channel if preflight refuses it.
- Verify that intended peers support V2 and that the deployed commitment-lock contract accepts the
  58-byte V2 arguments and full 32-byte payment hash before opening public channels.
- Stop the stack and back up both complete Fiber data directories. RC2 applies the V2 migration
  (`20261113000001`) and the payment-hash index migration (`20261121000001`). Start each
  existing store interactively so the operator can inspect and confirm the migration.
- After restart, verify peer connectivity, channel IDs, balances, and prior payment results
  before resuming quotes. A channel can report `ChannelReady` while its peer is disconnected.
- Never run an older binary against a migrated database. After the node signs new commitments,
  restoring a pre-upgrade backup as a live channel can replay obsolete signing state.

### Historical migration from Fiber 0.9 release candidates to 0.10.1

- Stop the node, record channels and peers, and back up the complete Fiber data directory before
  starting the 0.10.1 image.
- Upgrade intended channel peers before opening new channels. Existing V1 channels continue to
  operate, but 0.10.1 cannot open a new channel with an older peer.
- Let 0.10.1 run its store migration once. Never point an older binary at the migrated store or
  resume signing from a backup that predates subsequent commitments.
- The 0.10.1 payment RPC adds `payment_preimage` on successful payments. Older stored responses
  without it remain accepted, but only a `Success` response may produce CDK `payment_proof`.

### First journal-backed processor start

- The processor journal is not reconstructed from the CDK mint database or Fiber store. Before the
  first journal-backed start, stop creating quotes and wait for every existing add-cash and cash-out
  quote to become terminal.
- Back up the mint database, Fiber store, and processor data together. Resume with a persistent
  journal path only after the pre-journal queue is empty.
- A terminal Fiber result without its durable quote, principal, and hash binding fails closed. Do
  not bypass that check to migrate an unresolved legacy quote; keep the previous deployment
  available until the quote resolves or perform an explicit operator reconciliation.

## Hosted-LSP target

The [hosted adapter contract v1](hosted-lsp-contract.md) specifies tenant authorization, wallet
funding, client signing and the recovery evidence required at each channel transition.

The release candidate includes the merged hosted-LSP runtime and SDK. It supplies tenant
registration, tenant-scoped Biscuit authorization, hosted channel state, remote signing requests,
and restart-aware delivery. The reference Compose stack runs standalone nodes. Enabling hosted
onboarding requires a separate tenant adapter, durable client signing state, recovery tests, and
end-to-end payment of invoices carrying a trampoline route hint.

The project-operated public-testnet deployment is the acceptance environment. A Fiber-team public
LSP, if available, is an interoperability target rather than a release dependency.

Required adapter boundaries:

- tenant registration and credential storage;
- signer readiness and typed signing-request polling;
- private-channel open, funding, ready, closing, and recovery states;
- invoice, payment, and preimage authorization scoped to one tenant;
- timeouts that remain recoverable rather than being converted to terminal failure;
- tenant-isolated diagnostics that do not expose another tenant's state.

No hosted-LSP code is used on mainnet under this compatibility target.

## Browser funding target

JoyID through CCC is the first reviewed browser-provider path. The browser obtains a CCC signer,
selects cells for the exact RUSD type script and required CKB capacity, and asks Fiber to construct
the channel transaction with `open_channel_with_external_funding`.

Once Fiber returns `unsigned_funding_tx`, the transaction structure is frozen. The client may fill
only the witnesses for wallet-controlled inputs. It must not rebuild or change inputs, outputs,
output data, cell dependencies, or the channel identifier. The signed transaction is returned with
`submit_signed_funding_tx`. The wallet signs only. Fiber handles broadcast.

The integration uses these reviewed APIs and behaviors:

- CCC signer connection and exact network/address inspection;
- `signOnlyTransaction` or the provider-specific JoyID redirect flow;
- Fiber `open_channel_with_external_funding`;
- Fiber `submit_signed_funding_tx`.

Only a node operator can use `abandon_channel` before signed submission. Tenant credentials
cannot call it. After possible submission, reconcile the original inputs and funding outpoint.
A deliberate conflicting spend before broadcast or a force close after confirmation requires
a separate review under the [hosted recovery rules](hosted-lsp-contract.md#funding-and-close-recovery).

Funding review must show the network, funding lock, RUSD type script, RUSD amount, CKB capacity,
known fees, LSP identity, and recovery consequence before requesting a signature. Root wallet keys
and hosted-channel signing secrets stay outside the LSP process.

## Fallback and change rules

- If a stable Fiber or CDK migration breaks a money-safety invariant, keep the tested baseline and
  publish the blocker. Do not deploy a partial upgrade.
- Evaluate a newer LSP runtime and its matching SDK as a separate target before changing this pin.
- If the pinned hosted revision cannot pass the signer and restart gates, hosted onboarding remains
  unavailable; a direct-node flow is not described as equivalent onboarding.
- If JoyID or CCC cannot produce witness-only signatures for the frozen funding transaction, stop
  before submission. Adding another provider requires its own compatibility and interruption tests.
- Fiber Loop remains optional. Loop delays or UDT limitations do not relax direct-channel
  acceptance criteria.
- A version, API, security-boundary, or mainnet-exposure change requires a recorded review before
  implementation.

## Unsupported combinations

- arbitrary unpinned Fiber, CDK, `cdk-mintd`, hosted-LSP, or CCC versions;
- using the Fiber release candidate on mainnet;
- public mainnet hosted-LSP onboarding;
- automatic migration of V1 channels to V2;
- a wallet that rebuilds Fiber's unsigned funding transaction;
- LSP custody of root wallet keys or client signing secrets;
- Loop as a required source of onboarding liquidity;
- silently accepting a different network, unit, mint, or UDT type script.

## Primary sources

- [Fiber `v0.10.1`](https://github.com/nervosnetwork/fiber/releases/tag/v0.10.1)
- [Fiber RC2 release and migration notes](https://github.com/nervosnetwork/fiber/releases/tag/v0.11.0-rc2)
- [Fiber external-funding contract](https://github.com/nervosnetwork/fiber/blob/b6f722f5a5459f56bc253547a713de69e4443b02/docs/external-funding.md)
- [Hosted-LSP implementation PR](https://github.com/nervosnetwork/fiber/pull/1623)
- [Hosted-LSP design and open limitations](https://github.com/nervosnetwork/fiber/issues/1625)
- [CDK `v0.18.3`](https://github.com/cashubtc/cdk/releases/tag/v0.18.3)
- [CCC release commit](https://github.com/ckb-devrel/ccc/commit/9ffef01a181751dacf1edde83ed43fcfb4646ded)
- [Fiber wallet external-funding example](https://github.com/joii2020/fiber-wallet/tree/77decbbe17ef39f1e443015bae41e74e6dd3960d)
- [Fiber Loop PR](https://github.com/nervosnetwork/fiber/pull/1643)
