# 测试约定

提交变更前，验证受影响的行为。先运行最贴近改动的回归用例，改动共享契约、执行后端或持久数据时，再覆盖调用链各环节。在 PR 中说明验证结果及所需环境。

| 层级 | 验证范围 |
| --- | --- |
| 单元 | 事件判断、命令解析、凭证解析和数据转换 |
| 存储契约 | 内存和 PostgreSQL 实现对调用方提供一致的行为 |
| 数据库集成 | 事务、分页、迁移和中断后的状态 |
| 浏览器 | Chromium 中实际的 DOM、输入、尺寸变化和导航 |
| 执行集成 | 用合成 Runner 输入检查任务启动、失败、中断和恢复 |
| 端到端 | GitLab 事件、服务端队列、隔离执行及结果回报 |

Vitest 用例位于 `tests/`。使用合成项目、任务和 Agent 响应，便于重复验证。数据库结构改动应覆盖全新数据库和已有早期迁移的数据库。运行时恢复应观察最终任务和远端标识，也要覆盖失败路径。夹具约定见[端到端验证](./e2e-testing)。

## 测量合成高峰

在同一提交的 **Compare project queue and resource limits** 与 **Verify Substrate Playwright browser** 作业中分别下载 `docker-pressure.json` 和 `substrate-pressure.json`。两端都先单测浏览器读取、17 份合成 TypeScript 文件的冷索引、本机回环的模拟模型流式响应，再将混合操作并发从 1 提到 2 和 3，最后降回 1。全程不访问模型供应商或实际项目。每批记录分发等待、从到达到首响应的耗时、处理时间、失败率与排空时间。浏览器和索引以结果核对通过为响应。Worker 与 PostgreSQL 的排队恢复另见 `mixed.json`。

Docker 起始配置为 1 个 CPU 和 1 GiB，核对容器限制，记录内存采样、容器整个生命周期的峰值、CPU 使用和限流时间、剩余内存。Substrate 使用浏览器模板限定的单个 gVisor Actor。各进程常驻内存相加可能重复计算共享页，Worker 所在控制组的剩余资源仍未测。各端分别与自己的基线对照。

只有演练通过、峰值可测且清理成功时，才建议在隔离环境从单路开始。`firstMiss` 标出首次出现结果错误、请求失败、处理超过 30 秒或观测到内存不足导致进程被杀的档位。空值表示所测档位均未触发。未达标时停止加压。证据不足、未完成清理或下一次正常请求失败时保留当前配置。高档位出现退化时回到已验证的单路基线。演练不调整线上参数，也无法确定真实模型吞吐量。

Docker 峰后检查的结果见 `post-peak.json`。作业用内存会话存储连接真实终端进程，核对原用户重连同一进程、其他用户被拒。等满缩短后的 15 秒窗口，再核对两个容器均已移除、进程和会话已关闭、临时令牌已失效且临时索引无残留。默认两小时窗口、持久缓存回收及原生终端重连仍需单独验证。

## Docker 与 Substrate 一致性验收

改动任务功能时，在两个后端使用相同输入和预期结果。核对任务记录中的实际执行环境和提交。流水线成功不足以证明任务在哪个后端执行。保留各自的凭据、网络与工作区隔离。

任务结束后，用项目 Reporter 权限请求 `GET /api/tasks/:taskId?expectedBackend=docker` 或 `?expectedBackend=substrate`，核对 `task.id`、`task.headSha`、`task.execution.backend` 和脱敏运行标识 `task.execution.runId`。遇到 HTTP 409、缺少运行标识或实际后端不符时停止验收。HTTP 200 只代表后端核验通过，还要检查任务状态和发布结果。

Docker 根据本次 Worker 认领期间的进程退出结果或已恢复的回执摘要记录运行。Substrate 将校验后的回执与同一任务、运行和提交对应的 Actor 身份核对。省略查询参数时，缺少证据的任务显示 `unknown`，两端都有回执时显示 `mixed`。失败时查看 `task.execution.failure.stage`，其中 `checkout` 表示检出，`runner-start` 表示启动，`model` 表示调用模型。`category` 和可选的 `exitCode` 保留已知类别及退出码，不含模型返回原文。普通 Substrate 评审可能只提供 `model`，审查视图还可区分模型权限和可用性问题。

