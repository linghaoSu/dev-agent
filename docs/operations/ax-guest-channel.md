# Verify AX connectivity

AX uses separate control and Guest connections. Set the deployment's AX endpoints, TLS settings, image and AteSpace following [Deployment](./deploy) and the [environment variable reference](./environment-variables).

Start with one authorized test project. Use its task history to verify each hop independently.

1. The control plane can provision or resume a remote sandbox with the configured image.
2. The Guest endpoint is reachable by the server. A task can stage inputs and confirm the expected revision.
3. The selected agent runs, reports its result and releases its task reservation.
4. An authorized user can attach a native session, reconnect and close it.
5. After completion the task and session records show whether resources were released or held for reconciliation.

## Check a WorkerPool before paired Session rollout

Download `ateom-gvisor.oci.json` from the `ax-reference-component-contract`
artifact of the approved published [Substrate component run](https://github.com/linghaoSu/dev-agent/actions/workflows/ax-reference-component-set.yml).
Use your existing Kubernetes context and nominate a single pool.

```shell
bash scripts/verify-substrate-reference-runtime.sh \
  --worker-pool approved-context worker-namespace nominated-pool \
  ./ateom-gvisor.oci.json
```

The command reports aggregate counts and succeeds when the gVisor WorkerPool
declares the pinned manifest and every expected Pod is Ready with that image.
The runtime image ID may be the manifest digest or the OCI config digest.
The command uses Kubernetes reads. For an existing route with multiple eligible
pools, check each pool before the ordinary Session smoke.

## Prepare the dedicated project ingress

Use the verified router image digest, the deployment JSON of the platform's Envoy
router, and the intended worker pool. Provision a Secret in the router namespace
with `serving.pem` (the serving certificate and key) and `ca.pem` (the trusted
client CA). The serving certificate must match the hostname used by the server.

```shell
node scripts/ax-reference-preparer-router.mjs \
  --base atenet-router.json --image "$VERIFIED_ROUTER_DIGEST_REF" \
  --tls-secret reference-ingress-tls --client-uri spiffe://example.org/dev-agent \
  --worker-namespace test-workers --worker-pool reference-workers > preparer-ingress.json
```

The command prints a separate ClusterIP Service and Deployment with an
authenticated CONNECT listener on 8444. Its NetworkPolicy admits that
Deployment's pods to the chosen worker pool's TCP 443 listener. Use the actual
router namespace, worker pool and certificate identity in the rendered manifest.
In the target deployment, verify a synthetic Guest call with the service
certificate, rejection with missing and wrong identities, and connectivity
through the existing reader and terminal routes before binding project tasks.

If the server runs outside the worker cluster and needs a private node port,
add `--client-address 192.0.2.42` with the server's actual egress address. The
generated Service uses NodePort with local traffic policy, and the router
matches that exact directly connected address in Envoy in addition to its
certificate checks. The generated NetworkPolicy also limits the source where
the cluster enforces it. Use a private node with a ready router endpoint.
Before binding project tasks, confirm that the service certificate works from
the server address and is denied from a different source address.

Keep the exact image digest and the test task's outcome in the deployment record. For implementation and recovery semantics see [AX runtime](../development/ax-runtime).

## Read-only AX WorkerPool administration

Run the Worker operator relay separately in the AX cluster with the Dev Agent server image and command `node /app/scripts/ax-worker-operator-reader.cjs`. Give its service account the Substrate upstream identity and keep that credential inside the relay. The relay serves TLS on port 8443, with an identity bundle at `/run/operator-tls/identity.pem` and the Substrate CA at `/run/operator-tls/upstream-ca.pem`. Mount the relay's upstream bearer at `/run/operator-upstream/token` and a separate client bearer at `/run/operator-client/token`. Limit ingress to the Console's service. Mount a read-only `/run/operator-scope/config.json` containing the approved Dev Agent `atespace` and `pools` array of namespace/name pairs.

For the Console, mount this operator configuration file using the server's existing private AX secret mount. Set `AX_WORKER_OPERATOR_CONFIG_FILE` to its container path. The Kubernetes credential should have only `get` on `ate.dev` `workerpools` for the configured resource names, bound within the corresponding namespace. The Substrate address and bearer below are the relay's identity, separate from the Task provenance connection.

```json
{
  "pools": [{ "namespace": "ax-workers", "name": "reference" }],
  "kubernetes": {
    "origin": "https://kubernetes.example.test:6443",
    "caFile": "/run/secrets/ax/worker-operator-kube-ca.pem",
    "tokenFile": "/run/secrets/ax/worker-operator-kube.token"
  },
  "substrate": {
    "address": "worker-operator.example.test:8443",
    "caFile": "/run/secrets/ax/worker-operator-relay-ca.pem",
    "tokenFile": "/run/secrets/ax/worker-operator-relay.token"
  }
}
```

Use the same pool scope in both files. The console serves the snapshot only for system managers on deployments with AX enabled. Incomplete reads display unavailable. Existing WorkerPool scale and strict task termination permissions are not part of this reader.

On deployments with `AX_BACKEND_STOP_ENABLED`, `allowControlledStop: true` in a Console pool entry enables the separate stop API for supported failed controlled reviews that still occupy that pool. The user also needs Developer access to the review's project. The read relay keeps its read-only authorization. The request identifies the original Worker UID, Pod UID, Actor UID and execution ID. Generate and retain a unique `operationId` before the first request. Use that ID for receipt lookup or to repeat the identical request after a lost response. With `allowRunningControlledStop: true` on the same pool, the API additionally accepts running server-owned controlled reviews in the original automatic turn. Pending operations retain both reservations and prevent another worker from recovering the task. The task becomes cancelled only when the original physical stop receipt validates.

## Project reference preparation

Set `AX_SUBSTRATE_ADDRESS` to the read-only Substrate endpoint that the server
uses to verify the Actor and its template. Set the matching
`AX_SUBSTRATE_AUTHORITY`, `AX_SUBSTRATE_CA_FILE`, and
`AX_SUBSTRATE_TOKEN_FILE` when the endpoint requires them. Project reference
preparation works with `TASK_CONTROL_ENABLED` off.

After verifying the read-only reference mount and the authenticated preparer
route in the target runtime, place `ax-project-reference.json` and the preparer
client certificate files under `/opt/fe-agent/secrets/ax` on a stock Compose host.
The server sees the directory read-only at `/run/secrets/ax`. An existing custom
mount at `/run/dev-agent/ax-project-reference.json` takes precedence. Use the
template UID reported by Substrate, the same immutable image configured for AX,
and the expected repository lockfile path.
For a server outside the worker cluster, verify the configured private address
and TLS authority from the server container before mounting the binding.

```json
{
  "template": { "name": "project-ref-v1-example", "uid": "11111111-1111-4111-8111-111111111111" },
  "lockPath": "pnpm-lock.yaml",
  "router": {
    "address": "preparer.example.org:8444",
    "authority": "preparer.example.org",
    "caFile": "/run/secrets/ax/project-reference/ca.pem",
    "certFile": "/run/secrets/ax/project-reference/client.pem",
    "keyFile": "/run/secrets/ax/project-reference/client.key"
  }
}
```

With the binding absent, AX project reference preparation stays disabled.
