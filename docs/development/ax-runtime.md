# AX runtime

AX runs remote workspaces and agent processes. The server selects a backend, dispatches commands through the AX client and Guest interface, and records the execution identity for recovery. Docker remains a supported backend.

## Integration points

- `packages/runner/src/ax/` contains the protocol definitions, client, execution bridge, and interactive transport.
- `apps/server/src/runtime/ax/execution/` owns execution checkpoints and packages each run's private skill files, pinned artifacts, and question context. The bundled workspace command, pinned commit validation, request types, input staging and workspace writer ownership live under `apps/server/src/runtime/ax/workspace/`.
- `apps/server/src/runtime/ax/task/` prepares task sandboxes and handles idle suspension and retirement. Session sandboxes have their own lifecycle under `apps/server/src/runtime/ax/session/`.
- `apps/server/src/runtime/ax/credentials/ax-credential-reservation.ts` participates in credential ownership. Session lifecycle and cleanup are separate from a task's runtime.

The native credential file preparation and refresh code lives under `apps/server/src/runtime/ax/credentials/`.

## Workspace and execution identity

Distinguish a retained development workspace, a read-only snapshot used for review, and a task's scratch directory. Each has its own write and cleanup rules. For a workspace pinned to a commit, verify the selected repository and the checked-out revision before using it as agent input. Resolve staged inputs against the current preparation and owner.

For review and revision comparison, the task supplies the project, merge request, owner, and ordered commit list. The first commit is the pinned head. Docker verifies the checkout before returning the task-owned host snapshot and releases that snapshot when its final reader finishes. AX accepts the prepared workspace only after the sealed execution succeeds and its receipt matches both the pinned head and the directory for that task. AX runtime cleanup owns sandbox teardown.

A lost response can leave a remote operation running or already finished. Resume by observing the saved execution or receipt. Assert that the result still belongs to the current claim before accepting it. Release reservations when the owning operation is confirmed to have finished.

After a workspace is restored, Guest may no longer recognize the saved process ID. Terminal cleanup can still recover the original sealed exit receipt and output. A missing process with no matching receipt keeps the merge request writer reserved. If AX Control shows the task as suspended while Guest routing reports a crashed Actor, treat the workspace and execution as unresolved until the backend can provide the original receipt.

An explicit AX Control `GetTask` observation can verify a running pinned Actor through the same authenticated endpoint. The request binds the Task ID, creation timestamp and pinned Actor UID. The verifier requires a current ready Task, a matching running Actor, and a Worker assignment that agrees in both directions. It returns false when any proof is missing. GET observations leave the Task unchanged and give no authority to release an execution or reservation.

For a running Actor with a matching pinned template, AX Control can also identify the exact current Worker and Worker pod. A caller can use these identifiers with the existing strict stop RPC after authorizing cleanup and recording its operation ID. AX Control rechecks the physical identity during the stop. Retirement requires the saved matching stop receipt. For a stopped Task pinned to a borrowed template, Control retires only the exact Task record and preserves the template for its owner.

An off-cluster backend can use the single-tenant read-only Substrate service in `scripts/ax-provenance-reader.cjs`. A Worker lookup carries the original Task's Actor coordinates and requires the same authenticated tenant. The reader checks the current assignment before and after fetching the Worker. It only returns the Worker name, UID and pod UID. AX Control still checks these identities during the strict stop and stores the physical stop receipt.

When a closed paired Session never dispatched its Workspace or Credential Guest process, cleanup first asks Control for an exact pristine retirement receipt. Substrate confirms the original suspended Actor has never advanced past its birth and holds no Worker allocation or owned storage. The Session saves that receipt before removing the matching Task record. The borrowed template remains with its owner and a Guest that already ran still requires its strict stop receipt.

The live AX Session owner can explicitly read its generated workspace template through the same `GetTask` endpoint. New Sessions record the original native Task generation before staging the Workspace. AX Control derives the expected template from that Task generation and verifies the active template UID and launch shape. The response contains the template reference and UID. AX Control withholds the descriptor when the template carries ambient credentials, an unexpected mount, or a different launch. The application checks its existing Session ownership before and after the read and requires the original recorded Task generation.

The ordinary GitLab `/ask` Worker can accept an explicitly approved completed terminal turn when the Session runtime supplies its verified owner channel. The canonical GitLab note is the approval. The Worker saves one dispatch under its current Task claim and the original Session lease, then stores only the final public answer in the normal agent log for GitLab report retries. An unconfirmed dispatch cannot start a second turn. Stock AX Sessions without an approved channel retain the active-Session refusal.

An AX prewarm can hold a worker before the agent starts. The idle sandbox sweep retires a failed task with no execution, prepared workspace, active session, or external workspace once AX reports failure or retirement in progress. The sweep keeps the route until AX confirms removal so cleanup can retry.

An ordinary provider review whose writer was released with a saved physical stop receipt becomes eligible for the existing terminal TTL. The sweep verifies the original Task generation and matching Control receipt before retiring the Task and its generated template. It clears the local route only after AX confirms removal and keeps the physical receipt for audit.

The controlled Codex bridge owns one root thread for commands, reports and token usage. When the bundled launch policy enables Codex subagents, they may run in its session tree. The bridge reads their metadata from its fixed native process, checks both parent fields and the shared session ID, and traces ownership to the root. Child turns must name an owned root turn. The journal stores private child lifecycle evidence without child output or usage, and the normal root report and usage path continues to use only root notifications. Pending ownership reads, active child turns and unfinished tool items block the quiet fence even after the root turn ends. Takeover and cleanup also require their own process, turn and stop receipts. A retained execution verifies the original executable and arguments from its runner image pin.

