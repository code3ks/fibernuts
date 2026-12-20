# FiberNuts

> An open protocol adapter connecting **Cashu ecash** to **Fiber Network** settlement, with **RUSD**
> as the reference stablecoin asset.

## What it is

FiberNuts is a Cashu-over-Fiber protocol implementation. Its core library is **`cdk-fiber`**, a Rust
crate implementing the [Cashu Development Kit](https://github.com/cashubtc/cdk)'s `MintPayment`
trait against a Fiber node's JSON-RPC API. Drop it in and an **unmodified `cdk-mintd`** becomes a
Fiber-settled Cashu mint. Nothing is forked, patched, or vendored.

Three properties come out of the combination, and none of them hold for either system alone:

- **Private bearer transfers.** Sending a Cashu proof is a message rather than an on-chain
  transaction, so it creates no public transfer graph. Blind signatures prevent the mint from
  directly linking issuance to redemption; timing, amount, network, browser, and policy metadata
  can still be visible.
- **Denominated in a stablecoin.** Fiber channels can be funded with a UDT, so an ecash unit is one
  RUSD **cent** rather than a fraction of a volatile coin.
- **Fiber-backed entry and exit.** Ecash is a custodial claim on the mint; the mint's backing is a
  Fiber channel balance backed by CKB assets. Wallets add cash by paying a Fiber invoice and cash
  out by asking the mint to pay one, subject to mint policy and available route liquidity.

```
wallet ──HTTP──▶ cdk-mintd ──gRPC──▶ fibernuts-processor ──JSON-RPC──▶ fiber node ──▶ CKB
             (stock, unforked)         (wraps cdk-fiber)
```

| component | what it is |
|---|---|
| `mint/cdk-fiber/` | the core protocol adapter: CDK's `MintPayment` over Fiber JSON-RPC |
| `mint/processor/` | `fibernuts-processor`, serving the adapter over CDK's gRPC protocol |
| `wallet/` | a reference wallet for RUSD and optional SUSD ecash, with separate issuers and balances |
| `market/` | the Community Market reference application for attendee and vendor payments |
| `relay/` | capability-scoped delivery for vendor-locked payment requests |
| `faucet/` | a bounded testnet service that pays fixed, browser-locked mint quotes |
| `deploy/` | operator deployment plus reproducible devnet and testnet integration environments |

**Who runs this?** An operator self-hosts the mint (a Fiber node + `fibernuts-processor` + a stock
`cdk-mintd`); users point any Cashu wallet at it and hold bearer ecash. It's federated infrastructure
— one operator, one mint — not a central service. `docs/deployment.md` explains the model and the
custodial trust tradeoff; **`deploy/HOSTING.md` + `deploy/compose.yaml`** stand the whole mint up on a
server with one `docker compose up`.

## Protocol status

The original add-cash and cash-out run used a 3-node Fiber devnet (`nervos/fiber:0.9.0-rc7`) and stock `cdk-mintd 0.17.2`.
The adapter now targets Fiber `v0.11.0-rc2` with stock CDK `v0.18.3` for devnet and testnet.
Separate devnet runs each minted 200 synthetic ecash units and cashed out 100. The ordinary
external invoice left 99 units after fees, and the hosted invoice paid through an LSP left 98.
On Pudge, a browser with a dedicated CCC test account opened a hosted RUSD channel,
added and cashed out ecash and closed cooperatively. See the [wallet walkthrough](deploy/lsp/wallet.md)
and [verification notes](deploy/lsp/verification.md) for recovery checks and remaining limits.

For a hosted RUSD channel, open the [testnet wallet](https://fibernuts.xyz), select RUSD
and choose **Connect wallet**. On first use, your wallet automatically receives a
sign-in request. Approve the message to register this browser. Review your
RUSD amount, CKB reserve and fees before signing a separate funding transaction.
Keep the original browser data and leave 200 CKB available in one plain cell for recovery.
Use **Switch wallet** to change funding accounts. Each address keeps its own channel.
After a reload, open **Fiber channel setup** to choose from your saved accounts.
See the [wallet and signer guide](wallet/signer/README.md) for supported CCC accounts
and [testnet LSP](deploy/lsp/README.md) for capacity limits, [health](https://lsp.fibernuts.xyz/healthz)
and [node identity](https://lsp.fibernuts.xyz/v1/info). SUSD uses a separate mint and external Fiber invoices.

With Node 24, run `node deploy/lsp/verify-public.mjs` to compare the hosted service and
both issuers with the expected public settings. Run `node deploy/lsp/verify-payout.mjs`
to check the [historical Pudge payouts](deploy/lsp/verification.md#check-the-historical-payouts)
against two CKB endpoints. Both checks are read-only and require no wallet.

The mint registers
`PaymentProcessorKey { unit: Custom("rusd"), method: Custom("fiber") }` and advertises NUT-04/NUT-05
for method `fiber`, unit `rusd`.

In the original release-candidate baseline cycle, a wallet minted **$1.00** by paying the mint's
Fiber invoice, sent **$0.30** as a bearer token and received it back, then melted **$0.40** to an
invoice on a node two hops away. Channel balances, read off the nodes:

| | mint's node | payer's node |
|---|---|---|
| start | $0.00 | $1000.00 |
| after minting $1.00 | $1.00 | $999.00 |
| after melting $0.40 | $0.5996 | $999.40 |

The payment routed through a middle node that charged a real 0.1% fee, so the melt quote's dry-run
fee estimate, its reserve, and the change returned to the wallet were all exercised on live
settlement rather than in a mock. `docs/integration-contract.md` §10 walks the arithmetic.

The stable compatibility rerun minted 200 ecash units through stock `cdk-mintd 0.18.3`, then paid
an external 100-unit invoice over Fiber `0.10.1`. The external invoice reached `Paid`, the realized
fee was 1 unit, and the wallet retained 99 units. `docs/compatibility.md` records the exact pins and
scope of that evidence.

Three `#[ignore]`d live tests also passed against the stable devnet and assert the rules a mint
cannot get wrong — including one that forges a **hold invoice**, pays it for real, waits for the
node to park the TLC in `Received`, and proves the backend credits nothing. `make ci` never touches
a node.

Two runbooks reproduce it end to end: **`deploy/devnet.md`** stands up a throwaway 3-node network
with zero external dependencies (the asset is a dev UDT standing in for RUSD), and
**`deploy/testnet.md`** does it on public testnet with the real Stable++ RUSD — honest about the one
hard part, which is acquiring testnet RUSD.

## Try the testnet wallet

Open [FiberNuts](https://fibernuts.xyz) to use the default [RUSD mint](https://mint.fibernuts.xyz)
or select [SUSD on Pudge testnet](#optional-sapa-usd-mint-on-pudge-testnet). Each mint has its own
balance. You can send ecash between wallets using the same mint. The recipient must settle it with
that mint. Add cash and cash out require a Fiber route for the selected asset.

For RUSD without a local node, follow the [hosted channel walkthrough](deploy/lsp/wallet.md).
The provider accepts matching private channels and supplies its side of the CKB reserve.
You supply the RUSD, your CKB reserve, change capacity and fees.

### Using your own Fiber node

The [Community Market](https://market.fibernuts.xyz) uses RUSD and can offer a bounded testnet
claim when its operator-funded payer is available. Use these public settings for the RUSD mint.

```sh
MINT_URL="https://mint.fibernuts.xyz"
MINT_ADDR="/ip4/157.230.15.176/tcp/8228/p2p/QmbsNpwt8zpXoTMFg1xDUq5qpNvcdZQfeykbKMY9nd8e1H"
MINT_PUBKEY="03698c4b37049adb4f28a3eb2aa2a57f0a56cf25959a4d2161df5597f23c7d7d94"
MINT_CKB_ADDRESS="ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqdy3egfd2s8w505cvtld77scx806ljhducha5aaa"
```

`MINT_CKB_ADDRESS` funds the mint operator's side of Fiber channel cells and fees. It is not a
Cashu deposit address: sending CKB or RUSD to it does not issue ecash.

To pay an external invoice directly, fund your node with testnet CKB and on-chain RUSD.
You can use a routed path or open a public RUSD channel into the mint.
The direct mint node auto-accepts RUSD channels of at least 10 RUSD.

```sh
fnn() { fnn-cli -u <your-node-rpc> "$@"; }
RUSD='{"code_hash":"0x1142755a044bf2ee358cba9f2da187ce928c91cd4dc8692ded0337efa677d21a","hash_type":"type","args":"0x878fcc6f1f08d48e87bb1c3b3d5083f23f8a39c5d5c764f253b55b998526439b"}'

fnn peer connect_peer --address "$MINT_ADDR"
fnn channel open_channel --pubkey "$MINT_PUBKEY" --funding-amount 1000000000 --public true --funding-udt-type-script "$RUSD"
fnn channel list_channels        # wait until state is ChannelReady
```

In **Add cash**, enter an amount and pay the external `fibt…` invoice with
`fnn payment send_payment --invoice <fibt…>`. The wallet credits ecash after it saves the
proofs issued by the mint. **Cash out** can pay an invoice from `fnn invoice new_invoice
--currency Fibt --udt-type-script "$RUSD"`. Wallet amounts are in RUSD. The CLI uses
base units (`1.00 RUSD = 100_000_000`).

## Run your own mint

You need a Fiber node, `protoc`, and a Rust toolchain.

```sh
# 1. the payment backend, wrapping your Fiber node
cargo build --release --manifest-path mint/Cargo.toml -p fibernuts-processor
mkdir -p /tmp/fibernuts-processor
FIBERNUTS_FIBER_RPC=http://127.0.0.1:8227 \
FIBERNUTS_MINT_URL=http://127.0.0.1:8085 \
FIBERNUTS_JOURNAL_PATH=/tmp/fibernuts-processor/settlement.sqlite3 \
./mint/target/release/fibernuts-processor

# 2. a stock, unmodified mint
cargo install cdk-mintd --version 0.18.3 --locked
export CDK_MINTD_MNEMONIC="your twelve word mnemonic"
cdk-mintd --work-dir /tmp/fibernuts-mint config init --new-mint \
  --file deploy/mintd.config.toml
cdk-mintd --work-dir /tmp/fibernuts-mint --enable-logging

# 3. the wallet
npm --prefix wallet ci && npm --prefix wallet run dev    # http://127.0.0.1:5174
```

Confirm the mint picked up the backend:

```sh
curl -s localhost:8085/v1/info | jq '.nuts["4"].methods'
# [{"method":"fiber","unit":"rusd","min_amount":1,"max_amount":500000}]
```

The processor is configured by environment — `FIBERNUTS_FIBER_RPC`, `FIBERNUTS_MINT_URL`,
the required persistent `FIBERNUTS_JOURNAL_PATH`, `FIBERNUTS_LISTEN_ADDR` (a bare IP),
`FIBERNUTS_LISTEN_PORT`, `FIBERNUTS_UNIT`, `FIBERNUTS_UNIT_SCALE`,
`FIBERNUTS_NETWORK`, `FIBERNUTS_UDT_CODE_HASH` / `FIBERNUTS_UDT_ARGS` (or `native` for CKB),
`FIBERNUTS_FEE_PERCENT`, `FIBERNUTS_MIN_FEE_RESERVE`, `FIBERNUTS_POLL_SECS`,
`FIBERNUTS_RPC_CONNECT_TIMEOUT_SECS`, `FIBERNUTS_RPC_REQUEST_TIMEOUT_SECS`,
`FIBERNUTS_RECONCILE_MAX_BACKOFF_SECS`, `FIBERNUTS_RECONCILE_CONCURRENCY`,
`FIBERNUTS_PAYMENT_TIMEOUT_SECS`, `FIBERNUTS_INCOMING_WATCH_GRACE_SECS`, and
`FIBERNUTS_JOURNAL_RETENTION_SECS`. Every node call has a deadline. Read-only recovery queries use
bounded jittered backoff and bounded concurrency; a timed-out value-moving call is reconciled by
its durable payment hash and is never blindly repeated. Settlement records are bound to the mint
URL, unit, network, scale, and exact asset; only old terminal records are pruned.

### Optional Sapa USD mint on Pudge testnet

Select **SUSD · Testnet** in the [wallet](https://fibernuts.xyz) to use
[the Sapa USD mint](https://susd.fibernuts.xyz/v1/info). SUSD has no mainnet value. Switching
issuers preserves each balance, request and activity history. It does not convert ecash.

1. Choose **Add cash** and create a Fiber invoice. Use a Pudge SUSD wallet with a route to the
   mint, or copy the invoice into **Test Receive** on the [Sapa USD hub](https://susd.fibernuts.xyz/hub).
   The hub has rate limits. Opening the link sends no invoice or wallet data.
2. After payment, return to the wallet and choose **Check now**. Wait for **Cash added**.
3. To cash out, use a fresh invoice from your receiving SUSD wallet and review the fee reserve.
   For a round trip with test funds, the hub's **Test Send** creates a 1.00 SUSD invoice payable
   to the hub. Start with more than 1.00 SUSD to cover the reserve.

Routing through the hub requires enough liquidity in the payment direction. A direct channel
to FiberNuts is optional. The hosted mint's Fiber address is
`/ip4/157.230.15.176/tcp/8248/p2p/QmVjwdwBZvgUTS9fHiVt3qUR5zAfonmJyMGGLVx669dvVs`.

The [SUSD Compose project](deploy/compose.susd.yaml) runs its own Fiber node, processor, settlement
journal and [stock CDK mint](deploy/mintd.susd.toml). Set `SUSD_PUBLIC_IP` to the node's public IPv4
address and `SUSD_MINT_MNEMONIC_FILE` to a protected file outside the checkout containing a new,
dedicated mint mnemonic. Run this project separately from the RUSD stack. It publishes Fiber P2P
on port 8248 and the Cashu API on host loopback only. It opens no channels and requires manual
acceptance of incoming SUSD channels. Payments need separately provisioned SUSD liquidity.

```sh
docker compose -p fibernuts-susd -f deploy/compose.susd.yaml up -d --build
curl -fsS http://127.0.0.1:8086/v1/info | jq '.nuts["4"].methods, .nuts["5"].methods'
VITE_SUSD_MINT_URL=http://127.0.0.1:8086 npm --prefix wallet run dev
```

Only the wallet at `https://fibernuts.xyz` with the default RUSD issuer enables
`https://susd.fibernuts.xyz` automatically. Other deployments opt in with `VITE_SUSD_MINT_URL`
set to a separate HTTPS or loopback Cashu issuer. An explicit empty value disables the selector.
The SUSD processor requires the exact Pudge xUDT and 1,000,000 base units per ecash unit
(0.01 SUSD). The example mint accepts quotes from 0.01
through 5.00 SUSD. Mint metadata and the wallet's operator declaration cannot prove reserves.

## Money safety

A mint that mishandles an ambiguous payment loses money. Five rules, each a named test:

- **Only `Paid` credits a wallet.** A Fiber invoice in `Received` has a TLC against it that has
  *not* settled. Crediting there mints ecash against money the mint does not hold.
- **A melt that has not settled is `Pending`, never `Failed`.** `Failed` hands the wallet its proofs
  back while the TLC may still settle — the same money, spent twice.
- **A payment the node never saw is `Unknown`, never `Failed`.**
- **A retried melt never dispatches a second TLC.** Fiber refuses to re-send a payment hash whose
  session is not `Failed`, so the backend reports the existing session instead.
- **A melt invoice must encode the configured network and exact settlement asset.** A wrong-network,
  native-CKB, malformed, or different-UDT invoice is rejected before the route probe and before any
  wallet proofs can be reserved.

Rounding follows the same principle: funds **received** round down, amounts **charged** round up.
If a melt remains pending after the request ends, the durable payment hash is reconciled after
restart. Terminal success or failure is reported once with the original quote ID; successful
accounting uses the original principal plus Fiber's authoritative actual fee.

If the invoice was paid but the custom Fiber status response omits change, the wallet uses
NUT-09 to recover signatures for the original NUT-08 outputs. It keeps the reservation until
the change fits the quoted fees. Checking again never submits another payment.

For **Add cash**, the mint creates standard Fiber invoices. Omitting both `payment_preimage` and
`payment_hash` makes the node generate a preimage and auto-settle. For a private **Cash out to
channel**, the browser supplies only a hash. It releases the preimage for that hold invoice
after checking channel protection and the remaining recovery time.

## What this cost to get right

Both cdk and the Fiber node ship comments that contradict their code. `docs/integration-contract.md`
records what they actually do, with citations. The four that would have silently broken a mint:

- **The gRPC bridge drops `method`.** `cdk-payment-processor` has no proto field for it and
  reconstructs it as `""` — under a comment reading `// Will be set from variant`, which never
  happens. A backend that validates `method == "fiber"` rejects every request the mint ever makes.
- **Fiber silently clamps your fee ceiling.** `max_fee_amount` is reduced to
  `min(yours, amount × 0.5%)`. Any reserve above 0.5% is quietly cut, and the payment then fails to
  route for a fee the mint already quoted and collected. `cdk-fiber` raises `max_fee_rate` to match.
- **CDK 0.18 configuration is database-backed.** `--config` is rejected at startup. Initialize a
  new mint with `config init --new-mint`, or import an existing mint with
  `config init --existing-mint`; using the wrong mode is an identity/accounting error.
- **Plaintext gRPC is now explicit.** `[grpc_processor].address` is a bare host, and either
  `tls_dir` or `allow_insecure = true` is required. FiberNuts permits plaintext only when mintd
  and the processor share the same loopback namespace.

Two more worth knowing: Fiber exposes the preimage learned from a successful payment, so
`cdk-fiber` returns it as `payment_proof` only for a paid melt and redacts it from debug output;
and `send_payment` with `dry_run: true` returns a genuinely routed fee without dispatching a TLC,
which is exactly what a melt quote needs.

## Development

Install the [build prerequisites and dependencies](deploy/lsp/verification.md#reproduce-the-checks)
before running the full suite.

```sh
make setup       # rustfmt + clippy, checks for protoc
make test
make evidence-ci # validate deterministic coverage and public-output redaction evidence
make signer-ci   # build and test the private browser signer with a local provider
make ci          # evidence + fmt-check + lint + test + build (what CI runs)
```

`cdk-fiber` reaches the node only through an injectable `FiberRpc` trait, so the whole
`MintPayment` implementation is tested against a mock, and `make ci` never touches a node. An
opt-in suite (`--ignored`) runs the same invariants against a real devnet; `deploy/devnet.md` has
the command. The machine-readable evidence index is
[`docs/evidence/settlement-reliability.json`](docs/evidence/settlement-reliability.json); its live
scenarios remain excluded from ordinary CI. cdk is pinned to `=0.18.3`: its `MintPayment` trait
changes shape across minor versions.

The Fiber wire types are hand-rolled rather than taken from the published `fiber-json-types`, which
pulls the broad `ckb-*` type tree into a small payment adapter. The subset is checked directly
against the exact pinned Fiber source and covered by encoding tests.

## Protocol references

- [`docs/spec.md`](docs/spec.md) defines the money flows, units, and protocol boundary.
- [`docs/integration-contract.md`](docs/integration-contract.md) records the load-bearing CDK and
  Fiber behavior verified by the current adapter.
- [`docs/compatibility.md`](docs/compatibility.md) separates historical live evidence, the stable
  direct-settlement pins, and the hosted-LSP and browser-wallet targets.
- [`docs/failure-model.md`](docs/failure-model.md) defines authoritative state, recovery rules, and
  the settlement, signer, browser-key, and refund threat model.
- [`docs/mainnet-validation.md`](docs/mainnet-validation.md) records the mainnet RUSD identity and
  the no-go-by-default validation gate.

## Roadmap

- Fold `deploy/devnet.md` into a single `make demo` target.
- Upstream `cdk-fiber` to `cashubtc/cdk` alongside `cdk-cln` and `cdk-lnd`.
- Multi-unit mints: one processor per unit today.

## License

MIT.
