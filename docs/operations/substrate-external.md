# Connect to an external Substrate control plane

Dev Agent can use a Substrate deployment in another cluster through its TLS Control endpoint. The server needs network access and a scoped Control identity. It does not need a Kubernetes administrator credential. One server configuration selects one control plane and one Atespace. Keep all replicas on that same pair.

## Upgrade to Substrate v1.1.0

The Dev Agent Control client checks its wire projection against [v1.1.0](https://github.com/agent-substrate/substrate/releases/tag/v1.1.0) and keeps lifecycle requests compatible with v1.0.x. Worker observations distinguish new activations of an Actor when the control plane reports them. Installing Dev Agent leaves external clusters under their operators’ control.

1. Check DNS, gateway and telemetry destinations before upgrading workers. The default policy allows DNS on port 53 and TCP 443 and 8443 to `atenet-egress`. Add a destination-specific NetworkPolicy first if you use a custom gateway. Review [egress credentials](./substrate-egress). Use lowercase `ate-secret://` references without queries, fragments or relative paths.
2. Pause intake and drain tasks and interactive sessions. Record the deployed digests, configuration and WorkerPools, then back up PostgreSQL. gVisor v6 and v7 are disabled. Moving to v9 discards memory from older snapshots. Follow the [upstream rolling upgrade runbook](https://github.com/agent-substrate/substrate/blob/v1.1.0/docs/guides/upgrade.md), preserving identity, storage and network isolation on shared clusters.
3. After both worker rollouts, verify that each pool has all requested replicas ready. Deploy Dev Agent, run the read-only preflight below and verify a fresh task can pull its images, reach its destinations, call back and release its resources before resuming intake.

## Connect from an official installation

Use the [Compose deployment](./deploy) and a Server image from the same release as the checkout. Start with the read-only connectivity check. The sample has no project routes. Starting the **server** with this file enables recovery of persisted Actors, including deletion of finished Actors. Never point a database with outstanding runs at a different control plane.

On the receiving host, `bash deploy/release.sh check "$tag"` reports unreleased Substrate runs in the bundled database, including records left after tasks finish. Keep the original Control address and Atespace until cleanup is complete. Confirm the original address from the saved configuration. Run records alone cannot identify the control plane.

Put either `token` or the pair `client.crt` and `client.key` in a dedicated mode-0700 directory outside the repository and task workspaces. Include `ca.crt` for a private CA. Use an absolute path with letters, digits, slashes, dots, underscores or hyphens.

In `bash deploy/release.sh guide "$tag"`, choose **existing Substrate**. For a DNS address such as `control.example.invalid:443`, the guide fills in that host as the TLS name. For an approved gateway alias, enter both names on one line, for example `gateway.example.invalid:443 control.example.invalid`. An IP alone prompts for the authorized DNS name or explicit verification of the IP. Check the verified name before saving. Failed TLS verification stops discovery.

For a new connection the guide asks [ListAtespaces](https://github.com/agent-substrate/substrate/blob/16a64bfcacc70d0c151d3a4be810fe87632f34a5/api/ateapi/v1/ateapi.proto#L2095-L2107) for up to two entries. It suggests a name only for one valid result with no next page. If the RPC is denied, unavailable on that version or ambiguous, supply the authorized Atespace. No additional listing grant is needed. Confirm with `connect` to check GetActor and save the connection. Existing connections skip discovery.

The guide shows the Control address, Atespace and read-only mount at `/run/secrets/substrate`. Check the private host path locally in `SUBSTRATE_CONFIG_DIR`. If a probe fails, correct the reported problem and type `retry` to reuse the inputs in this session. For a new connection, `edit` replaces the inputs. Confirm again with `connect` before saving. Retrying a saved connection only repeats the checks. If you change `deploy/.env`, restart the guide.

If setup stopped after saving `config.json`, keep that file. Privately verify the original Control, Atespace and credential references. Restore the matching `SUBSTRATE_CONFIG_DIR` and `COMPOSE_FILE` entries in `deploy/.env` as described below, then run `bash deploy/release.sh check "$tag"`. Skip the sample file installation. If the overlay is present but the file is missing, restore the original private file from backup.

For the non-interactive flow, fill in the GitLab fields after `init`, then supply the TLS address, authorized Atespace and directory from the checkout root.

```bash
bash deploy/release.sh connect gateway.example.invalid:443 dev-agent /path/to/private/substrate
bash deploy/release.sh targets
```

If the certificate covers another name, append the DNS name as the last argument to `connect`. The command checks GetActor through a read-only mount before creating `config.json` and adding the overlay to `deploy/.env`. It writes only file paths for credentials. It leaves existing connections and Compose overrides in place and refuses to replace them. No project is enabled. `targets` initially shows Control alone. Once you add a review route and issuer, run it again for the [gateway inventory](./substrate-egress). Use `bash deploy/release.sh check "$tag"` before rollout.

## Configure the connection manually

From the checkout root, choose a new directory outside the repository and task workspaces. On the deployment host, run the following once.

```bash
export SUBSTRATE_CONFIG_DIR=/path/to/private/substrate
mkdir -m 700 "$SUBSTRATE_CONFIG_DIR" &&
  install -m 600 deploy/examples/substrate-external.json "$SUBSTRATE_CONFIG_DIR/config.json"
```

Edit the private copy. Replace the sample DNS names and Atespace. Place the approved credentials alongside it. The [server](./environment-variables) sees the directory at `/run/secrets/substrate`.

| Field | Set it to |
| --- | --- |
| `address` | Reachable DNS name or IP and TCP port, such as `gateway.example.invalid:443`. Control requires TLS and gRPC over HTTP/2. |
| `authority` | Omit when the certificate covers the dialled host. For a gateway alias or IP, supply the lowercase DNS name covered by the Control certificate, without scheme, wildcard, port or path. This sets TLS SNI, certificate verification and the gRPC authority. The connection still goes to `address`. |
| `atespace` | The exact Atespace granted to this server. |
| `caFile` | The private Control trust bundle, if needed. Omit for the default trust roots. |
| `certFile`, `keyFile` | Matching client certificate and private key. For bearer authentication, replace both with `"tokenFile": "/run/secrets/substrate/token"`. Use absolute container paths, never inline secrets. |

The optional remote WorkerPool snapshot requires all three files (`caFile`, `certFile`, `keyFile`) and uses the same address and TLS name over HTTP/1.1 with mTLS. A token deployment reads a local snapshot instead. See [WorkerPool observation](./environment-variables#substrate-workerpool-observation).

## Check before starting

For manual setup, keep `SUBSTRATE_CONFIG_DIR` and `COMPOSE_FILE=docker-compose.yml:examples/substrate-external.compose.yml` in the private `deploy/.env` for release commands. The overlay adds a read-only bind to the server only. The base Compose file and default Runner remain unchanged. For a standalone Control check use the following command.

```bash
dev_agent_substrate() {
  docker compose --project-name dev-agent --env-file deploy/.env \
    -f deploy/docker-compose.yml -f deploy/examples/substrate-external.compose.yml "$@"
}
dev_agent_substrate config --quiet &&
  dev_agent_substrate run --rm --no-deps -w /app/apps/server server \
    node --import tsx src/runtime/substrate/check-control.ts
```

For a Kubernetes-hosted server, mount the same directory read-only from your secret store and set `SUBSTRATE_ACTOR_CLEANUP_CONFIG_FILE=/run/secrets/substrate/config.json`. Run the same Node command in `/app/apps/server` using the Server image and the server's network policy.

`Substrate Control GetActor completed.` means a read for a random Actor name completed, including a normal not-found response. The check does not create or delete resources. On failure, check the mounted files, TLS name, CA, HTTP/2 forwarding and scoped GetActor permission. A successful read alone cannot prove write permissions or the callback path.

For `PERMISSION_DENIED`, check the selected Atespace and the scoped grant. For `UNAUTHENTICATED`, check the mounted identity and its expiry. For `UNIMPLEMENTED`, confirm the gRPC route and API compatibility with v1.1.0. Check the cluster's actual version separately.

## Process identity and workspace ownership

After checkout, the files in `/workspace` belong to `1000:1000`. The following IDs describe the processes inside their Actor containers.

| Role | UID:GID | Files and home directory |
| --- | --- | --- |
| Codex review, implementation and interactive session | `0:0` | New workspace files may belong to root. The session uses its own persistent home directory. |
| AGY regular review | `0:0` | The adapter creates a temporary home directory for the run. |
| AGY read-only Issue plan | `1000:1000` | The supervisor prepares a read-only checkout. AGY runs with a separate temporary home. |
| AGY interactive session | `1000:1000` | The terminal uses a temporary home directory. The session launcher owns the bootstrap key as root. |

The Actor template controls mounts and the egress policy controls reachable destinations. The model gateway holds the provider credentials. If dependency installation fails, check the tools in the selected image and the package registry routes for that Actor.

## Enable reviews and roll back

If Server runs outside Kubernetes, [check callback DNS from Server](./substrate-egress#callback-dns). The same HTTPS name and port can reach different ingress addresses from Server and the cluster gateway.

1. Set `SUBSTRATE_ACTOR_JWT_ISSUER` to the HTTPS issuer origin. The server must reach and trust its `/openid/v1/jwks` endpoint independently of `caFile`. Actors must reach `review.reviewOrigin` through the Substrate egress gateway with the expected Actor JWT. Follow the [gateway checklist](./substrate-egress) to list destinations and check the issuer. Keep the Control endpoint out of the Actor allowlist.
2. Add the [review configuration](./environment-variables#substrate-review-trial) for one disposable project, including verified image digests, the Worker selector and project read secret. Grant only the listed scoped permissions. Run `bash deploy/release.sh check "$tag"` and follow the [release startup steps](./deploy). On a migrated, drained stack using the manual setup above, use `dev_agent_substrate up -d --wait --no-deps server` to restart only the Server.
3. Submit a small MR review. Confirm the selected project and reviewed commit, result delivery and Actor retirement. To stop new admissions, remove the project routes and restart the server with Control access intact. Wait for leases and cleanup to finish before removing the overlay or switching clusters.
