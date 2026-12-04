# Webhook deliveries and deferred processing

Use GitLab's webhook delivery record to inspect the request event, response code, and reply body.

| Response | Meaning |
| --- | --- |
| HTTP 401 | The configured webhook token did not match. |
| HTTP 400 | The actionable event payload could not be validated. Check the returned reason. |
| HTTP 202 with `deferred_transaction_conflict` | A persistent write conflict deferred the event. Save the returned `inboxId` and look for replay. |

A deferred event may create its task later. Replay can also drop a stale MR event when a newer head already supersedes it. Correlate the inbox ID, task history and current head before manually resending. For the accepted event types and dispatch paths, see [GitLab webhook contract](../development/gitlab-webhook).
