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
| Run an agent | Use the recorded backend and exact execution identity when recovering a launch. A missing response leaves the outcome unconfirmed. Report only the result that belongs to the current owner and revision. | Docker retained execution can recover through its Engine exec identity and stored receipt. AX observes the saved Guest execution and durable exit receipt. |
| Attach a terminal | Check the session owner and task access on attach and reconnect. A closed transport only proves the observer disconnected. Use an acknowledged size where resize is available. | AX supports recovery from saved output offsets with a matching execution. Resize also depends on the native PTY binding. A fixed attachment can be available when live resizing is unavailable. |
| Cancel or remove the workspace | Stop or recover the owning execution before releasing its reservations and workspace. Verify teardown separately from the task's final status. | Docker cleans up its containers and mounts. AX releases the corresponding remote process or sandbox under its own claim. |

Keep verification scoped to the entry point exercised. A successful checkout and process launch establish only those steps. Verify queue admission, GitLab writeback, user-visible behavior and teardown together to establish an ordinary workflow on either backend.

## Startup and recovery

`apps/server/src/index.ts` assembles the components and runs the steps from `startup-steps.ts` before the HTTP server starts. Startup re-enqueues eligible pending tasks and abandoned claims. AX sessions and executions keep remote identity in durable records and have separate cleanup and reconciliation. See [AX runtime](./ax-runtime).

Review view and project profile live under `apps/server/src/modules/`. The composition root wires their ports and settings. Follow the registered module routes when changing review behavior.