The bridge can retry the first ownership read up to three times while the native process is live. It retries when Codex 0.174 reports the exact thread as not loaded or returns the exact empty-header error for that child's new rollout file. The recorder opens a new rollout before writing its session header. The bridge still requires a successful ownership read before accepting child events or allowing handoff. A failed refresh of a known child, any other read error or a timeout keeps the runtime unconfirmed. The private diagnostic records the read purpose, attempt, bounded error classification and whether a retry was scheduled. [Codex 0.174 thread read](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/app-server/src/request_processors/thread_processor.rs#L3275-L3304) · [Codex 0.174 rollout writer](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/rollout/src/recorder.rs#L1856-L1896)

Codex 0.174 uses the same `subAgentActivity` `interacted` notification for queue-only messages and messages that can start a new child turn. A subsequent idle read does not prove the child has consumed the message. When delivery remains unconfirmed, the bridge withholds the quiet fence used for takeover. An AX task with a final AUTO turn can seal its observed result and request a terminal-only stop after all known child turns and writers end. This seal cannot authorize a new turn. AX confirms the native and owning process exits and checks the post-stop process census before releasing reservations or reporting the result.

For a controlled Codex startup that fails before the first execution checkpoint, the sweep checks the saved creation intent against the sandbox. It retires a failed sandbox and suspends a matching sandbox that started after the caller lost its response. A task that reached controlled execution still requires stop evidence.

When strict backend stop is enabled, terminal cleanup can stop a failed Codex merge request review whose first automatic turn was acknowledged and whose credential was served by the server proxy. The saved launch, first turn, dedicated Actor, template, Worker, pod, and two reservations must all match. The cleanup releases both reservations atomically with the matching physical stop receipt. It preserves the failure, existing usage, and server-owned credential, and does not submit a turn or record a model result. If the Substrate Worker lookup is unavailable, the sweeper keeps both reservations without sending a stop request. If the stop reply is lost, the sweeper reads the receipt for the original operation ID without submitting a second request.

The worker operator can request the same stop for a scoped, still-occupied failed automatic review by supplying its Task and execution identifiers and its selected Actor and Worker IDs. The API also requires administrator authorization and Developer access to that Task's project. The pool-scoped source and current AX Task incarnation are checked before dispatch. The saved operation in the Task can be queried from the same pool by operation ID. Until the physical receipt is confirmed, the pending operation keeps its locks. Running, ordinary, and borrowed Session executions have separate lifecycle contracts.

## Routing and sessions

The operator WorkerPool snapshot is served at `GET /api/system/ax/worker-pools` for OAuth system managers when a deployment supplies a trusted operator reader. With no reader or an incomplete snapshot, it returns `503 AX_WORKER_POOLS_UNAVAILABLE`. The operator reader uses a fixed list of Kubernetes WorkerPools by namespace and name and a scoped Kubernetes reader for `spec.replicas` and `status.readyReplicas`. A separate Substrate connection reads the full paginated Worker and ActorAssignment listings. Schedulable Workers are ACTIVE, and a free Worker is ACTIVE with zero Actor assignments. Assignments from other Atespaces contribute only to occupancy counts. Own-tenant assignment time comes from `ActorAssignment.metadata.create_time`. The Task and MR link requires a unique matching saved Actor and access to the GitLab project.

The Task provenance reader continues to use its tenant and Actor-scoped methods. Kubernetes serves WorkerPool desired replicas through its `scale` subresource. The WorkerPool controller applies that value to a Deployment. Its scale-down path does not provide a targeted drain receipt. Substrate's `SetWorkerCapacity` configures the per-Worker resource budget rather than the number of replicas. This snapshot exposes neither scale nor stop operations.

For deployment cache prewarming, use a dedicated SandboxConfig labeled
`ate.dev/deployment-prewarm: "true"` with the pinned Runner digest as its image.
For a private Runner image, mount a read-only Docker `config.json` in the
atelet container and set `DOCKER_CONFIG` to its directory. The node cache uses
that pull credential during prewarming and when it has to refill the cache.
Keep the configuration on atelet so task containers cannot read it.
On workers that include the deployment prewarm patch, a pull initiated by
that config has no fixed total deadline. The worker can check on it periodically
while the same pull continues. Its lifetime ends when the prewarm request
changes, the config is removed, or the daemon shuts down. Require a successful
prewarm for the exact digest and request annotation on every target worker
before switching the application release.

See [Environment variables](../operations/environment-variables) for `RUNNER_BACKEND` and `RUNNER_AX_PROJECTS`. Consult the [roadmap](../roadmap) for feature coverage. For interactive changes, verify login, first attach, WebSocket reconnect, resize, close, and expiration separately. Restarting the control plane and losing the underlying remote sandbox have different recovery outcomes.


### Isolated process lifecycle evidence

The fixed-revision GitHub fixture starts the same synthetic child in Docker
and in a gVisor Actor. Docker uses the production Docker runner and confirms
container removal. The AX leg uses the production launch descriptor and
`ax-execute.mjs` bridge. It checks cancellation, sealed exit and output
recovery without the process ID, and rejection of a mismatched request hash.
The Actor is then deleted through Substrate.

The AX leg uses fixture-local process and file adapters. Guest Router
transport, loss of a remote dispatch reply, and server or database recovery
require separate coverage.
