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
also includes OpenCode. Claude Code and Cursor need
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
