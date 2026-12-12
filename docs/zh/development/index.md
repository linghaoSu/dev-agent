# 开发者手册

先阅读[架构](./architecture)，了解任务如何从 GitLab 进入队列、执行并回报。涉及远程工作区、会话归属或恢复时，查阅 [Docker 与 Substrate](./runtime)。

| 改动范围 | 阅读入口 |
| --- | --- |
| 事件分发、审查触发或斜杠命令 | [GitLab Webhook 契约](./gitlab-webhook) |
| 测试夹具、任务存储、迁移或浏览器行为 | [测试约定](./testing) |
| 跨 GitLab、服务端和 Runner 的流程 | [端到端验证](./e2e-testing) |
| 技能选择和安装 | [技能包](./skills) |
| 代码、界面和回报中的术语 | [术语表](./glossary) |

提交变更前，复现相关流程，完成覆盖本次改动的验证，并在 PR 中说明结果。部署和运维操作见[部署与运维](../operations/deploy)。
