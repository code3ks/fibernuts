#!/usr/bin/env bash
# Opt-in browser test against an isolated, unfunded Pudge node.
set -euo pipefail
cd "$(dirname "$0")"
umask 077
unset COMPOSE_FILE COMPOSE_PROFILES COMPOSE_ENV_FILES
export COMPOSE_DISABLE_ENV_FILE=1
work=$(mktemp -d /tmp/fibernuts-signer.XXXXXXXX)
export COMPOSE_PROJECT_NAME="signer-$(basename "$work" | tr '[:upper:]' '[:lower:]' | tr -d .)"
export COMPOSE_PROGRESS=quiet
existing=$(docker volume ls -q --filter "label=com.docker.compose.project=$COMPOSE_PROJECT_NAME")
[[ -z "$existing" ]] || exit 1
cleanup() {
  docker compose --profile drill --profile operator -f compose.yaml -f compose.drill.yaml down --volumes --rmi local || echo "Check $COMPOSE_PROJECT_NAME" >&2
  rmdir "$work"
}
trap cleanup EXIT
docker compose -f compose.yaml -f compose.drill.yaml build --quiet provision tenant-drill
docker compose -f compose.yaml run --rm --no-deps -T provision --disposable
docker compose -f compose.yaml up -d --wait --wait-timeout 120 lsp-node status
node_id=$(docker compose -f compose.yaml exec -T lsp-node cat /state/identity)
[[ "$node_id" =~ ^0[23][0-9a-f]{64}$ ]]
(
  cd ../../wallet
  FIBERNUTS_DRILL_NODE="$node_id" ./node_modules/.bin/playwright test --config signer/playwright.config.ts \
    --grep "private tenant lifecycle|a lost registration reply"
)
docker compose -f compose.yaml exec -T lsp-node fnn-cli --auth-token-file /probe/token --color never -o json info |
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    const node = JSON.parse(readFileSync(0, "utf8"));
    if (node.channel_count !== "0x0" || node.pending_channel_count !== "0x0") process.exit(1);
    console.log("Browser drill completed on " + node.version + ". No channels or payments.");
  '