| 步骤 | 两边需核对的证据 |
| --- | --- |
| 计划 | 输入相同的合成 Issue，生成计划期间仓库内容保持不变。 |
| 审查 | 两个 Draft MR 的样例文件字节相同，都在同一变更行指出可复现的问题。 |
| 修复 | 仅在各自的源分支提交指定变更，核对新提交和作业结果。 |
| 复测 | 对新提交再次审查，核对原问题已消失且行为符合预期。 |
| 浏览器 | 记录浏览器、入口、实测值和证据。区分实际应用预览与单文件隔离回放。仅执行脚本时，浏览器验收仍待完成。 |

例如，在页面上并排展示 2 与 3 的合计和刷新次数。先用刷新次数作为求和初值以复现错误。改为从零开始求和后，次数从 0 递增到 3，合计应始终为 5。样例和两条目标分支都与发布隔离。经授权在实际环境演练时，保留 Draft 状态，私有证据留在对应任务中。单独列出不支持的步骤、意外切换后端或证据缺失的情况。

### 按入口核对调用证据

在 GitHub Actions 中让已启用的两端分别处理同一合成样例。以上面的计数器为例，固定样例版本、操作者角色和响应。GitLab 评论通过 `GET /api/projects/:projectId/gitlab-notes/:noteId` 核对处理决定、任务与状态评论。重投同一事件，确认没有重复建任务或发布。其他事件按触发类型和新增任务 ID 关联。只有启动执行器的步骤才核对前述执行证据。

下列测试名省略 `tests/` 路径和 `.test.ts` 后缀。用 `trigger-traits` 核对任务分类，用 `task-create-launch-gate` 核对准入。记录所选作业中实际运行的用例。

| 入口 | 已配置路由应核对的结果 | 测试名 |
| --- | --- | --- |
| MR 指派、`/review`、新提交、控制台重试 | 核对提交和变更行。比较首轮与同版本重试的语言指令次数及工具数。独立新请求读取当前设置。 | `webhook-async-prepare`、`worker-preparation`、`operator-review-rerun` |
| `/fix`、`/batch`、符合条件的讨论回复或失败流水线 | 追溯到待批 MR 计划，批准前源分支不变。另测经授权的 MR `--no-plan`。 | `webhook-async-prepare`、`substrate-review-dispatch` |
| Issue 指派与标签 | 分别检查指派提示、`kind/bug` 计划和 `copilot/planned` 实施。 | `webhook-async-prepare`、`substrate-review-dispatch` |
| MR 或 Issue 的 `/plan revise` 和 `/plan approve` | 核对最新计划哈希、批准人及唯一提交或 Draft MR。拒绝过期审批。 | `webhook-async-prepare`、`worker`、`substrate-review-dispatch` |
| `/ci-commits` 和 `/ci-rebase` | 核对提交数、文件树和远端分支。源提交变化时拒绝发布。 | `worker`、Docker 工作流 `docker-issue-plan.yml` |
| MR 公开 `/ask` | Docker 核对评论和活跃会话所用助手。Substrate 可按用户、凭据、评审和版本关联已发布回答。仅凭讨论串编号不能选取上轮回答。 | `webhook-async-prepare`、`substrate-public-mr-question`、`public-mr-ask-evidence` |
| 私有问答与追问 | 指定同一父问题，比较模型收到的指令次数和跨文件上下文。核对默认私有、共享只读和收回共享后的访问权限。 | `prisma-store.integration`、`review-view-question-service` |
| `/session open`、`url`、重连与 `close` | 核对归属、原终端及关闭后的清理。仅收到链接无法证明进程已启动。 | `session-manager`、`session-pty-startup`、`auth-boundary` |
| 审查视图、版本说明、悬浮查询 | 核对保存的版本和文件。分别验证悬浮查询和模型生成。 | `review-view-task`、`review-view-compare-api`、`review-view-hover` |
| Playwright | 核对允许来源、截图、录像和清理。浏览器关闭时工具数和使用指引数均为零。 | 工作流 `docker-playwright-task.yml` 和 `substrate-playwright.yml`、`worker-preparation` |
| 画像采集、依赖扫描、变更通知 | 核对项目版本和产物。清单扫描可直接读取 GitLab，无需启动沙箱。 | `profile-harvest-worker`、`dependency-scan-lane`、`profile-change-notice` |
| `/help`、`/plan status`、`/clear-context` 和 `/cancel` | 核对响应或状态变化，确认没有发起新推理。 | `commands`、`webhook-async-prepare` |

