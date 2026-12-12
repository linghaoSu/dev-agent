# Developer handbook

Start with [Architecture](./architecture) to trace a task from GitLab through execution and reporting. Read [Docker and Substrate](./runtime) when a change affects remote workspaces, session ownership, or recovery.

| If you are changing | Read |
| --- | --- |
| Event dispatch, review triggers, or slash commands | [GitLab webhook contract](./gitlab-webhook) |
| Test fixtures, task stores, migrations, or browser behavior | [Testing conventions](./testing) |
| A workflow that crosses GitLab, the server, and a runner | [End-to-end verification](./e2e-testing) |
| How skills are selected and installed | [Skill packages](./skills) |
| Terminology in code, UI, and reports | [Glossary](./glossary) |

Before submitting a change, reproduce the relevant workflow, run the verification that covers your changes, and include the results with the pull request. For deployment and operator instructions, see [Deployment](../operations/deploy).
