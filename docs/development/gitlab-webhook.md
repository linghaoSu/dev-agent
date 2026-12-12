# GitLab webhook contract

`POST /gitlab/webhook` receives merge request, issue, note, and pipeline events. If the deployment defines `GITLAB_WEBHOOK_SECRET`, requests must supply the matching `X-Gitlab-Token`. A mismatched token returns HTTP 401 with `Invalid GitLab webhook token`. A malformed actionable payload returns HTTP 400.

## Dispatch

| Event | Where to start |
| --- | --- |
| Merge request review assignment or an updated head | `apps/server/src/http/merge-request-review.ts` |
| Merge request plan or implementation command | `apps/server/src/http/merge-request-plan.ts` |
| Fix follow-up or failed pipeline | `apps/server/src/http/merge-request-auto-fix.ts` |
| Issue planning and assignment | `apps/server/src/http/issue-plan.ts` |
| Slash command routing and session context | `apps/server/src/http/gitlab-webhook.ts` and `slash-commands.ts` |

Event predicates and payload normalization live in `packages/gitlab/src/webhook.ts`. The event type, actor, project settings, current head, and lifecycle affect the dispatch decision. Write commands also check the caller's project access. A response can acknowledge an event without creating a task, for example when the event is a duplicate or lacks an eligible trigger.

An ordinary Docker `/ask` uses the project, merge request, and GitLab note ID to identify the original task across redeliveries. That ID is accepted only from an authenticated webhook or a matching GitLab note read. An unverifiable delivery for a known note returns `ask_skipped` with `ask_note_unverified` and no task ID. An unverified delivery for a fresh note follows the ordinary admission path without reserving a task by note ID. Existing tasks created before note-based deduplication keep their original keys.

For native `SLASH_REVIEW`, an explicit `--agent` is compatible with commit verification when `providerRequest` contains only `agent` and it matches the agent under evaluation. Check this scope both before and after launch preflight. A matching agent still requires a verified MR head. A different agent or additional request fields remain outside this exception.

## Troubleshooting

Check that GitLab delivered the expected event and that the response shows the intended dispatch. If no task was created, check bot identity, authorization, trigger settings, lifecycle and head. If a task exists, use its task ID to find the worker and report logs. Include a minimal synthetic payload with regressions involving event fields.