旧 Selenium 驱动的检查各有用途。`runner-image` 检查镜像定义，`docker-runner-container-launch` 识别继承的旧环境变量，`runner` 检查容器重建，`prompts` 检查工具指引。删减样例前，先找出覆盖相同入口、后端、失败原因和可观察结果的替代用例。

跳过和不支持的路径分别记录。使用 GitLab、模型或 Actor 替身时，对应的真实发布、部署环境推理和集群清理仍待验证。对照记录只保留脱敏引用、类别和计数。

### 核对多人触发的任务通知（FS-01）

**合成用例已验证发起人和任务状态。** [PostgreSQL 并发用例](https://github.com/linghaoSu/dev-agent/actions/runs/52736713961/job/163219995764)按项目和提交区分已验证的 `/review` 评论。在[双端队列用例](https://github.com/linghaoSu/dev-agent/actions/runs/52737235673/job/163221290995)中，按 `concurrentReview.taskId` 匹配同一份结果的 `timings[].id`。Docker 和 Substrate 各有一个 Redis 等待项，发起人为 22、23，原任务归属仍为 22。两端任务从 `PENDING` 进入 `RUNNING`，完成后重投仍为 `COMPLETED`。另一项目中，7 和 8 共用的审查任务在运行中取消，两端均为 `CANCELLED`。

在同一项目、同一任务的 `gitlab_note` 审计中，只取来源为 `gitlab`、结果为 `queued` 或 `duplicate` 且有已验证用户 ID 的记录，按 `actor.gitlabUserId` 去重。第二人加入和原评论重投都可能记为 `duplicate`。用评论追踪接口的 `events[].gitlabUserId` 逐条核对。任务状态看 `task.status`，GitLab 回报状态看 `reportStatus`。控制台重跑的 `rerun` 审计指向原任务，不能据此推断新任务的发起人。

**飞书单聊待接入。** 目前缺少本人账号绑定、服务端投递和回执。浏览器待审批提醒只覆盖打开页面时的新审批。后续按以下顺序用合成数据验收。

1. 验证 GitLab 用户与飞书账号的本人绑定。仅 23 绑定时，只向 23 投递。两人均未绑定时，投递数为零。身份不明或无权查看时不发。审批人、项目成员和凭证持有人不自动订阅。
2. 在创建或加入任务时可靠保存发起人，记录状态变化。新任务入队后才写入带发起人 ID 的评论审计，写入失败只记警告，因此记录可能晚于任务启动或缺失。后来加入的人从当前状态开始接收更新。
3. 两人均绑定时，每人的单聊中应有一张任务卡。按任务、用户和状态变更版本去重，重投或重启后不重复提醒，旧事件不能回退卡片状态。每项待办只主动提醒一次。投递失败时保留站内操作，只重试通知。

### 移交最小回归样例

在待验版本的 **CI and release images** 中确认 `validate` 实际执行了 `pnpm test`，且包含 `tests/webhook-async-prepare.test.ts`。仅改文档时可能跳过这一步。最小对照取 `automatic MR repair on docker` 和 `automatic MR repair on substrate` 下的 `slash_fix`。

1. 两端均对 `sum.js` 中的 `a + b + count` 发起 `/fix`。计划待批和拒绝 Reporter 审批后，源分支都应保持不变。
2. Developer 批准后核对计划哈希。两端的计划与实施任务都应通过本端 `expectedBackend` 检查，指定另一端均返回 409。从本地源分支读回 `sum.js`，确认求和已改为 `a + b`，新提交的父提交和 `main` 仍指向原提交。
3. 单列 `agy_proposal`。批准后由服务端发布，未再次调用模型。核对唯一一次推送和候选文件树。发布任务返回 409 时没有执行器证据。

移交时逐端注明版本、作业链接和实测结果。样例使用本地 Git 和预览校验替身，以下各项在取得独立证据前保留待验，逐项注明负责人和下一步。

- [ ] 从 GitLab 读回已发布的源提交和状态评论。
- [ ] 在该提交上复审，核对原问题是否消失。
- [ ] 打开计数器页面，确认计数从 0 到 3 时每次合计均为 5。
- [ ] 确认部署环境的任务进程已退出、临时授权已撤销。
