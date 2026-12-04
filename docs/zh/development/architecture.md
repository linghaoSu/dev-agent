# 架构

GitLab 将事件发送给基于 Fastify 的控制面。控制面记录并调度任务，后端在隔离工作区中运行选定的 Agent。独立的回报步骤将结果发送给 GitLab。React 控制台从控制面读取任务和审查状态，也可连接交互会话。

| 组件 | 职责 | 入口 |
| --- | --- | --- |
| HTTP 服务 | 注册 Webhook、API 和会话路由 | `apps/server/src/app.ts`、`apps/server/src/http/` |
| 队列和存储 | 调度任务，保存生命周期、领取与回报状态 | `apps/server/src/task-queue.ts`、`apps/server/src/prisma-store.ts` |
| Worker | 准备任务输入、执行 Agent 并记录结果 | `apps/server/src/worker.ts` |
| GitLab 客户端与回报器 | 读取上下文，写回状态、结果与审批 | `packages/gitlab/`、`apps/server/src/reporter.ts` |
| Runner | 构造 Agent 命令，通过 Docker 或 AX 执行 | `packages/runner/` |
| 控制台 | 展示任务分组、审查视图、设置和终端 | `apps/web/` |

## 主流程

1. [Webhook](./gitlab-webhook) 校验事件、判断触发条件，将符合条件的任务入队。
2. Worker 领取任务，准备上下文、Git 版本、技能和凭证。MR 保留工作区与审查用的只读快照各有独立的生命周期。
3. Runner 构造 Agent 调用，由当前后端提供工作区和执行环境。
4. 任务记录执行输出和状态。回报有自己的重试状态，可以在 Agent 执行结束后继续投递。
5. 控制台读取任务及审查数据。交互终端有独立的认证和连接生命周期。

## 启动与恢复

`apps/server/src/index.ts` 组装组件，执行 `startup-steps.ts` 的对账步骤，再启动 HTTP 服务。启动会重新入队符合条件的待处理任务和失去领取者的任务。AX 在持久记录中保存远端执行及会话标识，并单独对账和清理。见 [AX 运行时](./ax-runtime)。

审查视图和项目画像位于 `apps/server/src/modules/`。组合入口负责接线模块端口和设置。修改审查行为时，查阅该模块注册的路由。
