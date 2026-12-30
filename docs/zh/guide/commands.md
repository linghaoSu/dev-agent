# 命令参考（使用者）

所有命令都写在 GitLab 的 **Issue 或 MR 评论**里，必须以 `/` 开头、独占评论首行。机器人自己发的评论和被忽略用户（`IGNORED_USERS`）的评论不会被处理。

约定：

- **上下文**：命令在 Issue 评论还是 MR 评论里有效。
- **权限**：项目成员 = 能评论就行；Developer+ = GitLab 项目 Developer 及以上，不够会收到「写命令被拒绝」。查询权限时 GitLab 请求失败（服务端会先重试一次），会收到「暂时无法核实权限」，这不代表权限不足，稍后重新发命令即可。
- **启动任务**：是否会创建一个 runner 任务（在控制台「任务」页可见、消耗 token）。「否」的命令只是立刻回一条评论。

::: tip 命令没有任何回复？
以下情况机器人**不会回复**，也不会执行：

- 命令格式错误，例如 `/review --integration --no-integration`、不带清单的 `/batch`、不带问题的 `/ask`、`/clear-context fix all`、`/plan --agent codex approve`。
- 在 Issue 上使用仅限 MR 的命令（`/review`、`/fix`、`/batch`、`/ci-rebase`、`/ci-commits`、`/session`、`/ask`、`/cancel`）。
- 未知命令，包括已删除的 `/status`、`/skill`。

先用 `/help <命令>` 核对用法和适用对象。权限不足则不同：会收到「写命令被拒绝」。
:::

这个 MR 已经 `/cancel`，或者已合并、关闭、移除了机器人时，发起任务或操作计划的命令都不会执行，机器人会回一条评论说明原因和恢复办法（`/help` 照常回复），直到再次请求机器人评审。

## 追踪 GitLab 评论

登录 Dev Agent 控制台，在同一站点打开 `/api/projects/123/gitlab-notes/741`。把 `123` 换成 GitLab 项目 ID，`741` 换成评论链接中 `#note_` 后的数字。启用 GitLab 登录时，需要该项目的 Reporter 或更高权限。权限不足或没有留存记录时，接口返回 404。Webhook 令牌校验失败的投递不会留下追踪记录。

- `events` 最多返回最近 60 条记录。按 `createdAt` 和 `result` 查看接收 `received`、命令匹配（如 `matched:plan_revise`）和入队 `queued`。并发冲突导致的暂存记为 `accepted:deferred_transaction_conflict`，补跑记为 `replayed`。未启动任务时，`ignored:unknown_command` 表示命令无法识别，`ignored:developer_access_required` 表示权限不足。
- 用 `taskId` 对照 `tasks[].id`。`status` 表示执行状态，`statusNoteId` 和 `statusNoteState` 表示 GitLab 状态评论编号和创建进度。`reportStatus` 和 `reportAttempts` 表示结果回写状态和尝试次数。`RETRY_SCHEDULED` 表示等待重试，`REPORTED` 表示回写成功。相关字段会随处理进度出现，追踪记录不含评论原文和凭据。
- 同一 MR、提交和 Agent 上的多条已验证 `/review` 评论可以共用排队或执行中的任务。用 `events[].gitlabUserId` 查看每条评论的发起人，原任务归属不变。已知提交不同时，新评论单独建任务。重投原评论仍关联原任务。

计划命令显示 `duplicate` 时，原任务已存在。重投原审批评论无法批准后续的新计划。实施失败后，先解决报错，用 `/plan status` 核对当前计划。MR 实施任务可在控制台沿用原审批重跑。用**新评论**发送 `/plan approve` 会重新审批。

## 一览表

