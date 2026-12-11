# Substrate model-backed task migration

Native Codex OAuth Tasks use the signed management result path and the server's existing task claim and credential gates. Each task family needs its own admission and completion contract.

| Task family | Scope and remaining dependency |
| --- | --- |
| Direct MR review | Existing signed review result. CI Agent holds the GitLab publication credential and verifies the saved source commit before writeback. |
| Initial `MR_FIX_PLAN` | Explicit `review.allowMrFixPlan` opt-in for the configured direct-MR project with native Codex OAuth. The Actor receives a read-only GitLab credential and returns signed Markdown. CI Agent uses the existing plan archive and status note. The plan remains pending approval. |
| `MR_FIX_PLAN_REVISED` | Pass the originally approved or proposed plan and new maintainer feedback using the existing revision provenance rules. A native session reuse decision needs its own support. |
| Initial `ISSUE_ASSIGNED_PLAN` | Explicit `review.allowIssuePlan` opt-in for the same configured native OAuth project. Pin the default branch and commit under the active task claim and reuse the Issue snapshot and existing unpublished-stale-plan check. The Actor returns signed Markdown. CI Agent publishes the plan and retains the separate approval gate. |
| Issue plan revision | Load the chosen source archive and new annotations through the current revision contract. A task that requests native session continuation requires separate support. |
| MR and Issue implementation | Capture the sandbox's exact workspace changes and replay the existing approval freshness and controlled writeback gates. Server-owned GitLab write credentials remain distinct from read-only Actor checkout credentials. |
| `CI_REBASE` | Bind the source and target branches and heads, then apply the existing rebase attribution and safe publication policy. |
| Review-view comparison explanation | Transfer the existing `compare.json` input and keep evidence verification on its exact newer view commit before settling the existing comparison row. |
