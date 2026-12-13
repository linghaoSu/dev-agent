# Docker and Substrate runtimes

The server owns task admission, GitLab authorization, approvals and reporting. A task can finish while its report is still pending. Start with the [architecture](./architecture) and identify the task, project, trigger and revision before investigating its execution.

## Selecting an execution environment

- Docker provides the standard runner. A review may use a disposable checkout or a retained MR workspace. Recovery checks the recorded container, Engine exec and receipt before applying a result.
- Native Substrate dispatch requires a configured project and an eligible operation. The server loads the private configuration named by `SUBSTRATE_ACTOR_CLEANUP_CONFIG_FILE`. Cleanup can run on its own. To admit reviews, configure the `review` section, the Actor JWT issuer, role images, WorkerPool selector, resources and approved egress destinations. The project ID and namespace path must both match. See [configuration](../operations/environment-variables#substrate-review-trial) and [image verification](../operations/agent-addons).
- Check `apps/server/src/index.ts`, `worker.ts` and `runtime/substrate/review-runtime.ts` for the actual dispatcher. A saved native run must be reconciled against its own identity. An unsupported or failed native operation does not authorize replay in a different workspace.

## Tracking a native run

1. Match the task claim to `SubstrateActorRun`, including the run ID, Actor UID and pinned revision. The ActorTemplate selects the workload containers and resource budget. A Worker can host multiple Actors while it has capacity.
2. Checkout prepares the pinned source and applicable skills. The Manager registers a run-specific signing key and requests execution from the coding agent Runner. Credential delivery uses scoped gateways. Browser-enabled workflows require a browser template and policy.
3. For review workloads, the server authenticates the Actor, checks the current claim and validates the Manager signature over the result bytes. A Runner exit alone cannot prove a valid review. For a proposed write, the server also checks the original authorization and current GitLab source before publication.
4. Check GitLab reporting separately. A completed review can leave a suspended Actor for reuse. Check its identity, workspace eligibility and release record before treating a remaining Actor as leaked. Startup and periodic reconciliation recover outstanding cleanup.

## Capability checks

| Workflow | Required evidence |
| --- | --- |
| Review and implementation | Check the trigger, selected template, signed result and GitLab report. For approved writes, check the plan, approval identity and target branch. |
| Interactive Codex | Enable the session configuration and GitLab OAuth. An eligible completed review and the authenticated owner are required. See [sessions](../guide/session) for the 15-minute idle check and five-minute warning. |
| Indexing, hover and browser | Check each optional role and its own receipt. An index failure can lead to a full review. A successful review alone gives no evidence of incremental analysis, hover results or browser activity. |
| Project profile | Collection starts disabled. Collection and change notices require eligible project inputs and produce drafts. The service applies the publication policy. A dependency scan may reuse an existing index for the same commit. |

## Verification scope

GitHub Actions exercises the production Manager image and PostgreSQL intake for both profile draft types with fixture checkout, Actor identity and Runner output. Production acceptance still needs an eligible source event and project authorization. Track incremental index use, mixed-language hover and browser interaction separately with their own results. Verify report delivery and resource release for each run.

[Archived AX notes](./ax-runtime) preserve the earlier design and incident history.

## Diagnosing private review questions

For a native OAuth question the internal responses endpoint can return 403 after the one-time grant was consumed. That status alone cannot identify an upstream authentication error. Look for `Private evidence response unavailable` in the server operator log. Its only application field is a fixed refusal category. It distinguishes transport, upstream status classes, media and stream validation. A successful response, an API key request or an unconsumed grant emits no such diagnostic. The category contains no request identifier and cannot be used to attribute concurrent failures to an individual.

For a generic media type, the fixed OAuth endpoint requires a complete Responses stream. Codex model metadata is discarded. Only the checked assistant message and matching completion may supply an answer. Keep access logging disabled and never collect the question or the model stream for troubleshooting.
