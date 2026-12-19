# Hosted Fiber on Pudge testnet

This standalone Compose project runs a public trampoline node (Public T) with Fiber's hosted
tenant service. The public interface is read-only. The operator RPC stays on loopback. Public
tenant registration, wallet funding and hosted payments are disabled. Keep this installation
unfunded. Existing mint, faucet, relay and SUSD services run independently.

The reference host serves [health](https://lsp.fibernuts.xyz/healthz) and
[identity](https://lsp.fibernuts.xyz/v1/info) over HTTPS. Compare a deployment with its **own**
recorded public key. A fresh installation must have a different key.

| Property | Reference deployment |
| --- | --- |
| Fiber | `v0.11.0-rc2`, reported build `b6f722f-dirty 2026-12-02` |
| FNN image digest | `sha256:825825143a5a36e4fc745ba3f52613e3ca32e44114f8aa175a3f6d20e5db25ec` |
| Public T | `024e61c5fa3b83c32b4bc3ccf4ac8dde418e2685d56a2faa4933741c287a73b165` |
| CKB testnet genesis | `0x10639e0895502b5688a6be8cf69460d76541bfa4821629d86d62ba0aae3f9606` |
| RUSD code hash | `0x1142755a044bf2ee358cba9f2da187ce928c91cd4dc8692ded0337efa677d21a` |
| Hash type | `type` |
| RUSD arguments | `0x878fcc6f1f08d48e87bb1c3b3d5083f23f8a39c5d5c764f253b55b998526439b` |

## Verify before publishing

Use a clean Linux Docker environment with Compose v2.24 or newer, Bash, curl, GnuPG with
`gpgconf` and `shasum`. The images support amd64 and arm64. From the repository root run
`make lsp-ci` with Node 24 for offline checks. The following opt-in drill needs outbound access
to Docker Hub, npm, CKB testnet RPC and Fiber peers.

```sh
cd deploy/lsp
./verify.sh
```

The drill creates disposable Compose projects and a temporary encryption key. It checks TLS
against a local CA, registers a generated tenant, rejects a replay and operator access by that
tenant, restarts the node, then restores an encrypted snapshot to fresh volumes. It compares
the public, tenant and invoice identities across each restart. Only the disposable projects
are removed on exit. No mint, funded wallet, channel or invoice payment is involved.

See the [review guide](review.md) for the private wallet procedure, funding requirements
and security limits. [Verification results](verification.md) separate the funded devnet
drill, browser checks and supervised Pudge payments.

## Start a new installation

Use a dedicated host with public DNS and ports 80 and 443 available. Work in `deploy/lsp`
for all commands. Choose a unique Compose project name and reuse it for every operation.
Keep the domain and project name in operator configuration outside the checkout.

```sh
export COMPOSE_PROJECT_NAME=fibernuts-lsp
export LSP_DOMAIN=lsp.example.org
docker compose --profile https config -q
docker compose build provision
docker compose run --rm --no-deps -T provision
docker compose up -d --wait --wait-timeout 120
docker compose ps
docker compose exec -T lsp-node cat /state/identity
```

Provisioning runs offline and refuses nonempty volumes. It creates separate Fiber and CKB
keys, an encryption password, a Biscuit issuer and a read-only credential. First start
encrypts the CKB key. Record the public identity, take a cold backup and verify it before
exposing the host. Do not initialize replacement keys to fix a failed startup.

```sh
docker compose --profile https up -d --wait --wait-timeout 120
curl --fail --silent --show-error "https://$LSP_DOMAIN/healthz"
curl --fail --silent --show-error "https://$LSP_DOMAIN/v1/info"
```

### Existing TLS proxy

For a host already running Caddy, create a dedicated internal bridge and use the following
Compose files **before** starting the installation. Leave the `https` profile off.

```sh
docker network create --internal fibernuts_lsp_ingress
export COMPOSE_FILE=compose.yaml:compose.proxy.yaml
```

Join only the existing proxy to that external network in its Compose configuration. Connect
the running proxy to the bridge with `docker network connect fibernuts_lsp_ingress CONTAINER`
if it is already serving traffic. Use the [site block](Caddyfile) with the actual hostname
in place of `{$LSP_DOMAIN}`, validate the complete Caddy configuration and reload it.
Keep the exact method and path allowlist. Never proxy FNN, its WebSocket listener or an
operator credential to the public network.

## Health and isolation

- `/healthz` requires working authenticated `node_info` and `lsp_get_status`, rejection of
  anonymous calls, the expected public key, V2 and trampoline support, the pinned build,
  network, RUSD script and dependencies, and disabled automatic channel acceptance.
  `/v1/info` returns an explicit subset. A failed check returns 503 without RPC details.
  A successful check establishes service identity and availability only. Inspect peers,
  signer freshness, channel readiness, liquidity and mint accounting separately.
- The status process shares the node's network namespace. Its only credential grants
  `read("node")` and `read("lsp")`. HTTP clients cannot supply RPC arguments or methods.
  Checks coalesce for two seconds. The proxy replaces the client IP header. The service
  allows 60 requests per address and 600 total per minute. It returns 429 on excess requests.
- The node and status containers have separate CPU, memory, process and log limits. Inspect
  `docker compose ps`, `docker stats --no-stream` and free disk space. Check health after
  upgrading or restarting both services. Keep access logs and RPC tracing off. Never paste
  credentials, tenant records, invoices or full diagnostic output into public reports.

| Volume | Contents |
| --- | --- |
| `node` | Network key, encrypted CKB key and the single Fiber database, including namespaced tenant records |
| `tenants` | Tenant protocol key directories at `/state/lsp/tenants` |
| `issuer` | Biscuit signing key, public key and CKB password, mounted read-only in FNN |
| `probe` | Read credential and expected Public T identity, mounted read-only in the status process |
| `backups` | RC2's automatic database and key copies, independent of the encrypted operator backup |
| `tls`, `caddy-config` | Certificate and configuration state for the optional edge |

## Backup and restore

Treat all state volumes as sensitive. Protect the Docker host, restrict operator access and
keep the decryption key off the server when possible. Import only a verified backup recipient
public key on the host. Set `GNUPGHOME` for that keyring and `RECIPIENT` to its full trusted
fingerprint. Store the resulting checksum and deployment revision in a protected inventory
separately from the encrypted archive.

```sh
docker compose --profile https down
./snapshot.sh save /secure/offsite/lsp.tar.gpg "$RECIPIENT"
docker compose --profile https up -d --wait --wait-timeout 120
```

With an existing proxy, withdraw the site first and restart with `docker compose up -d --wait`
without the `https` profile. Never pass `-v` to shutdown. The snapshot combines the four
identity and state volumes in one encrypted stream with the services stopped. Retain proxy
configuration and TLS recovery material separately. Monitor and rotate local RC2 backups only
after validating independent copies.

The snapshot covers the read-only installation. A separate private gateway also needs
its original operator directory, device approval and current SQLite ledger, including
any journal files. Stop that writer before copying its state. Protect and retain it
separately alongside the corresponding node backup. Never recreate enrollment after
restore. Preserve the browser and independent monitor throughout any active obligation.

Fence the old writer. On a clean recovery host use the same pinned files, an empty Compose
project and the trusted digest. Use a controlled keyring with access to the decryption key.
Skip provisioning. Run the restore before bringing up any service.

```sh
docker compose build provision
./snapshot.sh restore /secure/offsite/lsp.tar.gpg "$EXPECTED_SHA256"
docker compose up -d --wait --wait-timeout 120
docker compose exec -T lsp-node cat /state/identity
```

Verify the recorded Public T, tenant identities, authorization epochs and signing state
before restoring traffic. A failed restore leaves the destination quarantined. Start again
with empty volumes. Never run two writers with the same identity or use an older backup to
resolve an unknown payment. Client channel signer secrets are outside this backup.

## Funding boundary

One RUSD is 100,000,000 base units. One `rusd` ecash unit is 1,000,000 base units. A future
private channel requires the exact script above, user-supplied RUSD and enough CKB for
occupied capacity, settlement reserves, change, transaction fees and an independent exit.
Compute reserves from the actual scripts, UDT data and minimum shutdown fee. Keep enough
CKB for tenant-funded watchtower spends. Public T also needs routable RUSD liquidity in
the required direction to the chosen mint. The separate SUSD issuer cannot supply it.

Before funding, require the [signer and recovery gates](../../docs/hosted-lsp-contract.md),
separate operator approval and a verified local exit. The wallet signs only reviewed input
witnesses and Fiber handles broadcast. This installation exposes no funding API.

## Upgrade, rollback and incidents

1. Record the running digests, identities and any open obligations. Withdraw ingress, stop
   the stack and verify an encrypted snapshot. Review the [compatibility matrix](../../docs/compatibility.md)
   and upstream migration rules. Test the candidate on isolated disposable state first.
2. Update pins, template checksum and identity checks together. Rebuild provisioning tools
   without rerunning initialization. Recreate both services and check the same identity,
   authorization and network before resuming ingress. Stop on an unexpected migration prompt.
3. To roll back, stop the candidate and restore the previous images and compatible state.
   Never downgrade a migrated store in place. If any newer signed action or obligation is
   possible, preserve both stores and reconcile it before considering a rollback.
4. For shutdown, remove public access first, stop new work and continue monitoring any
   outstanding settlement deadlines. With no outstanding obligations use the cold shutdown
   and backup sequence above. Preserve the volumes until recovery is tested.
5. On credential exposure, isolate the gateway and disconnect active streams. Revoke affected
   tenant epochs with authorized operator access. Rotate compromised issuer credentials and
   reissue the read credential through a reviewed recovery procedure. On identity mismatch,
   storage loss or unexplained signing activity, suspend mutations and retain protected
   evidence. Resume only after verifying current state independently.

### Checking a replacement build

For this unfunded stack, use the same project name, volume names and Compose files on
both revisions. With ingress withdrawn and a verified cold backup, run the following
from the candidate's `deploy/lsp` directory. Set `EXPECTED_PUBLIC_T` from the original
installation record. Leave the optional HTTPS edge stopped until the comparison passes.

```sh
(
  set -eu
  : "${EXPECTED_PUBLIC_T:?Set the original node public key}"
  docker compose config -q
  docker compose pull lsp-node status
  docker compose build provision
  docker compose up -d --wait --wait-timeout 120 lsp-node status
  test "$(docker compose exec -T lsp-node cat /state/identity)" = "$EXPECTED_PUBLIC_T"
  docker compose ps
)
```

Stop on any error. After success, resume the selected [HTTPS setup](#start-a-new-installation)
without provisioning. Check both public paths again from outside the host. Compare
the reported release, network, asset, node and disabled features to the operator record.

### Troubleshooting

| Observation | Next step |
| --- | --- |
| Compose cannot find the project, or provisioning refuses a volume | Check the working directory, project name, Compose files and volume inventory. For an existing installation skip provisioning. Never delete volumes to get past startup. |
| Node restarts or status returns 503 | Check disk and memory, outbound Pudge access and the authenticated container health checks. Confirm the template matches the image. A missing store, incomplete restore or identity mismatch requires the matching backup set. |
| HTTPS fails but both containers are healthy | Check DNS, certificate renewal and the selected proxy network. Only the edge should publish ports. Check the exact GET path without query parameters. |
| Status returns 429 | Respect `Retry-After`. Reduce probe frequency and reuse status results. |
| Backup or restore refuses to continue | Confirm all containers for that project are down, the destination is fresh and the digest comes from the trusted inventory. Quarantine partial restores. Never remove the pending marker by hand. |
| Health is green but setup is absent | The reference service exposes status only. Check the [private deployment prerequisites](review.md#before-you-start) before testing a channel. |
| Channel or payment is pending | Preserve the original device and ledger. Follow the [recovery table](verification.md#reproduce-the-checks) and monitor deadlines. A fresh quote or second opening cannot resolve an unknown result. |