| 命令 | 上下文 | 权限 | 启动任务 | 作用 |
| --- | --- | --- | --- | --- |
| `/help [命令] [动作]` | Issue / MR | 成员 | 否 | 回当前上下文索引或指定命令的中文详情 |
| `/review [选项]` | MR | 成员 | 是 `SLASH_REVIEW` | 重新评审 |
| `/fix [选项] <要求>` | MR | Developer+ | 是 `MR_FIX_PLAN`（`--no-plan` 时 `SLASH_FIX`） | 生成修复计划，或直接修 |
| `/batch [选项]` + 清单 | MR | Developer+ | 是 `MR_FIX_PLAN`（`--no-plan` 时 `SLASH_BATCH`） | 多条修复项 |
| `/ci-rebase [选项]` | MR | Developer+ | 是 `CI_REBASE` | 把源分支 rebase 到目标分支并解冲突，不需审批 |
| `/ci-commits [选项] [说明]` | MR | Developer+ | 是 `CI_COMMITS` | 合理合并/拆分 MR 提交并整理 commit message，默认保留文件树，使用带租约的强制推送 |
| `/plan status` | Issue / MR | 成员 | 否 | 回当前计划状态与链接 |
| `/plan --agent addon-agy [规划重点]` | Issue | 成员 | 是 `ISSUE_ASSIGNED_PLAN` | 用 Google 账号生成首份只读计划，支持查看与归档 |
| `/plan revise <反馈>` | Issue / MR | 成员 | 是 `ISSUE_PLAN_REVISED` / `MR_FIX_PLAN_REVISED` | 生成或修订计划 |
| `/plan approve` | Issue / MR | Developer+ | 是 `ISSUE_PLAN_APPROVED_IMPLEMENTATION` / `MR_FIX_PLAN_APPROVED_IMPLEMENTATION` | 批准最新计划并实现 |
| `/session open [--agent x]` | MR | Substrate 要求写入授权和 Developer 及以上权限 | Docker 创建 `SESSION_OPEN` | 打开[交互会话](session.md)并发布链接 |
| `/session url` | MR | Substrate 要求会话所有者、写入授权、Developer 及以上权限和签名 Webhook | 否 | 重发终端链接 |
| `/session close` | MR | Substrate 要求会话所有者、写入授权、Developer 及以上权限和签名 Webhook | 否 | 关闭会话 |
| `/ask <问题>` | MR（Issue 不支持） | 成员 | 是 `SESSION_ASK` | 问一句，只读、不改代码 |
| `/clear-context [fix\|all]` | Issue / MR | 成员 | 否 | 清除后续任务的上下文继承 |
| `/cancel` | MR | 成员 | 否 | 关闭这个 MR 的机器人生命周期、取消进行中的任务、停掉保留容器（不回确认评论） |

