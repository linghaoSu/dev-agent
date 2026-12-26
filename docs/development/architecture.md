# Architecture

GitLab sends events to a Fastify control plane. The control plane records and schedules work, and a backend runs the selected agent in an isolated workspace. A separate report step sends results to GitLab. The React console reads task and review state from the control plane and attaches to interactive sessions.

| Component | Role | Entry point |
| --- | --- | --- |
| HTTP server | Mounts webhook, API, and session routes | `apps/server/src/app.ts` and `apps/server/src/http/` |
| Queue and store | Schedules work and persists lifecycle, claim, and report state | `apps/server/src/task-queue.ts` and `apps/server/src/prisma-store.ts` |
| Worker | Prepares task inputs, runs the agent, and records the outcome | `apps/server/src/worker.ts` |
| GitLab client and reporter | Read context and write status, reports, and approvals | `packages/gitlab/` and `apps/server/src/reporter.ts` |
| Runner | Builds agent commands and hosts the Docker adapter and Substrate control client | `packages/runner/` |
| Console | Renders task groups, review views, settings, and terminals | `apps/web/` |

## Main flow

1. The [webhook](./gitlab-webhook) validates a payload, evaluates the trigger, and enqueues an eligible task.
2. The worker claims the task and prepares its context, Git revision, skills, and credentials. A retained MR workspace and a read-only review snapshot have different lifecycles.
3. The runner builds the agent invocation. The configured backend supplies the workspace and execution environment.
4. The task stores execution output and status. Reporting has its own retry state, so report delivery can proceed independently of agent execution.
5. The console reads the task record and its review data. An interactive terminal has a separate authenticated attachment lifecycle.

## Runtime contracts

Check admission in the trigger and module handlers. Follow `worker.ts` into the configured dispatcher and verify the saved execution identity. The [runtime guide](./runtime) lists the optional features and evidence required at each stage.

| Operation | Docker | Substrate |
| --- | --- | --- |
| Prepare | Verify the host checkout and mounts for this task. | Select an ActorTemplate and pin the repository revision and Actor identity. |
| Recover | Match the retained container, Engine exec and exit receipt. | Match the recorded run and Actor UID, then check the claim and signed review result. |
| Cancel or release | Verify the original execution has stopped before releasing the workspace. | Verify the recorded Actor identity and cleanup outcome. A suspended Actor may remain available for reuse. |

The Worker owns the task and merge request lifecycle checks for a retained Docker workspace. The Docker task runtime prepares its container, confirms the mounts of a running container, dispatches the agent, and stops the workspace when the Worker authorizes teardown. It also applies retained review receipts under the current claim and releases receipts that match the terminal task.

`SessionManager` uses the interactive session port to attach to a runtime-owned process. The port exposes observed terminal geometry and lets the server detach its local observer while the runtime keeps the session available for reconnection.

### Interpreting capability and execution results

- **Supported, degraded, or rejected** describes admission for the trigger and backend. Check the registered handler and its configuration before allocating a workspace.
- **Unavailable** describes a specific prerequisite the runtime has checked, such as a missing executable when attaching WebTTY or a runtime that confirms it cannot resize. Use the declared fallback when one exists.
- **Pending** describes a known execution or receipt that still needs observation. For a retained Docker review, `pending` means the receipt cannot yet be applied and `fenced` means the current claim or identity cannot apply it.
- **Unconfirmed** describes an operation that may have taken effect without confirmation. `TaskExecutionUnconfirmedError` tells the Worker to reconcile the original execution. Docker leaves an uncertain retained execution running in task state for reconciliation.

Keep verification scoped to the entry point exercised. A successful checkout and process launch establish only those steps. Verify queue admission, GitLab writeback, user-visible behavior and teardown together to establish an ordinary workflow on either backend.

## Startup and recovery

`apps/server/src/index.ts` assembles the components and runs the steps from `startup-steps.ts` before the HTTP server starts. Startup re-enqueues eligible pending tasks and abandoned claims. Substrate records the Actor UID and run ID so startup and periodic cleanup can identify the original workload.

Retained MR reconciliation completes before the queue and HTTP listener start. Initial Docker label reads remain ordered for outage detection. Up to three distinct containers and Git directories restore concurrently. A fatal failure waits for the current batch to settle and prevents the next batch from starting. The `retained startup` log gives wall-clock time (`elapsedMs`) and cumulative times for the lifecycle query, label inspections, Git configuration and container reconciliation. Parallel stage totals can exceed wall-clock time.

Review view and project profile live under `apps/server/src/modules/`. The composition root wires their ports and settings. Follow the registered module routes when changing review behavior.

### Private review questions

The owner-authenticated `POST /api/review-views/:viewId/questions` binds each question to the current view task, merge request generation and GitLab diff refs. On a supported Substrate view, `scope: "review"` supplies the published review title and summary plus at most 40 KiB of versioned GitLab diff excerpts. Each excerpt includes up to 4,096 UTF-16 code units. Omitted or shortened files set `incomplete`. Explicit code selections take a separate path that verifies the exact ranges and avoids unrelated files.

Optional `images` contain PNG, JPEG or WebP data in canonical Base64. The server checks the file signatures, up to four files, at most 1 MiB each and 2 MiB total. The private question row retains ordered content hashes for request deduplication and stores ciphertext bound to the viewer, question and view. The model proxy verifies those hashes before forwarding image data. Completion, failure and interruption clear the ciphertext. A retention sweep clears abandoned attachments older than one hour or past the question expiry. The history endpoint exposes only the attachment count. A follow-up can reuse a prior selection but must provide its own images.
