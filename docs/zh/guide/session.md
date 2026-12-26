# 交互会话（使用者）

可以在已完成的 MR 任务里打开「终端」，也可以在 MR 评论 `/session open`。这一页说明怎么连、谁能连、以及在会话里能改什么。命令选项见 [命令参考](commands.md#session)。

Claude Code 交互会话使用默认工具权限，工具需要授权时会在终端中提示。工作区设置完成后即可使用已选模型。

## 打开 Session

在 Merge Request 评论 `/session open`。启用 GitLab OAuth 时，机器人创建受保护的 WebTTY 链接，不立即启动进程，也不在评论发布可共享的 CLI 令牌。未启用 OAuth 的开放模式 Docker 部署会在 `/session open` 时启动进程，并发布含令牌的 WebTTY 和 CLI 接入信息。会话到期或关闭前，持有令牌的人可以连接，请妥善保管。

启用 GitLab OAuth 后，进入已完成的 MR 任务，选择「终端」→「开启会话」。需要 GitLab 写入授权和项目 Developer 或更高权限。Docker 要求 MR 仍开启，提交、工作目录和保留容器仍与任务一致。Substrate 要求评审已完成且项目已启用会话。提交已更新时，请先重新评审。

任务终端在开启时绑定当前账号。断开后点「重新连接」可继续原会话，点「关闭会话」可结束进程。「重新开启会话」会创建新会话。终端输出不会写入共享任务日志。部署启用签名 Webhook 后，所有者也可以用 `/session open` 或 `/session url` 取回链接，用 `/session close` 关闭会话。

仅启用额外项目原生 MR 评审时，该次评审没有交互终端。「终端」页会提示当前无法开启会话。在 MR 另开的 Runner 会话无法接入这次评审。

管理员可为额外项目的已完成 Codex MR 评审单独开启隔离终端。工作区固定在评审提交，历史只保留到本次 MR 的差异基线，不设置 GitLab 远端。如果检出前权限被撤销或 MR 已变化，请确认权限后从最新评审重新打开。

首次连接时，只有确认信任仓库才选择信任。等待确认也计入空闲时间。服务端确认没有执行中的任务轮次、子代理和终端输入满 15 分钟时，终端提示还有 5 分钟关闭。继续输入会重新计时，心跳和调整尺寸不会。断开后重新连接沿用原截止时间，到期无人连接也会关闭。

Docker 在实际容器内检查所选 Agent 的可执行文件。缺失时请管理员安装对应的 [Agent 附加组件](../operations/agent-addons.md)或设置镜像中可用的可执行文件。

通过 MR 评论单独创建的 Docker 会话启用 OAuth 后，访问者先用 GitLab OAuth 的“Session / 写操作”档登录。首位 attach 的用户会原子绑定为该 Session 的实际用户；同一用户可重连，其他用户会被拒绝。Session 不要求实际用户等于评论发起者，但所有操作都可归属到实际登录用户。

连接断开时，「终端」会刷新服务端会话状态。仍开启的会话可以手动重连，已到期的会话显示为已关闭。

## 凭据与容器隔离

通过会话链接打开 Docker 终端时，留存容器的凭证标签必须与选定的 Agent 凭证匹配，才能复用容器。旧容器没有凭证标签时，Dev Agent 会在原工作区启动临时容器，工作区文件仍可继续使用。

Docker 配合 OAuth 时，首次 attach 才启动独立的临时 runner 容器，不复用保存后台 bot token 的 retained container。容器只获得当前用户的 OAuth access token、GitLab host 和 Git author/committer 身份：

- token 通过 Docker 额外文件描述符的 env-file 输入，不出现在 Docker argv、日志、Git remote 或 workspace；
- 容器内临时 `GIT_ASKPASS` 从环境读取 token；
- Session 环境不存在 `GITLAB_FE_PR_TOKEN` 等 bot 凭据；
- 容器和 askpass 随 Session 关闭一并删除。

会话最长两小时。GitLab 授权过期后，请重新登录再开启会话。

两小时从开启会话起算，重新连接不会延长会话有效期。

会话达到自身截止时间时，任务审计会记录该会话已过期，并保留原会话 ID、开启时间与截止时间。手动关闭或凭证更早到期仍沿用原有关闭流程。

## Web、CLI 与 iTerm

不需要可写 Session、只想看任务日志时，用[命令行观看](cli-watch.md)。

启用 OAuth 时，浏览器 WebTTY 使用 HttpOnly OAuth cookie 连接 `/api/tasks/:id/session`。登录用户可调用 `POST /api/tasks/:id/session/token` 生成五分钟有效的一次性 CLI attach token；生成新 token 会覆盖旧 token。服务端首次验证接入令牌有效时即消耗该令牌，随后才检查登录身份、项目权限并连接终端。如果接入失败且会话仍开放，请在任务详情「终端」点击「重新生成接入令牌」，使用新命令。iTerm 使用同一条一次性 CLI 命令，不需要 PAT。

Docker 独立终端链接按远端的 120 列、40 行显示。小窗口可以滚动查看历史输出。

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

`/session url` 重新发布当前 OAuth WebTTY 链接。Substrate 会话所有者可从任务「终端」页关闭会话。启用签名 Webhook 的部署也支持其使用 `/session url` 和 `/session close`，要求具备 GitLab 写入授权与项目 Developer 或更高权限。

控制台「终端」页的工具栏先显示「正在建立终端连接…」，连接建立后显示「连接已建立，等待会话验证与终端就绪…」。准备时间较长时，可继续等待或尝试重新连接同一会话。终端就绪后才接收输入，准备期间的按键不会保存或补发。旧版 Docker 服务回退到直连方式，连接后即可输入。

由 MR 回复打开的独立终端页在 WebSocket 建立后显示准备状态，等会话就绪才接收输入。启动失败时，在任务详情的「运行过程」查看启动日志和会话状态。控制台会话结束或访问权限撤销后，请刷新任务查看状态，需要时重新开启会话。

Docker 容器启动终端时，RTK 和 CodeGraph 以非交互方式初始化。工具失败或启动受阻时，终端会显示相应提示。

网页终端滚动普通历史时只移动本地画面；在 agent 的全屏交互界面中，滚轮在 50 毫秒内最多发送一次导航，避免停止手势后还持续滚动很久，一次较大的滚动也不会展开成一串方向键。Ctrl、Shift 和横向滚动由浏览器处理，不会发给远端。键盘上下键、粘贴和鼠标点击保持原顺序。CLI 按原字节发送终端输入，旧式鼠标坐标和分段的中文输入不会被改写。

任务详情跟随固定尺寸终端的光标时，回答结束后会在光标上方保留更多可见输出。手动回看历史时，页面保留当前阅读位置。

登录后从任务详情连接 Docker 会话，页面会请求同步终端尺寸。镜像内置 PTY 助手时，远端确认尺寸后才恢复输入。旧镜像和独立终端链接仍使用固定尺寸。

任务详情的「终端」页分行显示会话状态、到期时间和操作按钮。点击「重新连接」可接回现有会话。终端不再提供选轮公开引用，普通 MR `/ask` 仍可用。

## 写入边界

Session 中新的、明确请求可按当前 MR 规则授权修改、Conventional Commit 和普通 push。push 前必须确认远端 source branch 未移动；禁止 force push、目标分支和受保护分支写入。MR 描述、历史评论和 `/ask` 只提供上下文，不授予写权限。
