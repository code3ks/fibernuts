#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

# macOS's system clang has no wasm32 backend.
if [[ $(uname) == Darwin && -z ${CC_wasm32_unknown_unknown:-} ]]; then
  llvm=$(brew --prefix llvm)
  export CC_wasm32_unknown_unknown="$llvm/bin/clang"
  export AR_wasm32_unknown_unknown="$llvm/bin/llvm-ar"
fi
# Panic locations can carry the builder's absolute home and checkout paths even after stripping.
paths=$(node -p 'JSON.stringify([process.env.HOME, process.cwd()].filter(Boolean).map(p => "--remap-path-prefix=" + p + "=/build"))')
cargo --config "target.wasm32-unknown-unknown.rustflags=$paths" build --target wasm32-unknown-unknown --release --locked
cargo run --locked --example browser_bindings
node -e '
  const wasm = require("node:fs").readFileSync("target/browser/fibernuts_signer_bg.wasm");
  if ([process.env.HOME, process.cwd()].some(p => p && p !== "/" && wasm.includes(p))) {
    throw new Error("Local build path in signer artifact");
  }
'
