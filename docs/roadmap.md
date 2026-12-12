# Public roadmap

[GitHub Issues](https://github.com/linghaoSu/dev-agent/issues) records plans,
acceptance criteria, and verification results. The
[GitHub Projects board](https://github.com/users/linghaoSu/projects/4) shows the
current status of each stage. Link implementation pull requests to their tracking
issue so it carries the change and its verification history.

## Available in source

- Docker Compose deployment with PostgreSQL, Redis, a web console, and
  separately launched task containers.
- GitLab project onboarding, MR review and review views, and plan approval for
  supported tasks. The CLI can follow task output with GitLab authorization.
- Codex and OpenCode in the standard runner. Substrate images, Plannotator and Claude
  Code have separate deployment requirements.

## Stage tracking issues

- [Historical Phase 2 · AX feature parity](https://github.com/linghaoSu/dev-agent/issues/6)
- [Phase 3 · Runtime interfaces](https://github.com/linghaoSu/dev-agent/issues/7)
- [Phase 4 · Console redesign](https://github.com/linghaoSu/dev-agent/issues/8)

## Next verification milestones

| Milestone | Acceptance criteria |
| --- | --- |
| Reproduce a fresh Docker deployment | An operator follows the public guide on a clean Linux amd64 host, migrates a fresh database, and verifies OAuth sign-in, secret-validated webhook delivery, one completed review, and its report on a disposable GitLab MR. |
| Verify the first installable GitHub release | A tagged source commit produces a manifest with immutable image references. An operator pulls those exact references and verifies the same deployment checks plus CLI download and authorization. |
| Verify native Substrate workflows | Check the [runtime prerequisites](./development/runtime), project and template selection, signed results, session recovery and cleanup separately for each enabled workflow. |

GitHub pull request ingestion and GitHub user sign-in are outside the current
integration. These milestones describe acceptance work; dates and availability
depend on the evidence from each run.
