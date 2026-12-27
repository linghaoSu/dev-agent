# Gateway and egress for external Substrate

## Check routing by project

Run `bash deploy/release.sh targets --routes` on the deployment host. It reads the mounted configuration offline and shows numeric project IDs and routes for new tasks. Save the output, drain tasks and sessions, and back up the private configuration. Repeat the command after editing and compare the output before restarting Server.

- Set `review.initialReviewBackend` to `docker` or `substrate` for the primary project's new assignments and initial `/review` tasks. Omitting it preserves the native default. Updated reviews use the separate `allowUpdatedReview` switch.
- Use `allowMrFixPlan` and `allowIssuePlan` for native plans. Native implementation after approval requires the corresponding `approvedMrImplementation` or `approvedIssueImplementation` images. Read-only projects never inherit write access. A scoped draft grant still checks the user, source branch and revision.
- Terminals follow the source task. Native terminals need `session` and additional projects also need their own `sessionImages` with standard pack checkout. Disabling a native terminal never transfers a workspace or its credentials to Docker.

After restarting Server, run a permitted task on each route and verify its execution evidence with `GET /api/tasks/<id>?expectedBackend=docker` or `expectedBackend=substrate`. Investigate missing evidence before accepting a switch.

Use this guide with an existing Substrate installation on Kubernetes. Follow the [external cluster setup guide](./substrate-external) to configure the Control address, Atespace and read-only credential mount. Run the Control preflight first. For MR reviews, configure the [project, images and callback origin](./environment-variables#substrate-review-trial) in the private file and set `SUBSTRATE_ACTOR_JWT_ISSUER`.

## Identify the firewall destinations

For an [official release](./deploy) with its Server image available locally, run `bash deploy/release.sh targets` to list destinations offline. Then run `bash deploy/release.sh check "$tag"` to verify the effective images, Control and, for configured reviews, the proxy settings and issuer keys. These commands leave the gateway and firewall unchanged.

Before changing a review callback, compare the current rules with an in-memory copy using the proposed HTTPS origin.

```bash
bash deploy/release.sh targets --review-origin https://next.example.invalid
```

The preview counts primary and additional review routes and lists changes to Web ingress and gateway rules. It also lists the configured native terminals, scoped MR plans and implementations, private questions and review index scans that share the callback. Review index scans require updated reviews, direct checkout and an index image. Each role keeps its own permissions.

The session router, independent dependency scan, view diff and hover have their own origins. The preview names any of these settings still pointing to the old origin. Check them separately before removing the old ingress.

For a `BLOCKED` result, check the reason. Scoped MR checkout and review index scans require a callback hostname distinct from GitLab, even on different ports. If a generic rule still allows the old host and port, remove obsolete access from `SUBSTRATE_EGRESS_ALLOWED_HOSTS` and repeat the preview. This command makes no requests and writes no policy. Recheck private DNS, TLS, source IP and signed callbacks from the cluster gateway after the actual change.

Use the effective Compose files and environment on the deployment host. The example uses the external cluster override. For a deployment with a private override, retain its file order, project name, mounts and pinned images. Use a Server image containing the preflight.

```bash
check_review_network() {
  docker compose --project-name dev-agent --env-file deploy/.env \
    -f deploy/docker-compose.yml -f deploy/examples/substrate-external.compose.yml \
    run --rm --no-deps -w /app/apps/server server \
    node --import tsx src/runtime/substrate/check-egress.ts "$@"
}
check_review_network --targets
```

`--targets` reads local settings offline. It separates Server destinations, cluster review gateway rules and browser previews. Docker browser proxy and project origins come from `PLAYWRIGHT_BROWSER_POLICY`. Keep this inventory private. Each project and Actor retains its own policy. Sessions, project test destinations and per-task rules have separate scopes.

| Connection | Destination and authorization | Where to verify the source IP |
| --- | --- | --- |
| Server → Control | TLS gRPC over HTTP/2 to the configured `address` with optional `authority`. Remote WorkerPool observation also needs HTTP/1.1 with mutual TLS on the same port. | At Control, check the direct or translated Server address. |
| Server → issuer | HTTPS GET to `/openid/v1/jwks`. Node must trust the issuer certificate chain independently of the Control `caFile`. | Check the Server egress at the issuer. |
| Server → Dev Agent Web | Anonymous HTTPS probe of `review.reviewOrigin` for `targets --callback` and receiver preflight. | Check the [Server route](#callback-dns) and source address at ingress. |
| Actor → cluster egress gateway → Dev Agent Web | Exact HTTPS host and port in `review.reviewOrigin`. The gateway injects a short-lived Actor JWT. | Check the gateway egress or SNAT address at Web ingress. |
| Actor → cluster egress gateway → GitLab and registries | Direct checkout uses a dedicated project read credential. Pack checkout obtains source from the callback origin. Package access follows the template rules. | Check the cluster egress at each destination. |
| Server → model upstream | Direct by default. For supported providers, configure `SERVER_EGRESS_PROXY=socks5://relay.example.invalid:1080` if required. | At the upstream, check the proxy egress when enabled or the Server egress otherwise. |

For proxy authentication store a single `username:password` line in a dedicated private file and point `SERVER_EGRESS_PROXY_AUTH_FILE` at its read-only container path. Control, JWKS and Actor callbacks use separate routes. Configure static source NAT in the cluster network. Confirm observed addresses at the gateway or destination. `PUBLIC_BASE_URL` cannot tell you the source IP.

## Route and verify callbacks

1. Resolve the callback hostname from the cluster gateway and trust its HTTPS certificate there. Use a dedicated `reviewOrigin` such as `https://review.example.invalid`, separate from GitLab. Forward `/internal/substrate/` to Dev Agent Web with the original method, path, Authorization and signature headers. Preserve streaming, route-specific size limits and timeouts. Avoid interactive login redirects.
2. Keep the generated authentication policies. The base review JWT audience is `dev-agent-substrate-run-v1` with a 300-second lifetime. TLS passthrough alone cannot inject it. Leave `SUBSTRATE_EGRESS_ALLOWED_HOSTS` empty unless an additional destination is necessary. Use exact targets such as `packages.example.invalid:443`. This appends destinations for participating templates. It does not set a source IP. Keep Control, issuer and proxy endpoints out of this list.
3. Run `check_review_network` on the deployment host. It parses review rules, proxy settings and any proxy authentication file, then uses the Server key loader to retrieve a non-empty JWKS. It creates no Actors and contacts no model or project repository. Proxy reachability, real token verification and callbacks still need a live check.
4. **Server → Web ingress.** After enabling reviews, run `bash deploy/release.sh targets --callback` (or `check_review_network --callback`). This sends one anonymous HTTPS request with a five-second deadline and leaves redirects untouched. Check private DNS for resolution errors, certificate name and trust for TLS errors, and the Server route and source policy for a timeout. Control TLS and issuer JWKS have separate checks. With configured reviews, [receiver preflight](./deploy#rehearse-a-host-migration-on-an-isolated-receiver) (`--receiver`) requires this Server probe. If policy isolates Server, keep the receiver blocked and review the route with the network operator. A working Actor route cannot satisfy this check.
5. **Actor → cluster gateway → Web ingress.** Check DNS and certificate trust at the gateway and confirm the observed gateway source IP at ingress. Server can time out while this path works. For an anonymous check use an authorized, isolated test environment on the gateway path without header injection. Keep the review policy intact. Use the exact configured HTTPS host and port.

```bash
curl -q --max-time 10 --silent --show-error --output /dev/null --write-out '%{http_code} %{content_type}\n' \
  https://review.example.invalid/internal/substrate/run/input
```

On either path, expect a non-HTML 401 for an anonymous request. This only confirms rejection. Check ingress routing for redirects or HTML, the path and review configuration for 404, and access policy for 403. Finish with `/review --agent codex` on a synthetic Draft MR using normal gateway authentication. Verify the actual backend, revision, signed callback, result receipt and Actor cleanup. Repeat the same case on Docker and record browser results separately from static checks.

## Callback DNS outside the cluster {#callback-dns}

If signed Actor callbacks succeed but Server times out, compare the addresses seen by a one-off Server container with the ingress Service's `spec.clusterIP`. Use the same Compose files as `check_review_network` and substitute the hostname from `review.reviewOrigin`. Keep the results private.

```bash
docker compose --project-name dev-agent --env-file deploy/.env \
  -f deploy/docker-compose.yml -f deploy/examples/substrate-external.compose.yml \
  run --rm --no-deps --pull never server node -e \
  'require("node:dns/promises").lookup("review.example.invalid", { all: true }).then(console.log)'
```

A Kubernetes `ClusterIP` is usually reachable only inside the cluster. An `extra_hosts` entry supplies an address but creates no route. If Server cannot reach it, use split DNS. Keep the gateway's working answer and resolve the same name on Server to an approved ingress for the same Web service. Check for stale `extra_hosts` entries that override DNS.

Keep `review.reviewOrigin`, the model proxy and Actor permissions unchanged. Verify the original HTTPS port, the certificate name and trust chain, and the Server source address allowed at ingress.

For a manual Compose trial, use a private override like this one with the actual hostname and reachable ingress address. Include it last in the `-f` list in `check_review_network` and run `check_review_network --callback`.

```yaml
services:
  server:
    extra_hosts:
      - "review.example.invalid=192.0.2.10"
```

This tests only the candidate route. The interactive guide rejects custom Compose overrides. With the receiver's actual configuration, rerun `bash deploy/release.sh targets --callback` and require `bash deploy/release.sh check "$tag" --receiver` to pass before switching.