> 历史的 `/status`（不带 `plan`）和 `/skill` 已移除，发送后按未知命令忽略，不再触发任务。查计划状态用 `/plan status`，查任务状态用控制台，技能管理见下文 [技能](#技能-不再通过评论管理)。

## 通用选项

### `--help`

每条命令都可在选项区加 `--help` 查看用途、适用上下文、最低权限、是否启动任务、完整用法、选项、示例与关键副作用；也可用 `/help <命令> [动作]` 查询同一内容，例如 `/fix --help`、`/help plan approve`、`/session open --help`。

帮助可跨上下文查询，且在 Developer 权限检查和命令执行前返回：不会创建或入队任务，也不会审批计划、清理上下文或开关会话。未知主题会返回可查询列表。对 `/fix`、`/batch`、`/ask`，正文开始后的 `--help` 是普通文字；单独的 `--` 会结束选项区，因此 `/fix -- --help` 仍是修复要求。

### `/help`

裸 `/help` 按当前 Issue 或 MR 返回完整可用命令索引，并提示如何查看详情。`/session` 的详情会同时显示当前部署限制。所有帮助只回写一条 note。

### `--agent codex|claude|opencode`

指定本次任务用哪个 agent。可用于 `/review`、`/fix`、`/batch`、`/ci-rebase`、`/ci-commits`、`/ask`、`/session open`。

- 必须写在**选项区**：命令名之后、正文之前，可以和其他 `--` 选项任意顺序；`/session` 允许动作词（`open`）在前。
- 正文里出现的 `--agent` 不会被识别，例如 `/fix 修正文档里的 --agent claude 示例` 是把整句当要求。
- 单独的 `--` 结束选项区。
- 在 Issue 上可用 `/plan --agent codex revise <要求>` 选择 Codex。已有计划的修订和审批实施都沿用原计划的 Agent。
- 还没有计划或进行中任务的 Issue 可以用 `/plan --agent addon-agy`。只为本次选用 AGY，项目默认 Agent 不变。
- `/ask` 和旧版 Docker 的 `/session open` 在 MR 已有活跃会话时沿用该会话的 agent，指定不同的 agent 会被拒绝。
- 普通新任务与需要选 agent 的 Docker 会话先按控制台中的 `项目 > group > 系统默认` 确定 agent。

### `--no-inherit-context`

用于 `/fix`、`/batch`、`/ci-rebase`、`/ci-commits`、`/plan revise`，也可在 Issue 或 MR 实施失败后随 `/plan approve` 重试。首次批准无需该选项。默认后续任务会继承同一 MR / Issue 上一次任务的 agent 上下文（Codex 可原生恢复会话）；加这个选项让本次任务从零开始。

想一次性清掉、之后都不继承：`/clear-context`（全部）或 `/clear-context fix`（只清计划 / 修复上下文，不清评审）。

## 逐条说明

### `/review`

要忽略某条意见，可在 GitLab 单独或批量解决讨论，无需回复。自动评审和 `/review` 会参考当前可见讨论中的人工解决记录或明确拒绝处理的回复。仅修改标题或移动行号不会让同一风险变成新问题。重新打开讨论、问题复发或出现新风险时可以再评。配置的机器人、明确标记的自动操作和无法确认解决者的记录不视为人工忽略。已删除或未纳入上下文的讨论不会通过批量操作事件推断。

在 MR 主评论或原讨论中写 `/fix 修 A，B 暂不处理`，后续自动评审和 `/review` 会从新评论和摘要中省略 B 及该取舍直接带来的影响。`/fix 先修 A` 只说明顺序，其他问题仍可评审。仅重开讨论不撤销明确的决定。

评审读取当前 MR 的公开评论，并核实 `/fix` 作者当前在项目中有 Developer 及以上权限。即使 Fix 未受理或执行失败，明确的决定仍然有效。作者可以在原讨论或另一条 MR 评论中明确撤销决定。编辑后按新内容判断，删除后不再以该评论为依据。评审不会重新执行命令。

MR 评审会分别读取最多十页评论和十页讨论，在上下文预算内优先保留经核实的 `/fix`、相关原评和后续回复，再选取近期评论。若还有未读页，上下文会标明截断。超出预算或无法核实的决定可能不会生效。

评审会在原预算内优先保留最近回复对应的首条评论。若首条评论被过滤或超出预算，会标明原文缺失。无法确认所属讨论的评论单独呈现。

启用 Substrate 原生评审后，如果任务选用 Codex，`/review --agent codex` 与 `/review` 会按相同规则核实 MR 提交。已启用并选用 Claude 时，`/review --agent claude` 也遵循这条规则。只指定 Agent 不会覆盖模型或凭证设置。

增量重审遇到索引未覆盖的 JSON 改动时会改用全量审查，以便检查读取该文件的调用方。

```text
/review
/review --scope full
/review --integration
/review --no-integration
/review --agent claude --scope diff
/review 重点看权限校验和并发写入
/review --scope full -- --dry-run 参数的处理是否完整
```

- `--scope diff`（默认）只看 MR diff；`--scope full` 看完整仓库上下文。
- 联调验证：如果 runner 环境或 Issue / MR 描述里有匹配部署配置 `INTEGRATION_PARAM_PREFIXES` 前缀的非空参数，评审会自动要求做联调验证。`--integration` 强制开，`--no-integration` 强制关，两者不能同时写。没有参数也没写选项时，agent 按风险自己决定。
- 浏览器操作、对照设计稿的视觉回归等与技术栈相关的验证，只有在项目或 group 的 review 槽位绑定了提供这些能力的技能时才会进行；没有绑定时，agent 用静态审查和项目自身的测试来验证。
- 审查重点（可选）：选项之后的文字（可以换行写多行）作为本次审查的重点，agent 会优先、深入地检查这些方面，同时仍会报告 diff 里其他真实问题。不写就是普通的全面审查。选项必须写在重点之前：重点一旦开始，后面的 `--scope` 等都只算文字；想让以 `--` 开头的文字作为重点，先写一个单独的 `--`。
- 在控制台重跑这条审查时，审查重点会一并带上。
- 新发一条 `/review` 评论可以重新审查已审过的提交。已核实的同一条评论重投时会返回原任务。Webhook 未配置共享密钥时，Dev Agent 会先向 GitLab 核实评论、作者与当前提交。
- 同一 MR 上已有同一 Agent 排队或进行中的 `/review` 时，新的 `/review` 会并入那个任务，新写的重点不会生效；等它结束后再发。

### `/fix`

```text
/fix 把重试改成指数退避，上限 5 次
/fix --no-plan 补上 utils/date.ts 的边界测试
/fix --agent codex --no-inherit-context 重写 README 安装章节
```

- 默认走**计划 → 审批 → 实现**：先生成修复计划和 Plannotator 批注链接，你 `/plan approve` 后才改代码。
- `--no-plan`（Developer+）跳过审批直接实施。你既是触发人也是审批人，提交 author 是你；默认带机器人 `Co-authored-by`。部署启用禁止共同作者策略（`CI_AGENT_GIT_COAUTHOR_POLICY=forbid`）时，提交保留你的 author/committer、不带 co-author，含共同作者元数据的提交会被拒绝推送。
- 当前 MR 头提交上已有排队 / 运行中的计划任务时，不带 `--no-plan` 的 `/fix` 会延后并回复说明；已有计划或写任务时，`--no-plan` 会被拒绝，等它结束或 `/cancel`。
- 不写要求时，agent 基于 MR diff、有效评论和失败上下文自己制定修复。
- 修复会提交并 push 到 MR 源分支，状态评论里给出 commit SHA 和改动摘要。
- Docker 容器在实施已批准计划、直接修复或变基时，使用任务注入的 `GITLAB_TOKEN` 以 `Authorization: Bearer` 方式调用 GitLab API。授权用户需具备 MR 源项目的写入权限。

### `/batch`

```text
/batch --no-plan
- [ ] 把所有 console.log 换成 logger
- [ ] 给 api/client.ts 加超时
1. 更新 CHANGELOG
```

- 首行之后跟 markdown checklist（`- [ ]`）或编号列表，每一项一个修复项，至少一项。
- `--no-plan`、`--agent` 只在首行的选项区有效，清单项里的同名文字保持原样。
- 例外：`--no-inherit-context` 出现在正文**任何一行**（包括清单项）都会生效并被删掉。清单项需要原样保留这几个字时，在它前面单独起一行写 `--`：这一行之后不再解析选项，`--` 这一行本身会被去掉。
- 其余行为同 `/fix`。

### `/ci-rebase`

```text
/ci-rebase
/ci-rebase --no-inherit-context
```

把源分支 rebase 到目标分支并解决冲突，然后 push。不需要计划审批。只接受 `--no-inherit-context` 和 `--agent`，其他内容报错。保留已有提交的 author，本次新建或改写的提交用当前任务身份。

在原生 Substrate 上，请用有源分支推送权限的 GitLab 账号登录。系统只在源分支和目标分支仍指向原提交时发布变基结果。若任一分支有更新，请基于最新分支重新执行命令。

### `/ci-commits`

在打开的 MR 上新建评论，第一行以命令开头。建议先确认源分支允许改写历史。

```text
/ci-commits
/ci-commits 把实现和测试拆成两个提交
/ci-commits --rebase --no-inherit-context
```

默认保留原共同祖先，只改提交边界和说明，最终文件树必须与原 MR 一致。显式指定 `--rebase` 时才叠加目标分支的改动。Docker 和 Substrate 均在本地生成候选提交。Worker 核验并记录候选提交与文件树，再使用原用户的 GitLab 授权向源分支按租约推送。Docker 支持有权限的 fork 源分支。原生 Substrate 需要开启变基能力、同项目源分支和 Codex 授权。

执行器正常退出但本地提交没有变化时，任务会保留原始分组要求，最多自动纠正两次。明确拒绝、分支被其他人更新或授权失效时停止。

发布期间发生中断后，Worker 会重新核对原任务、授权、MR、分支和远端提交 SHA。确认与已记录候选一致后，只补任务完成状态和原评论回执，不再推送。项目、分支或提交已经变化时，先核对当前 MR，再发送新的 `/ci-commits` 评论发起整理。

- **没有回执**。先看 GitLab 项目或群组 Webhook 的评论事件是否送达。对照评论 ID、响应状态和任务 ID。没有投递时，检查评论事件订阅和钩子状态。返回 401 时检查 Webhook 密钥。
- **有投递但没有任务**。用响应中的原因核对是否为 MR 评论、当前成员权限、机器人是否仍在处理这个 MR，以及源分支是否可读。使用 `/ci-commits --help` 可验证命令入口，不会改写分支。
- **有任务但没有更新**。检查是否被取消、校验失败或源分支在推送前已经更新。先确认远端最新提交，再决定是否重试。不要直接强推。

### `/plan`

在支持实施诊断的 Substrate 部署中，Agent 拒绝提交已批准的 MR 或 Issue 计划时，任务日志会显示它主动报告的原因类别，例如必要验证未通过或无法运行。没有明确原因时只显示失败阶段。

在新 Issue 上使用 `/plan revise <你的要求>` 生成首份计划。要指定 Codex，请把 `--agent codex` 写在 `revise` 前面。放在后面时，这几个词会成为反馈正文。后续修订优先使用已归档的计划。尚未生成计划时，可继承上一次 Issue 任务的上下文。原生 Substrate 会先核对来源，再读取历史文本。如需从头开始，请使用 `/plan revise --no-inherit-context <你的要求>`。

如果只想用 AGY 分析代码，在新 Issue 评论 `/plan --agent addon-agy 说明导出字段如何生成，列出验证步骤`。先绑定通过交互登录验证的 Google 账号。确认当前项目在 Docker 或原生 Substrate 启用了相应的规划能力。通过 `/plan status` 查看结果。这类只读计划可归档，不能修订、批准或推送。任务失败后可在控制台重试原任务。

```text
/plan status
/plan revise 目标：分页改为服务端；约束：不改 API 路径
/plan approve
/plan approve --no-inherit-context
```

在已启用 Playwright 的 Docker 项目中，Issue 实施任务运行时可从任务详情打开浏览器实时预览。预览需要 GitLab 登录，只支持查看。录像按项目原有的任务权限访问。
部署支持模型直连时，Docker 可使用已绑定的原生 ChatGPT OAuth 凭据。参见[浏览器部署条件](../operations/browser-preview)。

在 **Issue** 上管理 Issue 实现计划，在 **MR** 上管理 `/fix` / `/batch` 生成的修复计划。

- `status`（默认动作）：回计划哈希、审批状态、Head SHA、Plannotator 链接、归档链接、实现任务 id。审阅链接打开可选中文字并批注的 Plannotator 页面；待审批计划的批注进程退出后，打开链接会从已保存的计划恢复。归档链接用于查看状态、历史和计划原文。MR 头提交变了会告诉你旧计划已失效。
- `revise`：生成或修订，没有计划时也会新建。不给反馈时 agent 基于当前上下文重做。已有计划任务在跑时会延后。 Issue 已有上一版计划制品时，修订会核对制品归属和固定哈希，再读取 Markdown 正文。制品不可读取或校验不通过时，修订会停止。Docker 仍可恢复兼容的原生会话。
- `approve`：批准**当前头提交上最新**的可审批计划并排队实现。Issue 计划实现成功后开 Draft MR；MR 修复计划实现后 push 到源分支。以下情况会回复原因而不执行：
  - 没有可审批计划，或 MR 头提交已变（旧计划作废，需重新 `/fix` 或 `/plan revise`）；
  - Plannotator 批注链接还在生成；
  - 计划已审批过；
  - 当前头提交已经用 `--no-plan` 直接实施过；
  - MR 上已有计划、实现或写任务在跑（延后）。
- 在 GitLab 状态评论或任务详情里点「已批准计划」可查看本次实施使用的原文。版本短码对应批准时的内容，归档页链接到当前有效的实施任务。
- 实施失败或被取消后，有权限的操作员可在当前实施任务详情里重跑，保留原批准人和审批评论。默认选项「继承现场」用新会话继续处理已核验的暂存、未暂存、删除和未跟踪文件。选「从头重跑」或确认原工作区已丢失时，从批准的提交重新开始。任务详情会显示重跑操作员和实际恢复方式。
- 服务重启导致中断时，每个实施任务最多自动重跑一次。原进程还在运行就等待。执行归属不明、源分支变化、授权撤销或推送结果待核对时，暂停重跑。手动取消不会触发自动恢复。
- 已批准的 MR 修复由 Docker 在本地提交，或由 Substrate 导出候选。服务端复核原审批和权限后推送至 MR 源分支。推送响应丢失时只核对远端。如果仅预览验证失败，使用任务详情里的复验入口。
- 在 Plannotator 页面或 Dev Agent 归档页里点反馈 / 批准，走的是同一套流程，只是会先把操作写回 GitLab 评论再执行。

### `/session`

```text
/session open
/session open --agent claude
/session url
/session close
```

详见[交互会话](session.md)。开启 GitLab OAuth 后，`open` 先发布链接，首次连接才启动进程。Docker 和 Substrate 都支持从可恢复的 MR 任务直接开启终端。只有会话所有者可以在终端页或通过签名 Webhook 命令关闭该会话。

控制台「终端」显示会话期限上限。通过 GitLab 登录的会话可能在登录凭证到期时更早关闭；「会话已关闭」只表示会话已结束。生成的 CLI 一次性接入令牌另有自己的期限，首次验证接入身份后即失效。

### `/ask`

```text
/ask 这个 MR 为什么要把缓存 key 加上 tenant？
```

让 agent 在 MR 工作区里回答一个问题，只读，不改代码也不推送。有活跃会话时沿用会话的 agent，`--agent` 与会话不一致会被拒绝。

普通问答完成后，回帖先展示回答。展开「任务详情」可查看运行信息、Token 用量和完整任务记录。

**Issue 上不支持 `/ask`**：发了不会有任何回复（见页首）。在 Issue 上排查问题时可以：

- 用 `/plan revise <问题和排查要求>` 让 agent 读代码并把分析写进计划，计划不批准就不会改代码。这会启动一次计划任务、消耗 token。
- 已有相关 MR 时，到 MR 上用 `/ask`。

### 技能（不再通过评论管理）

`/skill` 命令已经删除，评论里写 `/skill …` 会被忽略。技能现在在控制台管理：

1. 在「技能包」页登记一个技能仓库并同步。
2. 在「项目 → 管理项目与群组」选择项目或群组，再为评审、修复或计划槽位选择技能。

没有绑定技能的槽位使用内置的通用方法。详见 [技能包](console.md#技能包)。

### `/clear-context`

```text
/clear-context
/clear-context fix
```

不带参数等于 `all`。清完后立刻回一条确认评论；之后新任务不再继承清理前的上下文，新任务完成后又会从新上下文继续继承。

### `/cancel`

关闭这个 MR 的机器人生命周期：取消排队 / 运行中的任务、关闭交互会话、停掉保留容器。不会回一条确认评论（被取消任务的状态评论照常更新），此后该 MR 上发起任务或操作计划的命令都不会执行（机器人回一条评论说明原因），直到再次请求机器人评审。已生成的审查视图变为只读，默认保留 15 天后删除（部署方可调整，但不会超过生命周期的清理期限）；只读期间页面顶部会显示删除时间。MR 被合并、关闭或把机器人从 Reviewer 里移除也会触发同样的清理。

## 机器人的自动行为（不需要命令）

| 事件 | 条件 | 结果 |
| --- | --- | --- |
| 把机器人加到 MR 配置的评审触发字段 | 默认是 reviewer，部署也可配置为 assignee | 排队 `MR_ASSIGNED_REVIEW` |
| 新建 MR | 部署开了 `AUTO_ASSIGN_BOT_REVIEWER` 且触发字段是 reviewer（可用 `AUTO_ASSIGN_BOT_REVIEWER_PROJECTS` 限定项目） | 自动把机器人加为 Reviewer 并排队评审 |
| MR 头提交变化 | 机器人仍在配置的 Reviewer 或 Assignee 字段 | 排队 `MR_UPDATED_REVIEW`，旧任务被取代 |
| 只改评审触发字段以外的内容（例如标题、标签或描述） | 机器人已经自动评审过这个 MR（含评审失败） | 不重新评审。评审失败或漏收推送后，推新提交、在 GitLab Reviewer 面板上对机器人点「重新请求评审」，或评论 `/review` 都会重跑。「重新请求评审」和 `/review` 一样，即使当前提交已经评审过也会重跑。它依赖 GitLab 在 webhook 里给评审人带 `re_requested` 字段；没有该字段的版本上，请改为评论 `/review`，或把机器人从配置的 Reviewer 或 Assignee 字段移除后重新添加：通常会重新评审当前提交；若加回后没有看到新的评审，直接评论 `/review` 即可（移除期间机器人停止在该 MR 上的工作，见下面「移除机器人」一行） |
| `MR_UPDATED_REVIEW` 写回成功 | 按控制台「系统 → group → 项目」三级设置，该项目开启了「评审讨论自动 resolve」（默认关闭） | 重新评审时 agent 逐条在新代码上验证机器人之前开的、仍未 resolve 的评审讨论；确认已修复、且讨论里没人表示不修或有异议的，机器人在讨论里回复验证依据并 resolve。已 resolve 的讨论、重审期间有新回复的讨论不动。详见[控制台 · 评审讨论自动 resolve](console.md#评审讨论自动-resolve) |
| 机器人的评审写回成功 | 按控制台「系统 → group → 项目」三级设置，该项目当前开启审查视图（默认关闭），且部署与运维未关闭（不设规模上限，大 MR 分批整理） | 排队 `MR_REVIEW_VIEW` 生成审查视图；状态 note「完整任务记录」下一行出现「审查视图」链接 |
| 在 MR 的讨论里回复 | **MR 由机器人创建**、讨论未 resolve、部署配置了 webhook secret | 生成修复计划（`MR_FIX_PLAN`），需 `/plan approve`；不会在讨论里直接回复 |
| MR 合并 / 关闭 / 移除机器人 | — | 等同 `/cancel`。移除机器人后再把它加回配置的 Reviewer 或 Assignee 字段，通常会恢复并重新评审当前提交；若没有看到新的评审，评论 `/review` 即可 |
| Issue 指派给机器人 | 没有自动化标签 | 只发「已接手」提示 |
| Issue 指派 + 标签 `kind/bug` | 机器人已指派、Issue 打开 | 排队 `ISSUE_ASSIGNED_PLAN` 出计划 |
| Issue 指派 + 标签 `copilot/planned` | 同上 | 排队 `ISSUE_PLANNED_IMPLEMENTATION`，按 Issue 描述直接实现 |
| 普通 MR 评论、讨论回复或失败流水线 | 部署开了 `MR_AUTO_FIX_ENABLED`，且 **MR 作者或 assignee 是机器人** | 判断需要修复时生成修复计划（`MR_FIX_PLAN`），需 `/plan approve`；失败流水线先重试，全是基础设施类失败时不生成计划 |
| Issue 实施开出 Draft MR（`/plan approve` 或 `copilot/planned` 标签） | 部署开了 `ISSUE_IMPLEMENTATION_BOT_REVIEWER_ENABLED`（默认关闭），且 MR 评审触发字段是 reviewer | 机器人在创建时被设为 Draft MR 的 Reviewer，因此**开启后实施 MR 会自动收到机器人评审**（按上面第一行排队 `MR_ASSIGNED_REVIEW`）。取不到机器人账号时照常开 MR、不设 Reviewer，任务记录里留一条说明；触发字段是 assignee 时不设 Reviewer。只评审，不会自动接着修复 |

评审跟进计划记录讨论回复人。失败流水线触发的自动计划使用系统凭证。批准前请核对讨论内容或失败作业，以及 MR 源提交。两个后端的发布方式见[执行端能力对照](#执行端能力对照)。

同一 MR、同一触发类型、同一头提交的重复任务会被去重。

机器人只是 Reviewer 的普通 MR 上，回复讨论和普通评论都**不会**触发任务：要改代码用 `/fix`，要重新评审用 `/review`。

任务已领取但尚未准备工作区或启动 Agent 时，如果启动日志的数据库写入发生并发冲突，服务会约 1 秒后重试，最多三次；第四次仍冲突则任务按失败处理。取消和其他 Worker 的接管会阻止旧 Worker 重新入队。该重试不会重新执行已经启动的 Agent。

## 执行端能力对照

此表比较已配置的 Docker Runner 与**原生 Substrate** 路由。请核对实际任务的执行端、项目、提交和产物。一个项目能评审，不代表它同时开启了计划、终端或写入。

| 工作 | Docker | 原生 Substrate | 核验要点 |
| --- | --- | --- | --- |
| 指派评审、`/review` | 内置 Agent 和已注册的 addon | Codex、已配置的 Claude、Anthropic Messages 扩展或 [Antigravity CLI](../operations/agent-addons.md#google-antigravity-cli-agy) | 用同一提交检查相同文件、行号和问题。额外项目单独配置 |
| 提交更新复审 | 按项目触发 | Codex，需要开启更新复审 | 检查任务是否指向新 HEAD，已解决问题不重复报告 |
| 生成审查视图和版本说明 | 可用 | Codex，生成和比较分别启用 | 旧版本不作为新问题的依据 |
| 智能问答 | 整单上下文、跨文件引用、图片、追问、停止、会话共享 | 同样支持，需同一项目的私有问答执行器 | 两端均按项目、群组、系统的顺序选择可用的 Codex 凭证。项目 Developer 及以上可提问。追问须沿用原提问者、审查版本、凭证绑定和执行端 |
| 回答期间补充方向 | 先停止，再发起追问 | 可用时支持不中断的文字引导，其他情况先停止 | 以输入框下方提示为准。追问最多携带最近 8 轮、合计 16 KiB 的历史。若上一轮单独超限，保留完整问题，并在给模型的上下文中标明回答尾部已省略 |
| `/ci-commits`、`/ci-rebase` | 可向有权限的 fork 源分支推送 | 同项目 Codex，需变基 Manager 镜像。Worker 在沙箱外验证并发布 | 默认整理检查原树和共同祖先。仅显式变基引入目标改动。源分支变化时租约必须拒绝写入 |
| MR 与 Issue 计划、审批实施 | 依项目和权限配置 | Codex，MR 和 Issue 的计划及写入能力分别配置 | 检查计划 ID、批准人、目标分支与最终提交。原生计划对会话继承和集成变量另有限制 |
| 评审跟进与流水线自动修复 | 生成 `MR_FIX_PLAN`，批准后由容器推送 | 主项目启用 `allowMrFixPlan` 后可用 Codex OAuth 生成同一计划。原生实施另需 `approvedMrImplementation` | 核对触发讨论或失败作业、MR 源提交和批准人。原生 Worker 校验候选并以批准人身份发布到同项目源分支 |
| 交互终端 | 支持配置的 Agent，按会话授权连接 | 需要单独启用。仅开评审的额外项目默认没有终端 | 检查会话所有者、固定版本和工作区范围，详见[交互会话](./session) |
| 浏览器验收 | MR 评审、已批准的 Issue 实施可用 Playwright | 命中策略的 Codex MR 评审和已配置的 Issue 实施使用 Playwright | 同时检查项目规则、浏览器镜像、允许的来源、截图、视频和清理，详见[浏览器配置](../operations/browser-preview) |
| 自定义 Agent 登录 | API key、JSON 或由插件执行交互登录 | 只接入支持的评审协议，不向集群发送真实密钥 | 设备码、凭证导入和模型协议分开验证，详见[接入文档](../operations/agent-addons) |
| 网络与部署 | 本地引擎、凭证目录和按任务限制的出口 | 通过 TLS 接入已有控制面，模型和 Git 流量按网关策略路由 | [外部接入](../operations/substrate-external)的只读预检不能证明回调、写入和[出口](../operations/substrate-egress)已打通 |
