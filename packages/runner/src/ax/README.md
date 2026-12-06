# AX protocol snapshot

The Protocol Buffers definitions here come from upstream projects licensed
under Apache-2.0 (see `LICENSE` and each file's copyright notices).

| File | Source | SHA-256 of the file here |
| --- | --- | --- |
| `ax.proto` | [`google/ax@ac2332829f22360ff97b0ba34d94dd0dd782f17e`](https://github.com/google/ax/blob/ac2332829f22360ff97b0ba34d94dd0dd782f17e/pkg/apis/v1alpha1/ax.proto) plus the API changes of `scripts/ax-patches/0003-strict-backend-stop.patch` (`StopTaskBackend`, `RetireStoppedTask`) and `0005-task-worker-opt-in.patch` (`worker_opt_in`) | `1611dac0e2370b14f1d38f74bf25136bdf0e8fad56e10bffacd77cb4b65dc426` |
| `guest.proto` | [`agent-substrate/env@4468a200b170`](https://github.com/agent-substrate/env/blob/4468a200b170/proto/ateenv/v1alpha/guest.proto), unmodified | `e42206e1ce07ce515caae4754de58a29211cbf632cb2316440299f3856f7240d` |
| `substrate-read.proto` | Read-only projection of Agent Substrate Control at `944abe3278b895ccbf5d45555a49dd0f2f6ceae7` (`GetActor`, `GetActorTemplate`, `GetWorker`; upstream field numbers plus the read-only mount flag from Substrate patch 0008, no mutation RPCs) | `99fe9e8e216642ec40a797db308f40c35d64ea64a6d92e4a0af6f1b4d94907e4` |

The guest revision matches AX's pinned `go.mod` dependency
`v0.0.11-0.20260912052224-4468a200b170`; newer guest revisions have incompatible
RPC names and messages. `ax.proto` must stay in step with the control-plane
image built by `build:ax-control:manual` from the same patches: an AX server
without them rejects the new RPCs and does not confirm `worker_opt_in`.
Updating any file requires checking both sides and running the AX protocol
tests (`tests/ax-client.test.ts`, `tests/ax-guest.test.ts`).

`client.ts`, `guest.ts`, `substrate-read.ts`, `execution.ts`, `interactive.ts`
and `node-gyp-cache.ts` are not exported through the default Docker runner
entrypoint. The server loads them only through `apps/server/src/runtime/ax/ax-backend.ts`
when `RUNNER_BACKEND=ax`; Docker Compose deployments never import them.

`docker/ax-runner.Dockerfile` builds the pinned upstream `ax-task-runner`, which
embeds this Guest version, on top of the pipeline's runner image; the manual
job `build:ax-runner:manual` builds and pushes it. AX Tasks must set
`spec.debug: true` for Guest RPCs to be enabled. Architecture and invariants:
`docs/development/ax-runtime.md`.
