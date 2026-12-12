# 架构

GitLab 将事件发送给基于 Fastify 的控制面。控制面记录并调度任务，后端在隔离工作区中运行选定的 Agent。独立的回报步骤将结果发送给 GitLab。React 控制台从控制面读取任务和审查状态，也可连接交互会话。

| 组件 | 职责 | 入口 |
| --- | --- | --- |
| HTTP 服务 | 注册 Webhook、API 和会话路由 | `apps/server/src/app.ts`、`apps/server/src/http/` |
| 队列和存储 | 调度任务，保存生命周期、领取与回报状态 | `apps/server/src/task-queue.ts`、`apps/server/src/prisma-store.ts` |
| Worker | 准备任务输入、执行 Agent 并记录结果 | `apps/server/src/worker.ts` |
| GitLab 客户端与回报器 | 读取上下文，写回状态、结果与审批 | `packages/gitlab/`、`apps/server/src/reporter.ts` |
| Runner | 构造 Agent 命令，提供 Docker 适配器与 Substrate 控制客户端 | `packages/runner/` |
| 控制台 | 展示任务分组、审查视图、设置和终端 | `apps/web/` |

## 主流程

1. [Webhook](./gitlab-webhook) 校验事件、判断触发条件，将符合条件的任务入队。
2. Worker 领取任务，准备上下文、Git 版本、技能和凭证。MR 保留工作区与审查用的只读快照各有独立的生命周期。
3. Runner 构造 Agent 调用，由当前后端提供工作区和执行环境。
4. 任务记录执行输出和状态。回报有自己的重试状态，可以在 Agent 执行结束后继续投递。
5. 控制台读取任务及审查数据。交互终端有独立的认证和连接生命周期。

## 运行时契约

先核对触发规则和模块处理器，再沿 `worker.ts` 查看实际调度路径与已保存的执行标识。[运行时指南](./runtime)列出可选能力及各阶段的验证依据。

| 操作 | Docker | Substrate |
| --- | --- | --- |
| 准备 | 核对本次任务的宿主机检出目录与挂载。 | 选择 ActorTemplate，固定仓库提交与 Actor 身份。 |
| 恢复 | 匹配保留容器、Engine exec 和退出回执。 | 匹配运行 ID 与 Actor UID，再核对任务领取权和已签名的审查结果。 |
| 取消或释放 | 确认原执行停止后再释放工作区。 | 验证已记录的 Actor 身份与清理结果。挂起的 Actor 仍可供复用。 |

保留 Docker 工作区的任务领取权与合并请求生命周期仍由 Worker 核对。Docker 任务运行时负责准备容器、核对运行中容器的挂载、启动 Agent，以及在 Worker 确认可以回收时停止工作区。

`SessionManager` 通过交互会话端口连接由运行时持有的进程。端口提供已确认的终端尺寸，并允许服务端断开本地连接，由运行时保留会话供后续重连。

### 如何解释能力和执行结果

- **支持、降级或拒绝**说明当前触发类型在所选后端能否执行。分配工作区前，先检查已注册的任务处理器及其配置。
- **不可用**表示运行时已核实某项前置条件不满足，例如连接 WebTTY 时发现可执行文件缺失，或运行时明确无法调整终端尺寸。如果已有降级路径，按该路径处理。
- **待完成**表示还需观察已知执行或等待回执。Docker 保留评审的 `pending` 表示回执暂不可应用，`fenced` 表示当前领取权或执行标识无权应用回执。
- **结果未确认**表示操作可能已经生效，但缺少确认。`TaskExecutionUnconfirmedError` 提醒 Worker 对账原执行。Docker 在任务状态中保留执行结果未确认的任务，供后续对账。

验收结论应对应实际运行的入口。检出和启动成功只证明这两个步骤。验收某个后端的普通任务时，同时核对队列接收、GitLab 回写、用户可见结果及资源回收。

## 启动与恢复

`apps/server/src/index.ts` 组装组件，执行 `startup-steps.ts` 的对账步骤，再启动 HTTP 服务。启动会重新入队符合条件的待处理任务和失去领取者的任务。Substrate 记录 Actor UID 和运行 ID，供启动对账和定期清理识别原工作负载。

审查视图和项目画像位于 `apps/server/src/modules/`。组合入口负责接线模块端口和设置。修改审查行为时，查阅该模块注册的路由。
