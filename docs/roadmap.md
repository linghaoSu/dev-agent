# Public roadmap

[简体中文](zh/roadmap.md)

See the [GitHub Projects board](https://github.com/users/linghaoSu/projects/4)
for the current status of each stage.

## Available in source

- Docker Compose deployment with PostgreSQL, Redis, a web console, and
  separately launched task containers.
- GitLab project onboarding, MR review and review views, and plan approval for
  supported tasks. The CLI can follow task output with GitLab authorization.
- Codex and OpenCode in the standard runner. AX images, Plannotator, Claude
  Code, and Cursor have separate deployment requirements.

## Product work in order

| Focus | What a user or operator should be able to do |
| --- | --- |
| In progress — AX feature parity | Resume a task from pinned commits with its original inputs, ask a read-only question about a merge request, and reopen cached hover results after a restart. Verify each flow on AX against its Docker counterpart. Artifact delivery has a separate scope. |
| Next — runtime interfaces | Run the same task contract against Docker and AX. Keep sandbox-specific behavior within each runtime implementation. |
| Planned — console redesign | Find the tasks belonging to one issue or merge request in a single group, inspect common details before switching tabs, and understand which settings come from the group or project. |

These are implementation goals. The source capabilities listed above describe what is already available.

## Next verification milestones

| Milestone | Acceptance criteria |
| --- | --- |
| Reproduce a fresh Docker deployment | An operator follows the public guide on a clean Linux amd64 host, migrates a fresh database, and verifies OAuth sign-in, secret-validated webhook delivery, one completed review, and its report on a disposable GitLab MR. |
| Verify the first installable GitHub release | A tagged source commit produces a manifest with immutable image references. An operator pulls those exact references and verifies the same deployment checks plus CLI download and authorization. |
| Document the AX operator path | A separate test environment proves authenticated placement, task launch, session input and output, and cleanup using an exact AX image. Record scope and prerequisites separately from the Docker route. |

GitHub pull request ingestion and GitHub user sign-in are outside the current
integration. These milestones describe acceptance work; dates and availability
depend on the evidence from each run.
