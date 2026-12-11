# 命令参考（使用者）

所有命令都写在 GitLab 的 **Issue 或 MR 评论**里，必须以 `/` 开头、独占评论首行。机器人自己发的评论和被忽略用户（`IGNORED_USERS`）的评论不会被处理。

约定：

- **上下文**：命令在 Issue 评论还是 MR 评论里有效。
- **权限**：项目成员 = 能评论就行；Developer+ = GitLab 项目 Developer 及以上，不够会收到「写命令被拒绝」。查询权限时 GitLab 请求失败（服务端会先重试一次），会收到「暂时无法核实权限」，这不代表权限不足，稍后重新发命令即可。
- **启动任务**：是否会创建一个 runner 任务（在控制台「任务」页可见、消耗 token）。「否」的命令只是立刻回一条评论。

::: warning 会话可用范围
AX 项目的 MR 交互会话要求评论者登录控制台。详见 [AX 部署下的差异](#实验-ax-部署下的差异)。
:::

::: tip 命令没有任何回复？
以下情况机器人**不会回复**，也不会执行：

- 命令格式错误，例如 `/review --integration --no-integration`、不带清单的 `/batch`、不带问题的 `/ask`、`/clear-context fix all`、给不接受 `--agent` 的命令（如 `/plan`）加了 `--agent`。
- 在 Issue 上使用仅限 MR 的命令（`/review`、`/fix`、`/batch`、`/ci-rebase`、`/session`、`/ask`、`/cancel`）。
- 未知命令，包括已删除的 `/status`、`/skill`。

先用 `/help <命令>` 核对用法和适用对象。权限不足则不同：会收到「写命令被拒绝」。
:::

这个 MR 已经 `/cancel`，或者已合并、关闭、移除了机器人时，发起任务或操作计划的命令都不会执行，机器人会回一条评论说明原因和恢复办法（`/help` 照常回复），直到再次请求机器人评审。

## 一览表

| 命令 | 上下文 | 权限 | 启动任务 | 作用 |
| --- | --- | --- | --- | --- |
| `/help [命令] [动作]` | Issue / MR | 成员 | 否 | 回当前上下文索引或指定命令的中文详情 |
| `/review [选项]` | MR | 成员 | 是 `SLASH_REVIEW` | 重新评审 |
| `/fix [选项] <要求>` | MR | Developer+ | 是 `MR_FIX_PLAN`（`--no-plan` 时 `SLASH_FIX`） | 生成修复计划，或直接修 |
| `/batch [选项]` + 清单 | MR | Developer+ | 是 `MR_FIX_PLAN`（`--no-plan` 时 `SLASH_BATCH`） | 多条修复项 |
| `/ci-rebase [选项]` | MR | Developer+ | 是 `CI_REBASE` | 把源分支 rebase 到目标分支并解冲突，不需审批 |
| `/plan status` | Issue / MR | 成员 | 否 | 回当前计划状态与链接 |
| `/plan revise <反馈>` | Issue / MR | 成员 | 是 `ISSUE_PLAN_REVISED` / `MR_FIX_PLAN_REVISED` | 生成或修订计划 |
| `/plan approve` | Issue / MR | Developer+ | 是 `ISSUE_PLAN_APPROVED_IMPLEMENTATION` / `MR_FIX_PLAN_APPROVED_IMPLEMENTATION` | 批准最新计划并实现 |
| `/session open [--agent x]` | MR | AX 为登录的 Developer+ | Docker 为 `SESSION_OPEN`，AX 复用已有任务 | 发 WebTTY 链接，见 [AX 部署下的差异](#实验-ax-部署下的差异) |
| `/session url` | MR | AX 为已登录的会话所有者 | 否 | 重发当前会话链接 |
| `/session close` | MR | 成员 | 否 | 关闭 Docker 会话；AX 所有者在控制台关闭 |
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

指定本次任务用哪个 agent。可用于 `/review`、`/fix`、`/batch`、`/ci-rebase`、`/ask`、`/session open`。

- 必须写在**选项区**：命令名之后、正文之前，可以和其他 `--` 选项任意顺序；`/session` 允许动作词（`open`）在前。
- 正文里出现的 `--agent` 不会被识别，例如 `/fix 修正文档里的 --agent claude 示例` 是把整句当要求。
- 单独的 `--` 结束选项区。
- `/plan approve` 不接受，实现固定用写计划的 agent。
- `/ask` 和旧版 Docker 的 `/session open` 在 MR 已有活跃会话时沿用该会话的 agent，指定不同的 agent 会被拒绝。
- 普通新任务与需要选 agent 的 Docker 会话先按控制台中的 `项目 > group > 系统默认` 确定 agent。
- AX 的 `/session open` 沿用当前 MR head 最近一条可恢复 AX 任务的 agent。显式指定的 `--agent` 必须与该任务一致。

### `--no-inherit-context`

用于 `/fix`、`/batch`、`/ci-rebase`、`/plan revise`，也可在 Issue 或 MR 实施失败后随 `/plan approve` 重试。首次批准无需该选项。默认后续任务会继承同一 MR / Issue 上一次任务的 agent 上下文（Codex 可原生恢复会话）；加这个选项让本次任务从零开始。

想一次性清掉、之后都不继承：`/clear-context`（全部）或 `/clear-context fix`（只清计划 / 修复上下文，不清评审）。

## 逐条说明

### `/review`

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
- 会写仓库的任务（`/fix`、`/batch`、计划实施、自动修复、`CI_REBASE`、评审讨论跟进）在调用 GitLab API 时沿用任务注入的 `GITLAB_TOKEN`（以 `Authorization: Bearer` 方式），即当前任务的 GitLab 用户授权；账户需具备 MR 源项目的访问与写入权限。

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

在 AX 上使用时，请用有源分支推送权限的 GitLab 账号登录。Dev Agent 接收命令时固定目标提交，只在源分支和目标分支仍指向原提交时发布变基结果。如果推送前任一分支有更新，请基于最新分支重新执行命令。

### `/plan`

```text
/plan status
/plan revise 目标：分页改为服务端；约束：不改 API 路径
/plan approve
/plan approve --no-inherit-context
```

在已启用 Playwright 的 Docker 或普通原生 AX 项目中，Issue 实施任务运行时可从任务详情打开浏览器实时预览。预览需要 GitLab 登录，只支持查看。录像按项目原有的任务权限访问。
部署支持模型直连时，Docker 可使用已绑定的原生 ChatGPT OAuth 凭据。参见[浏览器部署条件](../operations/selenium-preview)。

在 **Issue** 上管理 Issue 实现计划，在 **MR** 上管理 `/fix` / `/batch` 生成的修复计划。

- `status`（默认动作）：回计划哈希、审批状态、Head SHA、Plannotator 链接、归档链接、实现任务 id。审阅链接打开可选中文字并批注的 Plannotator 页面；待审批计划的批注进程退出后，打开链接会从已保存的计划恢复。归档链接用于查看状态、历史和计划原文。MR 头提交变了会告诉你旧计划已失效。
- `revise`：生成或修订，没有计划时也会新建。不给反馈时 agent 基于当前上下文重做。已有计划任务在跑时会延后。AX 上若 Issue 实施仍在处理且没有可继承的已结束运行，也会延后。 Issue 已有上一版计划制品时，修订会核对制品归属和固定哈希，再读取 Markdown 正文。制品不可读取或校验不通过时，修订会停止。Docker 仍可恢复兼容的原生会话。
- `approve`：批准**当前头提交上最新**的可审批计划并排队实现。Issue 计划实现成功后开 Draft MR；MR 修复计划实现后 push 到源分支。以下情况会回复原因而不执行：
  - 没有可审批计划，或 MR 头提交已变（旧计划作废，需重新 `/fix` 或 `/plan revise`）；
  - Plannotator 批注链接还在生成；
  - 计划已审批过；
  - 当前头提交已经用 `--no-plan` 直接实施过；
  - MR 上已有计划、实现或写任务在跑（延后）。
- MR 修复计划的实现失败（含被取消）后，再发一次 `approve` 会重试实现。
- 在 Plannotator 页面或 Dev Agent 归档页里点反馈 / 批准，走的是同一套流程，只是会先把操作写回 GitLab 评论再执行。

### `/session`

```text
/session open
/session open --agent claude
/session url
/session close
```

详见 [交互会话](session.md) 和 [AX 部署下的差异](#实验-ax-部署下的差异)。启用 OAuth 时，`open` 只发链接，首次连接才起进程。未启用 OAuth 的开放模式 Docker 部署中，`open` 会启动进程并发布含会话令牌的接入信息。两种模式下，MR 都必须至少完成过一次任务，否则提示「没有可恢复的上下文」；`url`（默认动作）只是重发链接；`close` 结束 Docker 会话并删除容器；AX 会话由仍拥有项目 Developer 或更高权限的会话所有者从任务「终端」页签关闭。已有会话时 `open` 复用它，`--agent` 与会话不一致会被拒绝。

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
2. 在「项目 → 管理项目与群组 → 槽位技能」中，为评审 / 修复 / 计划槽位选择技能。

没有绑定技能的槽位使用内置的通用方法。详见 [技能包](console.md#技能包)。

### `/clear-context`

```text
/clear-context
/clear-context fix
```

不带参数等于 `all`。清完后立刻回一条确认评论；之后新任务不再继承清理前的上下文，新任务完成后又会从新上下文继续继承。

### `/cancel`

关闭这个 MR 的机器人生命周期：取消排队 / 运行中的任务、关闭交互会话、停掉保留容器。不会回一条确认评论（被取消任务的状态评论照常更新），此后该 MR 上发起任务或操作计划的命令都不会执行（机器人回一条评论说明原因），直到再次请求机器人评审。已生成的审查视图变为只读，默认保留 15 天后删除（部署方可调整，但不会超过生命周期的清理期限）；只读期间页面顶部会显示删除时间。MR 被合并、关闭或把机器人从 Reviewer 里移除也会触发同样的清理。

## 实验 AX 部署下的差异

只在部署设置了 `RUNNER_BACKEND=ax`，或部署方把你的项目加进了 AX 灰度名单（`RUNNER_AX_PROJECTS`）时适用；Docker Compose 默认部署按上文执行。AX 部署里 agent 运行在 Kubernetes 沙箱中，部分命令的行为不同，不支持的任务会直接失败，**不会改用 Docker 执行**。

| 命令 / 任务 | AX 上的情况 |
| --- | --- |
| `/review`、指派 / 更新触发的评审、回复评审讨论 | 支持。手动 `/review` 会先读取并固定 GitLab 当前 HEAD；自动评审使用入队时记录的提交 |
| `/fix`（生成计划）、`/plan revise`、`/plan approve`（MR） | 支持。审批后按计划固定的提交实施，使用审批人的写入凭证 |
| `/fix --no-plan`、`/batch`、自动修复 | 支持。实施后在同一沙箱检查新增提交的归属，再释放 MR 写入占用；检查失败或取消不会撤回已推送的提交，请查看 MR 的实际改动 |
| Issue 计划（`kind/bug` 指派、`/plan revise`） | 支持。直接 `/plan revise 反馈` 可继承同一 Issue 的已验证文本 |
| Issue 计划审批实施（`/plan approve`）、`copilot/planned` 标签实施 | 支持。须审批人（标签实施为触发人）已接入 OAuth 写入凭证，不回退机器人凭证；改动由服务端提交推送到专用 Issue 分支并创建 Draft MR，创建回复丢失时按分支与提交找回原 MR，不重复创建。失败后再次批准可继承同一计划的上次运行文本，也可加 `--no-inherit-context` 跳过 |
| `/session` | Developer 及以上用本人 GitLab OAuth 登录并授予写入权限后，可从可恢复的 AX 任务详情打开 WebTTY。Developer 也可在 MR 评论 `/session open`。会话所有者在控制台关闭会话。 |
| 审查视图（评审后自动生成、页面上重新生成、版本对比） | 支持。视图首轮续接评审的会话，与 Docker 的不同见下文「审查视图」一段 |
| `/ask` | 普通 AX 可询问当前差异和本人已发布的 Codex OAuth 评审。答案回到该 MR。启用 Codex OAuth 网关时，问答使用任务令牌，同一绑定可同时运行评审。 |
| `/ci-rebase` | 支持。触发者需以本人 GitLab OAuth 登录并有权推送源分支。AX 发布前会固定源分支和目标分支的提交。 |
| 项目画像自动收集、接口变更须知 | 不支持（见下） |

**询问已发布的 AX 评审。** 启用任务接管时，AX 公开问答仍在普通只读 Runner 中执行。 用执行 Codex OAuth 评审的同一 GitLab 账号登录控制台，在已评审提交仍为当前版本时到 MR 评论 `/ask 你的问题`。如果本人的终端仍开着，请先在控制台关闭。命令读取当前差异和本人已发布的意见。使用同一凭证在同一评审和提交上追问时，也可引用本人最近一轮已发布的答复。若公开评审确认无问题，首答依据当前差异。任务运行期间引用的评审意见或答复被修改或删除时，机器人会停止回写答案。要再次提问，请在 MR 里发送一条新的 `/ask` 评论。未配置 webhook 密钥时，需经 GitLab 核实作者及评论版本，评论必须在 15 分钟内发出。若问题依赖私有终端历史，请继续在 WebTTY 内提问。

GitLab 创建排队状态评论的响应丢失时，机器人会从近期评论中核对唯一匹配的原评论，再把答案写到原处。无法确认原评论时停止回写，以免重复发帖。

GitLab 创建排队状态评论的响应丢失时，机器人会从近期评论中核对唯一匹配的原评论，再把答案写到原处。无法确认原评论时停止回写，以免重复发帖。

同一提交有多人评审时，`/ask` 会使用本人符合条件的评审意见。

**不支持的命令不建任务。** 任务会走 AX、而 AX 不支持这种任务时，机器人不建任务，在 MR 或 Issue 上回一条中文说明（写明原因和可以改用的做法）；从控制台发起时返回 HTTP 409，`reason` 为 `runner_environment_unsupported`，`message` 是同一段说明。事件自动触发的（例如定时收集项目画像）被拒时不回评论，只在服务端日志里记一行。说明发出之前已经排队的任务，在开始运行时失败，失败原因是同一段说明。灰度名单里的项目不会因此改用 Docker 执行；确实需要这些命令时，请部署方把项目移出名单。

**AX 项目开启交互会话。** 在控制台用本人 GitLab OAuth 登录并授予写入权限后，项目 Developer 及以上可在可恢复 AX 任务的详情页打开「终端」。若部署未配置 webhook 密钥，服务会从 GitLab 回查评论与作者。评论须在 15 分钟内发出，且不得早于 MR 的当前版本。每条经回查的评论最多尝试开启一次会话。代码推送后或需重试时，请发一条新评论。若服务繁忙且未收到终端链接，等一分钟后再发表评论。评论者用同一账号登录并授予写入权限，发 `/session open` 后获得不带 token 的终端链接。部署配置了 webhook 密钥时，已登录的会话所有者可评论 `/session url` 取回链接，并在控制台关闭会话。灰度部署下有两条限制：

- 服务重启时，已在控制台打开、但还没连上终端的 AX 会话会被关闭，重启后在任务详情里重新开启即可；已连上终端的会话不受影响。
- 服务停机排空期间（重启前的几十秒），Docker 会话也会被拒绝打开或连接，提示服务正在重启，稍后重连即可。

**移出名单或切回 Docker 之后的 MR。** MR 上最近一次开始运行的评审、修复或计划任务是在 AX 上跑的，而现在改由 Docker 执行时（项目移出了灰度名单，或部署从 AX 切回 Docker），`/session open` 会说明这个 MR 最近一次评审、修复或计划任务在 AX 运行环境运行、当前运行环境没有可续接的容器。先 `/review` 一次，评审完成后再 `/session open`。

**上下文继承。** AX 每个任务都在新沙箱里重新准备工作区，不恢复旧任务的原生会话。MR 上默认的继承改为**文字形式**：`/plan revise` 读取已保存的完整计划正文（核对产物归属与哈希，读取失败或哈希不符时任务停止）；`/fix`、`/batch` 与审批实施把同一 MR 上一次任务的最近日志和 GitLab 上下文快照交给新任务，任务日志会出现 `Inherited context from task <旧任务 id> as text`。Issue 上的 `/plan revise` 优先读取已校验的计划制品，没有制品时参考同一 Issue 已结束任务的日志及快照。若没有可用的已结束运行而实施仍在处理，修订会延后。需要从当前 Issue 重新出计划时，加 `--no-inherit-context`。

**写入串行。** 同一 MR 的 AX 写入会等待前一次执行确认退出；任务可能长时间显示运行中。任务被取消或领取过期都不会直接放行，接管者确认原执行的结果后再继续，不会重新跑原命令。

**首次启动等待 AX worker。** AX 确认任务尚未取得 worker、工作区和 agent 都还没启动时，任务先让出队列，稍后重试。等待时间从首次确认无可用 worker 起算，沿用 AX 的超时预算（默认 30 分钟）。到期会再检查一次容量。若仍确认无可用 worker，任务以「等待 AX worker 超时，任务未启动」失败。该等待单独计算，已经启动或启动结果不明的任务仍按下面的恢复保护处理。

**恢复有次数上限。** AX 确认不了任务的远端结果时，任务保持运行中，每 30 秒重试恢复一次；连续 20 次（约 10 分钟）都没有任何进展时，任务改为失败，说明里写「AX 运行环境连续 20 次未能恢复这个任务」和最后一次原因。失败前会停掉远端执行、释放这个任务占着的 MR 写入或凭证，同一 MR 的后续任务不再被挡住；需要的话重新触发即可。没能确认释放时说明末尾会写明，系统会自动重试清理。Issue 实施若卡在「分支已推送、Draft MR 未确认」，说明里会提示到 GitLab 检查或手动创建 Draft MR。执行有进展（例如有新输出）时计数从头开始；服务端正常重启不计数；排队等待别的任务占用的同一凭证或同一 MR 写入（见上一段「写入串行」）也不计数，不会因为排队久而失败。AX 判断出重试也不会改变的情况（例如部署配置或凭证绑定在任务运行期间改了、凭证已被删除或解绑、部署的公开地址无效），而远端没有还在跑的执行时，任务会立刻失败，不再重试，说明里写明原因和「已释放占用，任务失败，请重新触发」；修正原因后重新触发即可。

**审查视图。** 每个视图、每次版本对比都在自己的沙箱里按 MR 的提交准备只读工作区，不占 MR 的写入。与 Docker 的不同：

- **续接。** 视图首轮续接评审的会话（从评审任务的沙箱里读出，评审沙箱已挂起时先恢复、读完再挂起）。续接不了时从头生成，视图页单元头部的「视图任务」旁会写「本次没有续接评审会话：&lt;原因&gt;」，例如「评审与本次使用的凭证不同」「评审沙箱已按保留期回收」「评审不是在 AX 运行环境上完成的」（项目刚加进灰度名单时），AX 运行环境特有的原因会写明。视图用的不是 Codex 时同样写明，与 Docker 一样不续接。
- **评审沙箱暂时被占用或已不可用时**，视图生成失败并说明，不会改为从头生成；请稍后在页面上重新生成（重新生成本来就不续接）。
- **生成途中服务重启或发版的**，视图以「审查视图在生成途中被中断」失败，不会接着已开始的轮次继续；在页面上重新生成即可。
- **大 MR 分批整理时各组依次生成**，不并行，耗时比 Docker 长。
- **Token 用量。** 视图任务的用量包含实际执行的各轮，例如规划轮及分组轮。自动对比使用单独的轮次，额外用量计入对比，不计入视图生成用量。
- **已知缺口：** 分批整理最后的对比轮要接着前面各轮的会话；这个会话没能带到对比轮时（例如 AX runner 镜像过旧、没有导出会话历史），对比轮从头开始，但提示词仍按接着会话的写法，结果可能不完整。页面上不显示，只在任务日志里有一行「… was not carried to this round; it starts cold」；遇到时在页面上重新生成。
- AX 审查视图的纯 TypeScript 悬停使用固定提交和运行镜像自带的 TypeScript。项目依赖解析不完整时，部分标识符可能没有类型提示。定义预览里的按需查询和版本对比的 diff 仍由 server 计算。

**计划正文需可访问。** 审批实施时 agent 要从 `PUBLIC_BASE_URL` 读取计划正文。读不到时 agent 可能报告「无法安全修复」并正常结束；请核对实际提交和推送，不要只看任务状态。部署方需在 AX 出站策略中放行该地址，见 [部署与运维](../operations/deploy.md)。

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

同一 MR、同一触发类型、同一头提交的重复任务会被去重。

机器人只是 Reviewer 的普通 MR 上，回复讨论和普通评论都**不会**触发任务：要改代码用 `/fix`，要重新评审用 `/review`。

任务已领取但尚未准备工作区或启动 Agent 时，如果启动日志的数据库写入发生并发冲突，服务会约 1 秒后重试，最多三次；第四次仍冲突则任务按失败处理。取消和其他 Worker 的接管会阻止旧 Worker 重新入队。该重试不会重新执行已经启动的 Agent。
