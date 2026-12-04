# End-to-end verification

End-to-end scenarios under `tests/e2e/` exercise GitLab events, task storage, an isolated runner, and write-back. The synthetic Codex fixture makes trigger and lifecycle behavior reproducible. The [companion repository](https://github.com/linghaoSu/dev-agent-e2e) also has a hosted release-image verification workflow.

## Add an isolated scenario

- Use a fresh synthetic merge request or issue for a scenario that needs independent state. Reusing a closed MR can suppress follow-up tasks.
- Snapshot existing task IDs before the triggering operation. Match a new task by identity and trigger. GitLab, server, and runner timestamps can come from different clocks.
- Wait for a positive signal before asserting non-occurrence. For example, wait for the expected status response before checking that no duplicate task was created.
- Use the actor that corresponds to the documented trigger. A user comment and a bot assignment produce different eligibility checks.
- Keep `.e2e.ts` cases in the suite's file and tag selection. Use the shared task timeout budget so a failure retains its diagnostic context.

## Release-image evidence

The companion verification workflow can take a release tag and full source SHA. Check that the image smoke job actually ran and used the published manifest. Ordinary fixture or UI jobs exercise a different surface.
