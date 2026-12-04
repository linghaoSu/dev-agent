# 命令行观看与接管任务

独立的 `ci-agent` 命令可以在本机终端里持续显示任务执行日志：

- `attach`：只读观看，不读取键盘输入；
- `attach` 加 Session 令牌：接入已经开启的可写 Session（见下文「接入已开启的 Session」）；
- `connect`：观看，并在首次实际输入时申请接管原任务。**接管需要部署启用 AX 运行时**（受控 Codex 运行时）；未启用时 `connect` 只能观看，见「连接并接管」。

所有命令都连接已有任务，不会创建新任务或新 Session，也不会暂停任务。

## 安装

使用部署提供的 Dev Agent 服务地址安装：

```sh
SERVER=https://ci-agent.example.com
curl -fsSL "$SERVER/cli/install.sh" | sh -s -- --server "$SERVER"
```

- 默认安装到 `~/.local/bin/ci-agent`，`CI_AGENT_INSTALL_DIR` 可改目录；不需要 sudo，本机也不需要 Node.js、Go、Docker 或 kubectl。命令不在 PATH 中时可直接运行 `~/.local/bin/ci-agent`。
- 支持 macOS（Apple 芯片与 Intel）和 Linux（x86_64 与 arm64），其它平台安装脚本会直接报错。
- 安装脚本先从同一服务读取当前版本（`/cli/VERSION`），再下载该版本的压缩包，核对 `SHA256SUMS` 中的校验和、检查包内只有一个普通文件、确认程序版本一致，最后才替换旧程序；任何一步失败都保留原来的程序。`CI_AGENT_INSTALL_VERSION` 可固定安装服务端仍提供的某个版本。
- 校验和与压缩包来自同一服务，能发现下载损坏，不能代替 HTTPS；对外部署请使用 HTTPS 地址。

也可以安装后立即连接已有任务：

```sh
curl -fsSL "$SERVER/cli/install.sh" | sh -s -- --server "$SERVER" --attach <task-id>
curl -fsSL "$SERVER/cli/install.sh" | sh -s -- --server "$SERVER" --connect <task-id>
```

`--connect` 从当前终端读取输入，不会把安装脚本本身当作输入；没有交互终端时只继续观看。

### 部署是否提供 CLI 下载

CI 构建的 Web 镜像自带 CLI 下载文件，路径为 `/cli/`（公开静态文件，不需要登录）。按文档从源码自行构建 Web 镜像、构建前没有执行 `sh cli/build.sh`（需要 Go 1.25.0）时，镜像不含这些文件，`$SERVER/cli/VERSION` 返回 404，安装脚本会提示该服务不提供命令行。控制台目前还不会显示 CLI 安装命令，请按本页的命令安装。

npm 包形式的分发由维护者另行发布，本页不提供包名；有发布时以发布说明为准。

## 配置 remote

保存服务地址后，可以省略后续命令里的 `--server`：

```sh
ci-agent remote add test https://ci-agent.example.com
ci-agent remote use test
ci-agent remote list
ci-agent attach <task-id>
ci-agent connect <task-id> --remote test
```

第一个添加的 remote 自动成为当前地址；`--remote <name>` 为单次命令选择其他地址，显式的 `--server` 优先。配置文件在系统用户配置目录下的 `ci-agent/remotes.json`（`CI_AGENT_CONFIG` 可指定其他文件），权限 0600，只保存地址，不保存任何令牌、GitLab 或模型凭据。

## 连接观看

从控制台任务详情复制任务 ID：

```sh
ci-agent attach <task-id> --server https://ci-agent.example.com
```

- **未启用 GitLab OAuth 的部署**（例如按原配置运行的 Docker Compose 单机）：命令直接读取任务日志，不需要配对。
- **启用 GitLab OAuth 的部署**：命令先尝试直接读取；服务端要求登录时，命令显示授权地址（`Verification URL:`）与配对码（`Approval code:`）并打开授权页面。用 GitLab 登录后，核对页面与命令行的配对码一致，点击「允许只读观看」。授权后命令行持续显示该任务的日志。服务端在短时间内收到过多配对请求时会暂时拒绝新配对，过一会儿重新运行命令即可。

需要项目 Reporter 及以上权限。授权只对这一个任务有效，GitLab 与模型凭据始终留在服务端，命令行只在内存中持有授权，不写入文件。任务结束后，命令读完剩余日志再退出；Ctrl-C 可以随时退出观看，任务不受影响。

在没有图形界面的机器上，加 `--no-browser`，然后在已登录 GitLab 的浏览器中打开命令显示的授权地址并核对配对码：

```sh
ci-agent attach <task-id> --server https://ci-agent.example.com --no-browser
```

`--once` 只读取一页授权后的日志就退出，用于排查。不要把配对码、授权地址或终端输出里的授权信息贴到评论或日志里。

### 重新连接

配对需要在 5 分钟内完成，观看授权 15 分钟有效。授权过期、GitLab 退出登录或项目权限变化后，重新运行命令并配对；配对结果不确定时也应重新运行。暂时的日志读取失败会自动重试最多 4 次。

