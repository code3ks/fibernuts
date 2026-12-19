#!/usr/bin/env bash
# Opt-in Pudge testnet drill. Uses only new, disposable identities and no funds.
set -euo pipefail
cd "$(dirname "$0")"
umask 077
for tool in docker bash curl cmp shasum gpg gpgconf; do command -v "$tool" >/dev/null; done
unset COMPOSE_PROFILES COMPOSE_ENV_FILES
export COMPOSE_FILE=compose.yaml COMPOSE_DISABLE_ENV_FILE=1
tmp=$(mktemp -d /tmp/fibernuts-lsp.XXXXXXXX)
export GNUPGHOME="$tmp/keys"
mkdir -m 700 "$GNUPGHOME"
name="lsp-drill-$(basename "$tmp" | tr '[:upper:]' '[:lower:]' | tr -d .)"
export LSP_DOMAIN=localhost LSP_HTTP_BIND=127.0.0.1: LSP_HTTPS_BIND=127.0.0.1:
export COMPOSE_PROGRESS=quiet
export COMPOSE_PROJECT_NAME="$name-source"

cleanup() {
  for project in "$name-source" "$name-restore"; do
    docker compose -p "$project" --profile https --profile drill --profile operator \
      -f compose.yaml -f compose.drill.yaml down --volumes --rmi local || echo "Check $project" >&2
  done
  gpgconf --kill gpg-agent || true
  rm -rf "$tmp"
}
for project in "$name-source" "$name-restore"; do
  existing=$(docker volume ls -q --filter "label=com.docker.compose.project=$project")
  containers=$(docker ps -aq --filter "label=com.docker.compose.project=$project")
  [[ -z "$existing" && -z "$containers" ]] || exit 1
done
trap cleanup EXIT

tenant() {
  docker compose -f compose.yaml -f compose.drill.yaml run --rm --no-deps -T tenant-drill "$1" |
    grep -E '^[a-f0-9]{64}$'
}
start() {
  docker compose --profile https up -d --wait --wait-timeout 120
  local addr
  addr=$(docker compose port edge 443)
  # Compose waits for the process, but Caddy still needs to issue the localhost certificate.
  docker compose exec -T edge sh -ec '
    for i in $(seq 1 30); do
      if test -s /data/caddy/certificates/local/localhost/localhost.crt; then exit 0; fi
      sleep 1
    done
    echo "Timed out waiting for the localhost certificate." >&2
    exit 1
  '
  docker compose cp edge:/data/caddy/pki/authorities/local/root.crt "$tmp/root.crt"
  url="https://localhost:${addr##*:}"
  client=(curl --noproxy '*' --resolve "localhost:${addr##*:}:127.0.0.1"
    --max-time 10 --cacert "$tmp/root.crt" --silent --show-error)
  "${client[@]}" --retry 4 --retry-all-errors --fail "$url/healthz" >/dev/null
  "${client[@]}" --fail "$url/v1/info" > "$tmp/current"
  [[ $("${client[@]}" -o /dev/null -w '%{http_code}' -X POST "$url/rpc") == 404 ]]
}
build() {
  docker compose -f compose.yaml -f compose.drill.yaml build --quiet provision tenant-drill
}
check_identity() {
  cmp -s "$tmp/original" "$tmp/current"
  tenant check > "$tmp/checked"
  cmp -s "$tmp/registered" "$tmp/checked"
}

build
docker compose run --rm --no-deps -T provision --disposable
start
cp "$tmp/current" "$tmp/original"
tenant register > "$tmp/registered"
docker compose --profile https down
start
check_identity
echo "Verified HTTPS, tenant authentication, replay rejection and cold restart."
docker compose --profile https down

gpg --batch --quiet --pinentry-mode loopback --passphrase '' --quick-generate-key \
  'Disposable LSP verification' default default 1d
fingerprint=$(gpg --with-colons --list-keys | awk -F: '$1=="fpr" && !seen++ {print $10}')
./snapshot.sh save "$tmp/state.gpg" "$fingerprint" > "$tmp/digest"
export COMPOSE_PROJECT_NAME="$name-restore"
build
./snapshot.sh restore "$tmp/state.gpg" "$(cut -d' ' -f1 "$tmp/digest")"
start
check_identity
echo "Restored Public T, tenant and invoice identities on fresh volumes. No funding or payments."
