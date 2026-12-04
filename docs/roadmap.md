# Public roadmap

[简体中文](zh/roadmap.md)

## Available in source

- Docker Compose deployment with PostgreSQL, Redis, a web console, and
  separately launched task containers.
- GitLab project onboarding, MR review and review views, and plan approval for
  supported tasks. The CLI can follow task output with GitLab authorization.
- Codex and OpenCode in the standard runner. AX images, Plannotator, Claude
  Code, and Cursor have separate deployment requirements.

## Next verification milestones

| Milestone | Acceptance criteria |
| --- | --- |
| Reproduce a fresh Docker deployment | An operator follows the public guide on a clean Linux amd64 host, migrates a fresh database, and verifies OAuth sign-in, secret-validated webhook delivery, one completed review, and its report on a disposable GitLab MR. |
| Verify the first installable GitHub release | A tagged source commit produces a manifest with immutable image references. An operator pulls those exact references and verifies the same deployment checks plus CLI download and authorization. |
| Document the AX operator path | A separate test environment proves authenticated placement, task launch, session input and output, and cleanup using an exact AX image. Record scope and prerequisites separately from the Docker route. |

GitHub pull request ingestion and GitHub user sign-in are outside the current
integration. These milestones describe acceptance work; dates and availability
depend on the evidence from each run.
