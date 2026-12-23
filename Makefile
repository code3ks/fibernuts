CARGO      = cd mint && cargo
WALLET_NPM = npm --prefix wallet
MARKET_NPM = npm --prefix market
RELAY_NPM  = npm --prefix relay

.PHONY: setup build test lint fmt fmt-check evidence-ci lsp-ci mint-ci wallet wallet-build wallet-ci signer-ci relay-ci market-ci ci clean

setup:
	rustup component add rustfmt clippy
	@command -v protoc >/dev/null || (echo "protoc is required (brew install protobuf)" && exit 1)

build:
	$(CARGO) build --all-targets

test:
	$(CARGO) test

lint:
	$(CARGO) clippy --all-targets -- -D warnings

fmt:
	$(CARGO) fmt --all

fmt-check:
	$(CARGO) fmt --all -- --check

wallet:
	$(WALLET_NPM) run dev

wallet-build:
	$(WALLET_NPM) ci && $(WALLET_NPM) run build

mint-ci: fmt-check lint test build

evidence-ci:
	node --test scripts/settlement-evidence.test.mjs
	node scripts/verify-settlement-evidence.mjs

lsp-ci:
	bash -n deploy/lsp/verify.sh
	bash -n deploy/lsp/devnet/verify.sh
	node --check deploy/lsp/devnet/channel.mjs
	node --check deploy/lsp/devnet/refunds.mjs
	npm --prefix deploy/lsp test

signer-ci:
	cd wallet/signer && cargo fmt --all -- --check && cargo clippy --locked --all-targets -- -D warnings && cargo test --locked
	wallet/signer/build.sh
	$(WALLET_NPM) run build:hosted
	cd wallet && env -u FIBERNUTS_DRILL_NODE ./node_modules/.bin/playwright test --config signer/playwright.config.ts

wallet-ci:
	$(WALLET_NPM) test -- --run
	$(WALLET_NPM) run typecheck
	$(WALLET_NPM) run build
	$(WALLET_NPM) run test:e2e

relay-ci:
	$(RELAY_NPM) test
	$(RELAY_NPM) run typecheck

market-ci:
	$(MARKET_NPM) test -- --run
	$(MARKET_NPM) run typecheck
	$(MARKET_NPM) run build
	$(MARKET_NPM) run test:e2e

ci: evidence-ci lsp-ci mint-ci wallet-ci signer-ci relay-ci market-ci

clean:
	$(CARGO) clean
	cd wallet/signer && cargo clean
	rm -rf wallet/dist wallet/node_modules
