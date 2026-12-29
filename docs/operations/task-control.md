# Operate tasks and sessions

When a task fails, read its current stage, target revision, log, and status or report in the console. Compare the task with the current GitLab head before rerunning it.

| Observation | What to check |
| --- | --- |
| No task appeared | GitLab delivery, trigger, actor, project settings, and [webhook response](./webhook-inbox) |
| Credential blocked | [Authentication and credentials](./auth), then the effective binding for this task |
| Preparing or running for longer than expected | Workspace ownership, active execution, and backend health |
| Result exists but GitLab did not receive it | Report state and the bot account's project access |
| Terminal cannot attach | Current login, whether the session is still open, and whether the runtime is ready |

Use the console's **Rerun** action where available. Confirm the new task ID and current head. If an implementation stopped after producing a plan or draft, inspect those artifacts before retrying. For an interactive terminal, check whether reconnect is possible before opening a replacement session.

## Waiting for a Docker workspace

If an approved MR implementation fails or is cancelled before its exit is confirmed, later reviews of the same MR can wait for the workspace. At startup and every minute, the server checks the writer's claim. Once the claim has lapsed, it verifies the saved stop record or queries the original Docker Engine for proof of exit. Queued tasks retry automatically after release.

Older attempts may lack an Engine ID. If the original container was removed, the server also checks for a local replacement with the same name and workspace mount. If Docker is unavailable or evidence is incomplete, the lock stays in place. Check the original task, full container ID, workspace mount and uncommitted changes. Cleanup does not stop containers or rerun the implementation.

## Docker review recovery

For eligible Codex reviews routed through Copilot, the server saves a private, redacted receipt for the exact Docker execution. After a restart, it can recover the saved result and retry report delivery without rerunning the agent. Keep `WORKSPACE_ROOT` on the persistent server mount, owned by the server process and unwritable by its group or other users. The Docker CLI and the local Unix socket must point to the same Engine. When either prerequisite is missing, startup logs that receipt recovery is unavailable and Docker tasks continue on the existing execution path.
