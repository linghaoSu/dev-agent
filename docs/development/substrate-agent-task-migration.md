# Substrate model-backed task migration

Native Codex OAuth Tasks use the signed management result path and the server's existing task claim and credential gates. Each task family needs its own admission and completion contract.

| Task family | Scope and remaining dependency |
| --- | --- |
| Direct MR review | Existing signed review result. CI Agent holds the GitLab publication credential and verifies the saved source commit before writeback. |
| Initial `MR_FIX_PLAN` | Explicit `review.allowMrFixPlan` opt-in for the configured direct-MR project with native Codex OAuth. The Actor receives a read-only GitLab credential and returns signed Markdown. CI Agent uses the existing plan archive and status note. The plan remains pending approval. |
| `MR_FIX_PLAN_REVISED` | With `review.allowMrFixPlan` enabled, hand the same-head, same-generation source archive and maintainer feedback to a new Actor after checking archive identity and SHA-256. An admitted revision with a Session-bound source returns the native context prerequisite error. Explicit `--no-inherit-context` starts a new prompt with the revision feedback. |
| Initial `ISSUE_ASSIGNED_PLAN` | Explicit `review.allowIssuePlan` opt-in for the same configured native OAuth project. Pin the default branch and commit under the active task claim and reuse the Issue snapshot and existing unpublished-stale-plan check. The Actor returns signed Markdown. CI Agent publishes the plan and retains the separate approval gate. |
| `ISSUE_PLAN_REVISED` | With `review.allowIssuePlan` enabled, load the same Issue's pinned source archive through the current revision contract and include new feedback. The new plan still goes through current Issue freshness and approval. Requests for task-history or Session-bound sources return the native context prerequisite error when native Issue planning is enabled. |
| `MR_FIX_PLAN_APPROVED_IMPLEMENTATION` | A separate `review.approvedMrImplementation` opt-in uses the signed Codex, Checkout and Manager image digests for the configured direct MR project. The active approval note, stable GitLab user ID, archived plan SHA-256 and original HEAD must match. The Actor receives a read-only checkout and prepares working-tree changes. CI Agent verifies the signed candidate and publishes exactly once with the approving user’s existing OAuth and source branch lease. |
| MR and Issue implementation | Capture the sandbox's exact workspace changes and replay the existing approval freshness and controlled writeback gates. Server-owned GitLab write credentials remain distinct from read-only Actor checkout credentials. |
| `CI_REBASE` | Bind the source and target branches and heads, then apply the existing rebase attribution and safe publication policy. |
| Review-view comparison explanation | Transfer the existing `compare.json` input and keep evidence verification on its exact newer view commit before settling the existing comparison row. |
