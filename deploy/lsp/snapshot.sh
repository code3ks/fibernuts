#!/usr/bin/env bash
# Run from the deployment directory with the same Compose project as the node.
set -euo pipefail
umask 077

fail() { echo "$*" >&2; exit 1; }
[[ $# == 3 ]] || fail "Use save FILE GPG_RECIPIENT_FINGERPRINT or restore FILE EXPECTED_SHA256"
mode=$1
file=$2
key=$3
[[ "$file" == /* && "$file" == *.gpg ]] || fail "Use an absolute .gpg path outside the checkout."
parent=$(cd "$(dirname "$file")" && pwd -P)
checkout=$(git rev-parse --show-toplevel 2>/dev/null || pwd -P)
[[ "$parent/" != "$checkout/"* ]] || fail "Store backups outside the checkout."
containers=$(docker compose --profile https ps --all --quiet)
[[ -z "$containers" ]] || fail "Run docker compose --profile https down without -v first."

# The offline helper has no network. Use the same mounts and ownership as provisioning.
offline() {
  docker compose run --rm --no-deps -T --entrypoint /bin/sh provision -ec "$1"
}

verify_state='
  for item in /state/fiber/store/CURRENT /state/fiber/sk /state/ckb/key /state/identity /issuer/password /issuer/private /issuer/public /probe/token; do
    test -s "$item" || { echo "Missing state or credentials." >&2; exit 1; }
  done
  test ! -e /state/first-start
  for dir in /tenants /issuer /probe; do cmp /state/identity "$dir/identity" >/dev/null; done
  if test -d /hosted; then
    for item in accounts/accounts.sqlite history/monitor.sqlite service/token observer/token acceptor/token; do
      test -s "/hosted/$item" || { echo "Incomplete hosted service state." >&2; exit 1; }
    done
  fi
'

case "$mode" in
  save)
    [[ "$key" =~ ^[a-fA-F0-9]{40}$|^[a-fA-F0-9]{64}$ ]] || fail "Use the full recipient fingerprint."
    [[ ! -e "$file" && ! -L "$file" ]] || fail "Destination already exists."
    tmp=$(mktemp -d "$(dirname "$file")/.snapshot.XXXXXXXX")
    trap 'rm -f "$tmp/data.gpg"; rmdir "$tmp"' EXIT
    offline "$verify_state"'
      test ! -e /state/restore-pending
      set -- state tenants issuer probe
      if test -d /hosted; then set -- "$@" hosted/accounts hosted/history hosted/service hosted/observer hosted/acceptor; fi
      tar -C / --exclude=state/fiber/backups --exclude=state/lsp -cf - "$@"
    ' | gpg --batch --encrypt --recipient "$key" --output "$tmp/data.gpg"
    ln "$tmp/data.gpg" "$file"
    shasum -a 256 "$file"
    ;;
  restore)
    [[ "$key" =~ ^[a-f0-9]{64}$ ]] || fail "Use a trusted SHA-256 from the backup inventory."
    digest=$(shasum -a 256 "$file")
    [[ "${digest%% *}" == "$key" ]] || fail "Backup checksum mismatch."
    offline '
      set -- /state /tenants /issuer /probe /backups
      if test -d /hosted; then set -- "$@" /hosted/*; fi
      for dir in "$@"; do
        [ -z "$(ls -A "$dir")" ] || { echo "Restore requires empty volumes." >&2; exit 1; }
      done
      touch /state/restore-pending
    '
    gpg --batch --decrypt "$file" | offline '
      tar -C / --numeric-owner -xpf -
      chown 10001:10001 /backups
      chmod 700 /backups
    '
    # Only mark the restore usable after both tar and GPG finish successfully.
    offline "$verify_state"'rm /state/restore-pending'
    ;;
  *) fail "Expected save or restore." ;;
esac
