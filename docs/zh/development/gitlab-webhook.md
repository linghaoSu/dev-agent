# GitLab Webhook 契约

`POST /gitlab/webhook` 接收合并请求、议题、评论和流水线事件。如果部署配置了 `GITLAB_WEBHOOK_SECRET`，请求须携带匹配的 `X-Gitlab-Token`。令牌不匹配时返回 HTTP 401 和 `Invalid GitLab webhook token`。可触发事件的载荷格式错误时返回 HTTP 400。

## 分发

| 事件 | 代码入口 |
| --- | --- |
| 合并请求指派审查人或更新 Head | `apps/server/src/http/merge-request-review.ts` |
| 合并请求的规划或实施命令 | `apps/server/src/http/merge-request-plan.ts` |
| 修复跟进或流水线失败 | `apps/server/src/http/merge-request-auto-fix.ts` |
| 议题规划和指派 | `apps/server/src/http/issue-plan.ts` |
| 斜杠命令与会话上下文 | `apps/server/src/http/gitlab-webhook.ts`、`slash-commands.ts` |

`packages/gitlab/src/webhook.ts` 定义事件判断和载荷归一化。事件种类、操作者、项目设置、当前 Head 和生命周期都会影响分发。写入命令还会检查操作者在项目中的权限。重复事件或触发条件不足时，服务可以接收事件而不创建任务。

## 排查

先确认 GitLab 送达的是预期事件，响应反映了预期的分发结果。如未创建任务，检查机器人身份、权限、触发设置、生命周期和 Head。已有任务时，用任务 ID 查 Worker 和回报日志。为事件字段增加回归用例时，附最小合成载荷。
