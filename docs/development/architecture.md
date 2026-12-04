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

## Startup and recovery

`apps/server/src/index.ts` assembles the components and runs the steps from `startup-steps.ts` before the HTTP server starts. Startup re-enqueues eligible pending tasks and abandoned claims. AX sessions and executions keep remote identity in durable records and have separate cleanup and reconciliation. See [AX runtime](./ax-runtime).

Review view and project profile live under `apps/server/src/modules/`. The composition root wires their ports and settings. Follow the registered module routes when changing review behavior.
