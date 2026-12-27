# Console usage date range

The Dev Agent Open Design prototype uses start and end dates in the same place on global and project usage. Both dates count in Asia/Shanghai. Applying a range updates the summary, trend, breakdown, and highest-consuming tasks together. Invalid dates preserve the last applied report. An empty valid range shows an empty state. A project page keeps its selected project when the date range changes.

`GET /api/token-usage` accepts `from` and `to` as `YYYY-MM-DD`, together with the existing optional `projectId`. The range response separates token events by recorded time, task counts by creation time, and success rate by completion time. Daily series omit dates without samples. Costs estimated from known pricing remain distinguishable from unpriced tokens. The existing fixed-period dashboard is the response when the date parameters are absent.

Append `download=json` to download the same report with its current project, date range and top-task limit. With GitLab OAuth enabled, dashboard and download both require Reporter access to each project's immutable ID. The actor breakdown uses a retained task's numeric GitLab actor ID and the current local OAuth account. Deleted local accounts, expired tasks and unverifiable identities go into the unknown bucket. Historical totals remain intact. This does not poll the GitLab directory for remote account changes.

## Model request evidence

Use `usageTaskRef` on the task detail or `taskRef` on a retained top task with `GET /api/token-usage/tasks/:taskRef?taskId=:taskId`. The endpoint loads one task by ID and checks its reference and current project read permission. A missing, private or inaccessible task returns 404. The response contains no upstream IDs, user identities, model input, output or error text.

The scope is retained, authenticated Codex Responses gateway attempts, including terminal sessions. A task token and a Substrate Actor identify the two gateways. Only execution receipts identify the actual backend. Other models, requests refused before forwarding and expired evidence are outside this count. An absent count or duration is `null`. Queue occupancy follows the running task state. A runner receipt confirms an observed exit or verified Actor result. It cannot attest to physical workspace deletion.

* `processed` carries a verified token total. A complete terminal snapshot wins over intermediate usage. On cancellation the last complete typed SSE snapshot survives.
* `rejected` records an upstream HTTP 4xx. `usage_missing` means the upstream returned success without verifiable usage. Transport and server failures are `unconfirmed`. All three have a null token total.
* A validated response ID counts once per task. Without one, each outbound attempt gets its own opaque ID. Replaying the same receipt is idempotent. A retry with a new response ID counts separately.

These receipts use existing audit retention. Their totals are evidence for individual attempts and are never added a second time to the dashboard's token ledger.
