# Substrate model-backed task migration

Native Codex OAuth Tasks use the signed management result path and the server's existing task claim and credential gates. Each task family needs its own admission and completion contract.

| Task family | Scope and remaining dependency |
| --- | --- |
| Direct MR review | Existing signed review result. CI Agent holds the GitLab publication credential and verifies the saved source commit before writeback. |
| Initial `MR_FIX_PLAN` | Explicit `review.allowMrFixPlan` opt-in for the configured direct-MR project with native Codex OAuth. The Actor receives a read-only GitLab credential and returns signed Markdown. CI Agent uses the existing plan archive and status note. The plan remains pending approval. |
| `MR_FIX_PLAN_REVISED` | With `review.allowMrFixPlan` enabled, hand the same-head, same-generation source archive and maintainer feedback to a new Actor after checking archive identity and SHA-256. Session-bound revisions and other supported legacy sources retain their current route. Explicit `--no-inherit-context` starts a new prompt with the revision feedback. |
| Initial `ISSUE_ASSIGNED_PLAN` | Explicit `review.allowIssuePlan` opt-in for the same configured native OAuth project. Pin the default branch and commit under the active task claim and reuse the Issue snapshot and existing unpublished-stale-plan check. The Actor returns signed Markdown. CI Agent publishes the plan and retains the separate approval gate. |
| `ISSUE_PLAN_REVISED` | With `review.allowIssuePlan` enabled, load the same Issue's pinned source archive through the current revision contract and include new feedback. The new plan still goes through current Issue freshness and approval. Existing task-history or session-bound requests retain their current route. |
| Approved MR implementation | With `review.allowApprovedMrImplementation` and candidate-capable images, use the fixed approved archive, the direct MR source head and its original approver. The Actor exports a candidate tree. The server creates the final attributed commit under the original approval and branch lease. |
| Approved Issue implementation | Still needs exact default-branch inputs, the approved archive, candidate tree publication on the server-owned Issue branch and recovery of the existing Draft MR workflow. |
| `CI_REBASE` | Explicit `review.allowRebase` for direct same-project MRs with both frozen heads, native OAuth and candidate-capable images. The Actor makes a local candidate; CI Agent verifies signed Git objects and applies the existing authorized, leased publication. Forks or requests that need prior session context keep their existing route. |
| Review-view comparison explanation | Transfer the existing `compare.json` input and keep evidence verification on its exact newer view commit before settling the existing comparison row. |
