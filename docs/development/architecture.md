# Architecture

GitLab sends events to a Fastify control plane. The control plane records and schedules work, and a backend runs the selected agent in an isolated workspace. A separate report step sends results to GitLab. The React console reads task and review state from the control plane and attaches to interactive sessions.

| Component | Role | Entry point |
| --- | --- | --- |
| HTTP server | Mounts webhook, API, and session routes | `apps/server/src/app.ts` and `apps/server/src/http/` |
| Queue and store | Schedules work and persists lifecycle, claim, and report state | `apps/server/src/task-queue.ts` and `apps/server/src/prisma-store.ts` |
| Worker | Prepares task inputs, runs the agent, and records the outcome | `apps/server/src/worker.ts` |
| GitLab client and reporter | Read context and write status, reports, and approvals | `packages/gitlab/` and `apps/server/src/reporter.ts` |
| Runner | Builds per-agent commands and mediates Docker or AX execution | `packages/runner/` |
| Console | Renders task groups, review views, settings, and terminals | `apps/web/` |

## Main flow

1. The [webhook](./gitlab-webhook) validates a payload, evaluates the trigger, and enqueues an eligible task.
2. The worker claims the task and prepares its context, Git revision, skills, and credentials. A retained MR workspace and a read-only review snapshot have different lifecycles.
3. The runner builds the agent invocation. The configured backend supplies the workspace and execution environment.
4. The task stores execution output and status. Reporting has its own retry state, so report delivery can proceed independently of agent execution.
5. The console reads the task record and its review data. An interactive terminal has a separate authenticated attachment lifecycle.

## Runtime contracts

A task's backend comes from `runner-route.ts`. The worker saves that decision and uses it again on recovery. A task can also stay on the backend of its existing sandbox or inherited context. Admission is a separate decision. The trigger policy in `trigger-backend-support.ts` and the module handlers tell callers whether an operation is supported, degraded, or rejected. A missing module handler is a wiring error. Verify optional runtime features and their prerequisites in the adapter when they are needed.

| Step | What callers can rely on | Docker and AX behavior |
| --- | --- | --- |
| Prepare a pinned review workspace | Verify the repository, requested head and task-owned location before accepting the workspace. Keep the comparison revisions tied to the same task. | Docker creates a temporary host checkout. AX prepares the workspace inside its sandbox and returns a sealed preparation receipt. |
| Start an agent | The task start port returns an exit code on completion. Use the recorded backend and exact execution identity to recover an uncertain launch. | Docker starts a disposable invocation or runs in an existing container. AX records the execution request and its identity in a checkpoint. |
| Observe and recover | Apply an exit result only under the current claim and revision. A pending execution or a lost response has no final exit result yet. | Retained Docker reviews recover through the Engine exec identity and stored receipt. AX follows the saved Guest execution from its persisted output offsets and checks its durable exit receipt. |
| Attach a terminal | Check the session owner and task access on attach and reconnect. A closed transport only proves the observer disconnected. Use an acknowledged size where resize is available. | AX supports recovery from saved output offsets with a matching execution. Resize also depends on the native PTY binding. A fixed attachment can be available when live resizing is unavailable. |
| Request cancellation | Bind cancellation to the exact active execution. An unconfirmed stop leaves the execution eligible for reconciliation. | Docker retained execution checks its Engine identity. AX checks the saved execution and checkpoint revision. |
| Reap terminal resources | Check that the exact execution has stopped before releasing its reservations and workspace. Verify teardown separately from the task's final status. | Docker reaps retained receipts under the recorded identity. AX claims cleanup separately before releasing reservations or retiring the browser publisher. |

The Worker owns the task and merge request lifecycle checks for a retained Docker workspace. The Docker task runtime prepares its container, confirms the mounts of a running container, dispatches the agent, and stops the workspace when the Worker authorizes teardown. It also applies retained review receipts under the current claim and releases receipts that match the terminal task.

`SessionManager` uses the interactive session port to attach to a runtime-owned process. The port exposes observed terminal geometry and lets the server detach its local observer while the runtime keeps the session available for reconnection.

### Interpreting capability and execution results

- **Supported, degraded, or rejected** describes admission for the trigger and backend. Check the registered handler and its configuration before allocating a workspace.
- **Unavailable** describes a specific prerequisite the runtime has checked, such as a missing executable when attaching WebTTY or a runtime that confirms it cannot resize. Use the declared fallback when one exists.
- **Pending** describes a known execution or receipt that still needs observation. For a retained Docker review, `pending` means the receipt cannot yet be applied and `fenced` means the current claim or identity cannot apply it. AX observes the saved checkpoint, including its revision and output offsets.
- **Unconfirmed** describes an operation that may have taken effect without confirmation. `TaskExecutionUnconfirmedError` tells the Worker to reconcile the original execution. Docker leaves an uncertain retained execution running in task state for reconciliation. AX uses its checkpoint and bounded recovery policy, with terminal cleanup tracked separately. These differences affect when callers can declare completion or release resources.

Keep verification scoped to the entry point exercised. A successful checkout and process launch establish only those steps. Verify queue admission, GitLab writeback, user-visible behavior and teardown together to establish an ordinary workflow on either backend.

## Startup and recovery

`apps/server/src/index.ts` assembles the components and runs the steps from `startup-steps.ts` before the HTTP server starts. Startup re-enqueues eligible pending tasks and abandoned claims. AX sessions and executions keep remote identity in durable records and have separate cleanup and reconciliation. See [AX runtime](./ax-runtime).

Review view and project profile live under `apps/server/src/modules/`. The composition root wires their ports and settings. Follow the registered module routes when changing review behavior.
