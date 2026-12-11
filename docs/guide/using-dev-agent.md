# Use Dev Agent

Use a GitLab account with access to the project. The browser console shows task
status, review results, and available session controls. Send slash commands as
GitLab comments from your own account.

## Review a merge request

- Post `/review` to queue a review. Add a short instruction after the command
  to focus it, for example `/review Focus on retry behavior`.
- With the default reviewer trigger, assigning the bot as MR reviewer can
  also queue a review. Use one trigger for the first smoke test.
- Follow the status comment and open the review view from the report when one
  is available. It shows the reviewed diff and findings. The amount of hover
  and source information depends on the language, installed dependencies, and
  which revision the task analyzed.

If the status comment says AX confirmed a worker startup failure, the review did
not start. Check the task log and ask the operator to check worker startup before
requesting another review.

## Request and approve a change

Post `/fix <request>` on a merge request to request a fix plan. Use
`/plan status` to check its state, `/plan revise <feedback>` to ask for a
revision, and `/plan approve` to start implementation when the plan is ready.
An approved implementation can write to the source branch. The explicit
`/fix --no-plan <request>` command bypasses plan approval for eligible writers.
Use `/help` in GitLab to check the available commands and permissions for the
current context.

The browser console has built-in plan approval. Inline annotation in
Plannotator needs an [operator-built server image](../operations/deploy.md).

## Use the console {#console}

Sign in to your instance with GitLab. Expand a merge request or issue in the task
queue to see its runs, logs, and reports. If the task exposes a review view,
you can compare it with another retained review. Open the terminal from the task
when its runtime supports a session and your account has access.

## Common commands {#commands}

| Command | Use it to |
| --- | --- |
| `/review` | Request a review of the merge request. |
| `/fix` or `/batch` | Request a fix or a group of changes. |
| `/plan status`, `/plan revise`, `/plan approve` | Inspect a plan, send feedback, or approve implementation. |
| `/cancel` | Close the current MR lifecycle, cancel the generation’s active tasks, and close its sessions. Use the console to cancel a single task. |
| `/help` | See the commands available in the GitLab context. |

For operations such as a session or rebase, verify that the selected runtime supports the command.

## Watch a task from the command line

Use the CLI download from your own deployment when it includes the CLI build.
With a task ID from the console, run:

```bash
ci-agent attach <task-id> --server https://agent.example.com
```

Approve the browser code with GitLab when prompted. Attach without a session
token watches output. On a deployment with task control enabled, `ci-agent
connect` can separately request control when you first enter text. Follow the
CLI's `--help` for authorization and disconnect behavior.

## Deployment limits

Start with Docker, Codex, and a disposable GitLab project. The public runner
also includes OpenCode. Claude Code needs
[operator-built agent images](../operations/agent-addons.md). AX needs a separate
cluster and configuration, and deployment-specific features such as browser
tools and annotations have extra requirements.

GitHub is used for development and releases. GitHub pull requests are outside
the application's current GitLab webhook integration.

## User guides

- [Connect a repository](./connect-repository.md)
- [Command reference](./commands.md)
- [Web console](./console.md)
- [Credentials](./credentials.md)
- [Interactive sessions](./session.md)
- [Command-line watching and control](./cli-watch.md)
