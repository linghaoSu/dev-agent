# 交互会话（使用者）

::: warning 可用范围
AX 项目的 MR 交互会话需要评论者先登录控制台。下文的旧版 Docker WebTTY 行为取决于部署。
:::

在 MR 评论 `/session open` 可以拿到一个连到 agent 容器的终端。这一页说明怎么连、谁能连、以及在会话里能改什么。命令选项见 [命令参考](commands.md#session)。

Claude Code 交互会话使用默认工具权限，工具需要授权时会在终端中提示。工作区设置完成后即可使用已选模型。

## 打开 Session

在 Merge Request 评论 `/session open`。启用 GitLab OAuth 时，机器人创建受保护的 WebTTY 链接，不立即启动进程，也不在评论发布可共享的 CLI 令牌。未启用 OAuth 的开放模式 Docker 部署会在 `/session open` 时启动进程，并发布含令牌的 WebTTY 和 CLI 接入信息。会话到期或关闭前，持有令牌的人可以连接，请妥善保管。

在任务详情的「终端」页签，符合条件的 MR 任务可以点击「打开终端」。Docker 和 AX 都使用当前 GitLab 登录，要求写操作授权和项目 Developer 或更高权限，并核对当前 MR。Docker 沿用所选任务的 Agent，相当于执行 `/session open --agent <任务 Agent>`，并切换到对应的会话任务。通过控制台打开终端时，GitLab 讨论保持原样。

已有会话显示「继续连接」。连接后可点击「断开连接」退出浏览器终端，并保留会话。其他 GitLab 用户已绑定的会话会显示归属提示，仅会话所有者可连接。

Docker 会在实际容器中检查所选 Agent 的可执行文件。 AX 的 Claude Code 会话也会在启动前检查沙箱里的可执行文件。缺失时请管理员安装对应的 [Agent 附加组件](../operations/agent-addons.md)或设置镜像中可用的可执行文件，再开启新会话。OAuth 模式在首次连接才启动，GitLab 评论提供启动链接，WebTTY 会提示缺失的可执行文件。

AX 项目须先用发表评论的本人 GitLab 账号登录控制台并拥有项目 Developer 或更高权限。`/session open` 在 MR 评论中回当前提交最新可恢复任务的不带 token 的终端链接。连接时会校验本人 GitLab 登录和会话归属。部署配置了 webhook 密钥时，已登录的会话所有者可发 `/session url` 重取终端链接。仍拥有项目 Developer 或更高权限时可在控制台关闭会话。

启用 OAuth 的 Docker 会话中，访问者先用 GitLab OAuth 的“Session / 写操作”档登录。首位 attach 的用户会原子绑定为该 Session 的实际用户；同一用户可重连，其他用户会被拒绝。Session 不要求实际用户等于评论发起者，但所有操作都可归属到实际登录用户。

## 凭据与容器隔离

通过会话链接打开 Docker 终端时，留存容器的凭证标签必须与选定的 Agent 凭证匹配，才能复用容器。旧容器没有凭证标签时，Dev Agent 会在原工作区启动临时容器，工作区文件仍可继续使用。

Docker 配合 OAuth 时，首次 attach 才启动独立的临时 runner 容器，不复用保存后台 bot token 的 retained container。容器只获得当前用户的 OAuth access token、GitLab host 和 Git author/committer 身份：

- token 通过 Docker 额外文件描述符的 env-file 输入，不出现在 Docker argv、日志、Git remote 或 workspace；
- 容器内临时 `GIT_ASKPASS` 从环境读取 token；
- Session 环境不存在 `GITLAB_FE_PR_TOKEN` 等 bot 凭据；
- 容器和 askpass 随 Session 关闭一并删除。

会话最长两小时。使用会话专用 Copilot 或自定义模型网关的 AX 会话，可以在同一 GitLab 账号刷新 OAuth 且仍有 Developer 或更高权限时继续使用原进程。其他已登录会话在最初的 OAuth access token 到期时结束。重新登录后使用 `/session open` 创建新会话。

两小时从开启会话起算，重新连接不会延长会话有效期。

会话达到自身截止时间时，任务审计会记录该会话已过期，并保留原会话 ID、开启时间与截止时间。手动关闭或凭证更早到期仍沿用原有关闭流程。

## Web、CLI 与 iTerm

不需要可写 Session、只想看任务日志时，用[命令行观看](cli-watch.md)。

启用 OAuth 时，浏览器 WebTTY 使用 HttpOnly OAuth cookie 连接 `/api/tasks/:id/session`。登录用户可调用 `POST /api/tasks/:id/session/token` 生成五分钟有效的一次性 CLI attach token；生成新 token 会覆盖旧 token。服务端首次验证接入令牌有效时即消耗该令牌，随后才检查登录身份、项目权限并连接终端。如果接入失败且会话仍开放，请在任务详情「终端」点击「重新生成接入令牌」，使用新命令。iTerm 使用同一条一次性 CLI 命令，不需要 PAT。

Docker 独立终端链接按远端的 120 列、40 行显示。AX 独立终端链接打开时读取当前会话最后确认的远端尺寸，未确认尺寸时使用远端默认的 120 列、40 行。固定尺寸的终端在小窗口可滚动查看，手动滚离光标或浏览历史时保留当前位置，回到光标或重新输入后继续跟随。

控制台「终端」页生成令牌后，CLI 命令旁有「复制」按钮，复制的是完整命令原文；浏览器不允许写剪贴板时会改用备用复制方式，仍失败则提示手动复制。

控制台、MR 评论和 iTerm 链接给出的 CLI 命令把 token 放在环境变量 `CI_AGENT_SESSION_TOKEN` 里，而不是 `--token` 参数，这样 token 不会出现在 CLI 进程的命令行参数（进程列表）里：

```bash
CI_AGENT_SESSION_TOKEN='<one-time-token>' ci-agent attach '<task-id>' --url 'wss://robot.example.com/api/tasks/<task-id>/session'
```

仓库 CLI 用法相同：

```bash
CI_AGENT_SESSION_TOKEN='<one-time-token>' pnpm attach <task-id> --url wss://robot.example.com/api/tasks/<task-id>/session
```

CLI 连接时把 token 放在 WebSocket 握手的 `Authorization: Bearer` 头里，不出现在 URL 中；自建反向代理需要转发该请求头。旧形式 `--token <one-time-token>` 仍然可用（同时给出时以 `--token` 为准），已经复制的旧命令照常能连。命令整行仍会进入 shell 历史；不想留在历史里时，可以先 `read -rs CI_AGENT_SESSION_TOKEN && export CI_AGENT_SESSION_TOKEN` 粘贴 token，再执行不带 token 的命令。

`/session url` 重新发布当前 OAuth WebTTY 链接。AX 项目使用该命令须配置 webhook 密钥。`/session close` 终止进程并关闭 Docker 会话。AX 会话由仍拥有项目 Developer 或更高权限的会话所有者，在任务的「终端」页签关闭。

控制台「终端」页的工具栏先显示「正在建立终端连接…」，连接建立后显示「连接已建立，等待会话验证与终端就绪…」。准备时间较长时，可继续等待或尝试重新连接同一会话。终端就绪后才接收输入，准备期间的按键不会保存或补发。旧版 Docker 服务回退到直连方式，连接后即可输入。

由 MR 回复打开的独立终端页在 WebSocket 建立后显示准备状态，等会话就绪才接收输入。启动失败时，在任务详情的「运行过程」查看启动日志和会话状态。控制台会话结束或访问权限撤销后，请刷新任务查看状态，需要时重新开启会话。

Docker 容器启动终端时，RTK 和 CodeGraph 以非交互方式初始化。工具失败或启动受阻时，终端会显示相应提示。

网页终端滚动普通历史时只移动本地画面；在 agent 的全屏交互界面中，滚轮在 50 毫秒内最多发送一次导航，避免停止手势后还持续滚动很久，一次较大的滚动也不会展开成一串方向键。Ctrl、Shift 和横向滚动由浏览器处理，不会发给远端。键盘上下键、粘贴和鼠标点击保持原顺序。CLI 按原字节发送终端输入，旧式鼠标坐标和分段的中文输入不会被改写。

任务详情跟随固定尺寸终端的光标时，回答结束后会在光标上方保留更多可见输出。手动回看历史时，页面保留当前阅读位置。

登录后从任务详情连接 Docker 会话，页面会请求同步终端尺寸。镜像内置 PTY 助手时，远端确认尺寸后才恢复输入。旧镜像和独立终端链接仍使用固定尺寸。

登录后，如果 Docker Codex 终端显示「选取轮次用于 MR /ask」，请在当前轮次完成后、开始新轮次前选取它。核对预览中的输入和回答，填写问题，再通过「确认公开使用轮次」同意在 MR 回复中使用该轮次。等「复制 MR 评论」出现后，复制命令并粘贴到同一个 MR 的评论中发送。机器人生成回复期间，请保持会话开启。复制前若重新连接，请重新选取并确认轮次。

其他项目开启受控 AX 灰度时，仍路由到 Docker 的项目可以继续使用选轮续问。

## AX 部署下的控制台会话

部署启用了 GitLab OAuth，且设置了 `RUNNER_BACKEND=ax` 或 AX 灰度名单（`RUNNER_AX_PROJECTS`）时可用；其他部署调用下面两个接口一律返回 503，原因 `oauth_ax_required`。灰度名单下，只有在 AX 上跑过的任务能开这种会话，Docker 上跑的任务返回 409 `task_not_resumable`。

AX 下的 Session 运行在独立的远端沙箱里。Codex 优先接续同一任务、同一用户和同一凭证及模型服务下的会话历史归档。没有匹配归档时，服务端会核对任务发起人、凭证、模型服务和提交，再读取并校验任务的历史。源沙箱释放 AX worker 后才准备交互沙箱。校验通过后，终端会接续原会话。加入会话绑定信息后超过 8 MiB 的历史会启动新的空白会话，任务日志会记录 `source_history_too_large`。

如果源沙箱一直处于 `Suspending`，关闭会话后可能要等源沙箱到期回收。回收完成后，原任务的终端无法重开。如需继续交互，请在当前 MR 提交上重新运行任务，再从新任务开启终端。

登录后在 AX 会话中通过 HTTPS 对任务仓库或已记录的源 fork 执行 Git fetch、pull 或 push 时，Git 使用你当前的 GitLab 凭证。会话须仍处于开启状态，且你须仍拥有项目 Developer 或更高权限。凭证无法刷新或项目权限被撤回时，Git 会提示认证失败。

在控制台任务详情的「终端」页：任务已结束且有已确认的 AX 执行时，会出现「开启会话」按钮；开启后终端自动以当前 GitLab 登录连接，不需要粘贴令牌，按钮变为「关闭会话」，关闭后可「重新开启会话」。会话属于其他用户时「关闭会话」不可用。关闭后远端清理尚未确认时，页面提示「正在确认远端清理」，可重试确认关闭或刷新会话状态；一次操作结果不确定时页面不会自动重放，请先刷新状态再操作。

控制台终端支持尺寸同步时，连接后会显示「正在同步终端尺寸，暂不能输入…」，远端确认后才可输入。没有待确认的尺寸操作时，固定尺寸连接优先使用上次确认的远端尺寸，没有记录时使用 120 列、40 行。在 AX 上，浏览器用 GitLab 登录时，若首次探测确认原生进程没有控制终端，服务端重新核对会话归属和输入状态后直接使用固定尺寸接入。窗口较小时可滚动任务详情，固定尺寸的终端区域也可上下、左右滚动。输入时窗口缩小会继续显示当前光标，手动滚离光标或回看历史时会保留位置。已发出的尺寸操作结果未确认时，重新连接也不会重发该操作。

AX 控制台终端在就绪前连接失败并出现「以固定尺寸重连」时，可用同一 GitLab 登录重新接入当前会话。终端沿用当前会话上次确认的远端尺寸，尚无确认尺寸时按 120 列、40 行显示。服务端确认就绪后才接收输入。连接后会随回放和新输出滚到当前光标。手动滚开回看历史时，画面保留当前位置，键入后回到光标。另一连接调整远端尺寸时，固定尺寸连接会提示重新连接。

从任务详情首次接入时，如果这个会话没有已确认的远端尺寸，页面直接以固定尺寸连接。连接就绪后，「尝试同步尺寸」会用同一个会话重新协商；输入要等远端确认尺寸。如果协商失败，仍可用「以固定尺寸重连」。

控制台按钮调用的接口如下：

- `POST /api/tasks/:id/session/open`：请求体为空。需要该项目 Developer 及以上权限。服务端会用你自己的 GitLab 身份复核 MR 仍处于打开状态，且分支和 head 与任务一致；已有自己的 OPEN Session 时直接复用。返回 `{ "session": { "id", "status", "expiresAt", "gitlabUsername" } }`。
- `POST /api/tasks/:id/session/close`：请求体必须是 `{"sessionId": "<打开时返回的 id>"}`。关闭需要同时满足 Session 所有权和当前项目 Developer 或更高权限；sessionId 与当前 Session 不一致时拒绝，避免误关别人新开的会话。

被拒绝时响应带 `reason`：

| reason | 状态码 | 含义与处理 |
| --- | --- | --- |
| `oauth_ax_required` | 503 | 当前部署既不是 AX 也没有 AX 灰度名单，或未启用 OAuth |
| `invalid_request` | 400 | 请求体不符合上面的格式 |
| `merge_request_changed` | 409 | MR 已关闭、分支或 head 已变化，刷新任务后重试 |
| `gitlab_unavailable` | 503 | 无法向 GitLab 复核 MR，稍后重试 |
| `task_not_resumable` / `task_retiring` | 409 | 任务尚未结束、没有可接续的已确认 AX 执行，或沙箱正在回收 |
| `session_busy` | 409 | 上一次启动或清理还没结束，稍后重试 |
| `session_changed` | 409 | Session 已被关闭或换代，刷新任务 |
| `session_owned_by_other_user` | 403 | 该 Session 属于其他 GitLab 用户 |
| `cleanup_pending` | 409 | 已关闭，但沙箱、历史归档或凭证释放尚待确认；后台会继续清理 |
| `server_draining` | 503 | 服务正在重启，稍后重连 |

服务重启时，AX Session **不会**被关闭：进程留在远端沙箱，重启后重新连接即可接续；WebSocket 会以 1012「Server is restarting; reconnect」断开。已关闭或已过期的 AX Session 由服务端每 30 秒一次的对账负责停止进程、归档历史、释放凭证并删除沙箱。灰度名单下（主环境仍是 Docker）有一处例外：已打开、但还没连上终端的 AX Session 在重启时会被关闭（远端还没有进程），重启后重新开启即可。

如果 AX 上的 Claude Copilot 会话已关闭或到期，服务端确认原进程已退出，即使退出结果文件缺失，也可以完成清理。已保存的脱敏终端日志仍可查看。退出前尚未保存的最后一段输出可能无法恢复。

## 写入边界

Session 中新的、明确请求可按当前 MR 规则授权修改、Conventional Commit 和普通 push。push 前必须确认远端 source branch 未移动；禁止 force push、目标分支和受保护分支写入。MR 描述、历史评论和 `/ask` 只提供上下文，不授予写权限。
