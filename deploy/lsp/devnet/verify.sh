#!/usr/bin/env bash
# Opt in with two pinned source trees. No external node URL, wallet or funding input.
set -euo pipefail
umask 077
[[ $# == 2 ]] || { echo "Usage: $0 FIBER_CHECKOUT FIBER_FORGE_CHECKOUT" >&2; exit 1; }
fiber=$(cd "$1" && pwd -P)
DRILL_FORGE=$(cd "$2" && pwd -P)
export DRILL_FORGE
[[ $(git -C "$fiber" rev-parse HEAD) == b6f722f5a5459f56bc253547a713de69e4443b02 ]] ||
  { echo "Use the Fiber 0.11.0-rc2 checkout." >&2; exit 1; }
[[ $(git -C "$DRILL_FORGE" rev-parse HEAD) == 2b05165fe32e5e0d8791419e749e813b8f9ad392 ]] ||
  { echo "Use Fiber Forge revision 2b05165." >&2; exit 1; }
[[ -f "$DRILL_FORGE/dist/ckb.js" ]] || { echo "Build Fiber Forge first." >&2; exit 1; }
(
  cd "$fiber"
  cargo build --locked --quiet -p fiber-lsp-sdk-agent
)
DRILL_AGENT=$(cd "$fiber" && cd "${CARGO_TARGET_DIR:-target}/debug" && pwd -P)/fiber-lsp-sdk-agent
export DRILL_AGENT
cd "$(dirname "$0")/.."
unset COMPOSE_PROFILES COMPOSE_ENV_FILES COMPOSE_PATH_SEPARATOR
export COMPOSE_FILE=compose.yaml:devnet/compose.yaml COMPOSE_DISABLE_ENV_FILE=1 COMPOSE_PROGRESS=quiet
DRILL_DIR=$(mktemp -d /tmp/fibernuts-channel.XXXXXXXX)
export DRILL_DIR GNUPGHOME="$DRILL_DIR/keyring"
name=$(basename "$DRILL_DIR" | tr '[:upper:]' '[:lower:]' | tr -d .)
export DRILL_NETWORK="$name-net"
chain_id=
cleanup() {
  export SIGNER_DIR="$DRILL_DIR" COMPOSE_FILE=compose.yaml:devnet/compose.yaml:compose.public.yaml
  for project in "$name-source" "$name-restore"; do
    docker compose -p "$project" --profile operator down --volumes --rmi local || echo "Check $project" >&2
  done
  if [[ -n ${chain_id:-} ]]; then docker stop "$chain_id" >/dev/null || echo "Check the dev chain" >&2; fi
  docker network rm "$DRILL_NETWORK" >/dev/null || echo "Check $DRILL_NETWORK" >&2
  gpgconf --kill gpg-agent || true
  rm -rf "$DRILL_DIR"
}
for project in "$name-source" "$name-restore"; do
  volumes=$(docker volume ls -q --filter "label=com.docker.compose.project=$project")
  containers=$(docker ps -aq --filter "label=com.docker.compose.project=$project")
  [[ -z $volumes && -z $containers ]] || exit 1
done
docker network create "$DRILL_NETWORK" >/dev/null
trap cleanup EXIT
mkdir -m 700 "$GNUPGHOME"
mkdir -m 755 "$DRILL_DIR/config"
# The same dev chain keeps running while the sole provider writer moves to fresh volumes.
chain_id=$(docker run --rm -d --network "$DRILL_NETWORK" --network-alias chain --user 0 \
  -p 127.0.0.1::8114 -v "$DRILL_FORGE/assets:/assets:ro" --entrypoint bash \
  nervos/ckb:v0.207.0@sha256:f83ee4c4fc61ddb9b069d33da0a3e336b2b2ff2f84ca519c95a1d8ab226acde4 \
  /assets/ckb-entrypoint.sh)
docker port "$chain_id" 8114/tcp > "$DRILL_DIR/chain"
export COMPOSE_PROJECT_NAME="$name-source"
docker compose build --quiet provision
docker compose run --rm -T --no-deps provision --disposable >/dev/null
node devnet/channel.mjs configure
start() { docker compose up -d --wait --wait-timeout 90 lsp-node; }
start
node devnet/channel.mjs open
docker compose down
start
node devnet/channel.mjs check
docker compose down
gpg --batch --quiet --pinentry-mode loopback --passphrase '' --quick-generate-key \
  'Disposable channel verification' default default 1d
fingerprint=$(gpg --with-colons --list-keys | awk -F: '$1=="fpr" && !seen++ {print $10}')
# Exercise the public overlay's offline mounts with disposable markers.
# Neither a public service nor an ingress network is needed in this drill.
export SIGNER_DIR="$DRILL_DIR" COMPOSE_FILE="$COMPOSE_FILE:compose.public.yaml"
offline() { docker compose run --rm --no-deps -T --entrypoint /bin/sh provision -ec "$1"; }
offline '
  for item in accounts/accounts.sqlite history/monitor.sqlite service/token observer/token acceptor/token; do
    echo "$item" > "/hosted/$item"
  done
'
./snapshot.sh save "$DRILL_DIR/state.gpg" "$fingerprint" > "$DRILL_DIR/digest"
export COMPOSE_PROJECT_NAME="$name-restore"
docker compose build --quiet provision
./snapshot.sh restore "$DRILL_DIR/state.gpg" "$(cut -d' ' -f1 "$DRILL_DIR/digest")"
offline '
  for item in accounts/accounts.sqlite history/monitor.sqlite service/token observer/token acceptor/token; do
    test "$(cat "/hosted/$item")" = "$item"
  done
'
export COMPOSE_FILE=compose.yaml:devnet/compose.yaml
start
node devnet/channel.mjs notify
echo "Restored the RC2 tenant, private channel and signing state on a synthetic UDT devnet."