## 输出格式

`attach` 和 `connect` 默认把 Codex 的 JSONL 日志整理成可读文本：

- 命令开始时显示一行灰色的 `$ <命令>`，随后显示命令输出；命令以非 0 状态结束时显示 `exit N`。
- 助手回复按段落显示。
- 回合开始和结束显示分隔行（`── 回合开始 ──`、`── 回合结束 ──`），错误显示为 `错误：<原因>`。
- 控制模式变化单独一行显示：`… 正在申请接管（REQUESTING）`、`▶ 已接管（HUMAN）`、`… 正在交还（RETURNING）`、`◀ 已交还，恢复自动执行（AUTO）`（只在启用 AX 运行时的接管流程中出现）。
- Token 用量记录不显示；其他平台日志带 `[system]`、`[gitlab]`、`[stderr]` 等前缀；不是 JSON 的输出原样显示。

只有标准输出是终端时才使用颜色；设置 `NO_COLOR` 或把输出重定向到文件时不带颜色。日志中的控制字符一律转义显示，日志内容不能改变本机终端状态。

排查问题时加 `--raw`，逐行输出服务端原始日志：

```sh
ci-agent attach <task-id> --raw
```

## 接入已开启的 Session

在控制台任务的 Session 面板生成 CLI 令牌后，复制「CLI 接入」命令。命令把一次性令牌放在环境变量里，形如：

```sh
CI_AGENT_SESSION_TOKEN='<one-time-token>' ci-agent attach '<task-id>' --url 'wss://ci-agent.example.com/api/tasks/<task-id>/session'
```

- 令牌 5 分钟内有效、只能用一次；失效或连接失败后请重新生成。
- 命令行客户端把令牌放在 WebSocket 握手的 `Authorization: Bearer` 请求头里，不放进 URL；自建反向代理需要转发该请求头。
- 不想让令牌留在 shell 历史里时，先用 `read -rs CI_AGENT_SESSION_TOKEN && export CI_AGENT_SESSION_TOKEN` 粘贴令牌，再执行不带令牌的命令；也可以把令牌写进只有自己可读的文件，用 `--token-file <文件>`。
- 旧写法 `--token <令牌>` 仍然可用，但令牌会出现在进程列表和 shell 历史里，命令行会提示不推荐。

服务端确认 Ready 之前不读取或发送输入；确认后进入终端模式，并丢弃准备期间积压的按键。Ctrl-] 只断开本机终端，Session 与其中的进程继续运行；退出后恢复本机终端状态。EOF 只结束输入，仍可看到输出。

## 连接并接管（需启用 AX 运行时）

```sh
ci-agent connect <task-id> --server https://ci-agent.example.com
```

`connect` 先像 `attach` 一样显示原任务输出。空行、只含空白的输入和输入结束（EOF）都不会申请接管，原任务照常自动执行。

**接管需要部署启用 AX 运行时**：只有部署装配了受控 Codex 运行时，服务端才会提供接管配对与控制接口。 Docker 作为主后端时，仅 AX 灰度名单内且首次领取走 AX 的合格 Codex 任务可接管。未启用时（目前的默认部署即如此），首次实际输入后命令显示 `ci-agent: control pairing unavailable`，这一行不会发送，观看照常继续；CLI 不会为此创建新的执行。

在启用了 AX 运行时的部署上：

- 首次输入实际文本时，命令显示独立的接管配对码并打开浏览器；核对后点击「允许接管当前任务」。等待授权期间原任务输出仍可见。
- 接管要求：原任务的执行用户、项目 Developer 及以上权限、GitLab 写权限的 OAuth 授权；任务须为 Codex 任务且有可用的受控运行绑定。只读观看的授权不能提升为接管。
- 接管确认后，输入的文本在原任务的会话和工作区执行。
- `/return`：明确交还控制，原任务沿同一会话和工作区继续自动执行。确认通常需要约 1 分钟，期间命令显示 `等待服务端确认交还…`（接管时为 `等待服务端确认接管…`）。
- `/detach` 或 Ctrl-C：只断开命令行，不停止进程、不交还控制。已接管时请先 `/return` 再退出。
- 等待确认期间新的输入不会排队，命令会提示确认后再输入；响应丢失时只查询原操作，不会自动重发文本。控制授权过期或失效时命令停止等待并提示 `控制授权已过期或失效，操作未重发；请重新运行 connect 查看结果`；操作被明确拒绝时提示拒绝，输入不会重发。
- 本机只在系统用户配置目录的 `ci-agent/control/` 下保存连接标识、操作标识和内容哈希（权限 0600），不保存输入文本或授权。

## 与其他入口的关系

浏览器 WebTTY、iTerm 链接与原有的 Node 版 Session 脚本（`pnpm attach`）继续按[交互会话](session.md)的说明使用。命令行观看不打开 Session、不暂停任务，也不改变任务的控制模式。
