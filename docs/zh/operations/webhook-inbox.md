# Webhook 投递与延迟处理

在 GitLab 的 Webhook 投递记录中查看事件、HTTP 状态码和响应正文。

| 响应 | 含义 |
| --- | --- |
| HTTP 401 | 请求令牌与已配置的 Webhook 令牌不匹配。 |
| HTTP 400 | 可触发的事件载荷校验失败。查看返回的原因。 |
| HTTP 202，包含 `deferred_transaction_conflict` | 持续的写入冲突导致事件延后处理。用返回的 `inboxId` 查找回放记录。 |

延迟事件可能稍后才创建任务。若 MR 已推进到更新的 Head，回放可能丢弃过时事件。手动重发前核对收件箱 ID、任务历史和当前 Head。支持的事件和分发入口见 [GitLab Webhook 契约](../development/gitlab-webhook)。
