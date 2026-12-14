#!/bin/sh
set -eu
umask 077

test ! -e /state/restore-pending || { echo "Incomplete LSP restore." >&2; exit 1; }

for file in /state/identity /state/fiber/sk /state/ckb/key /issuer/password /issuer/private /issuer/public /probe/token; do
  test -s "$file" || { echo "Missing LSP state or credential. Restore the installation." >&2; exit 1; }
done
for dir in /issuer /probe /state/lsp; do
  cmp -s /state/identity "$dir/identity" || { echo "Mismatched LSP volumes." >&2; exit 1; }
done
if [ ! -f /state/first-start ] && [ ! -s /state/fiber/store/CURRENT ]; then
  echo "Missing existing Fiber database. Restore the installation." >&2
  exit 1
fi

# Use the release's contract deployments, CKB endpoint and RUSD whitelist.
template=/usr/local/share/fiber/config/testnet/config.yml
echo "900c814da59fd7b8a8966453297ef9f33cc4f75dc8b3ff56065b5a59a9a27cdc  $template" | sha256sum -c - >/dev/null
sed -e 's/^  # - lsp$/  - lsp/' \
    -e 's/^  announce_listening_addr: true$/  announce_listening_addr: false/' \
    -e '/^      auto_accept_amount:/d' "$template" > /tmp/config.yml

FIBER_SECRET_KEY_PASSWORD="$(cat /issuer/password)"
RPC_BISCUIT_PUBLIC_KEY="$(cat /issuer/public)"
export FIBER_SECRET_KEY_PASSWORD RPC_BISCUIT_PUBLIC_KEY
exec fnn --dir /state --config /tmp/config.yml
