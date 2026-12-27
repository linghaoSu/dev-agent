# Console usage date range

The Dev Agent Open Design prototype uses start and end dates in the same place on global and project usage. Both dates count in Asia/Shanghai. Applying a range updates the summary, trend, breakdown, and highest-consuming tasks together. Invalid dates preserve the last applied report. An empty valid range shows an empty state. A project page keeps its selected project when the date range changes.

`GET /api/token-usage` accepts `from` and `to` as `YYYY-MM-DD`, together with the existing optional `projectId`. The range response separates token events by recorded time, task counts by creation time, and success rate by completion time. Daily series omit dates without samples. Costs estimated from known pricing remain distinguishable from unpriced tokens. The existing fixed-period dashboard is the response when the date parameters are absent.

Append `download=json` to download the same report with its current project, date range and top-task limit. With GitLab OAuth enabled, dashboard and download both require Reporter access to each project's immutable ID. The actor breakdown uses a retained task's numeric GitLab actor ID and the current local OAuth account. Deleted local accounts, expired tasks and unverifiable identities go into the unknown bucket. Historical totals remain intact. This does not poll the GitLab directory for remote account changes.
