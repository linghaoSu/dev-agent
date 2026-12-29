# 使用 Compose 部署 Dev Agent

## 发布版快速安装 {#release-setup}

在独立的 Linux amd64 主机上安装 Docker Engine、Compose v2、Buildx、Git、Bash、curl、jq 和 OpenSSL。Server 能访问宿主 Docker socket。用反向代理提供 HTTPS 和 WebSocket 转发，默认 Web 端口仅绑定到本机。先准备 GitLab OAuth 应用和机器人账号，权限见[部署配置](../guide/getting-started.md#准备-gitlab-权限与部署配置)。

打开含 `deployment-manifest.json` 的[官方发布页](https://github.com/linghaoSu/dev-agent/releases)。复制说明里的 `tag=…` 赋值命令，使用该标签附带的手册。旧版请先核对对应检出目录支持哪些命令。引导使用 Linux 的 `flock` 避免与日版更新同时运行。设置 `tag` 后在空目录执行以下命令。

```bash
git clone --depth 1 --branch "${tag:?Set tag to a release tag}" https://github.com/linghaoSu/dev-agent.git dev-agent &&
  cd dev-agent &&
  bash deploy/release.sh guide "$tag"
```

1. 选择在部署主机的 **Docker** 运行任务容器，或使用**已有 Substrate 集群**。两种方式都用 Compose 部署服务。项目执行路由由管理员另行配置。
2. 全新安装时输入 `new`。升级官方版时，先按下文备份并排空任务，再在新检出目录输入旧 `deploy/.env` 的绝对路径。复制旧配置前，引导通过 [Compose config](https://docs.docker.com/reference/cli/docker/compose/config/) 的 `--no-path-resolution` 检查相对挂载。当前目录已有配置时跳过初始化。遇到中断的日版更新，先核实实际镜像、迁移和健康状态，再归档中断记录。
3. 在部署机上用私有编辑器补齐列出的缺失字段，输入 `check` 预检。接入[外部集群](./substrate-external)时提供 Control 地址和私有凭据目录，核对证书域名及授权的 Atespace。输入 `connect` 后只读查询通过才保存新连接。核对[网关与浏览器目标](./substrate-egress)，签名回调需在启动后用任务验证。
4. 核对四个发布镜像的摘要和单独拉取的 Redis 镜像。待执行的 Prisma 迁移可能改变表结构和已存数据。输入 `up` 启动，直接回车会保留已保存的配置并退出，再次运行同一命令即可继续。需要并行预拉时，可在这里退出，再按下文使用带标签及 `--prepull` 的 `up` 命令。

继续安装时，引导会再次检查挂载。使用自定义镜像（含单独指定的 Runner 或扩展镜像）、相对路径挂载或私有 Compose 文件时，请按下方手工步骤核对。启动后可用 `bash deploy/release.sh targets` 离线列出服务端与浏览器的访问目标。

### 分步执行

自动化部署或使用尚未提供引导的发布版时，在对应检出目录从 `bash deploy/release.sh init "$tag"` 开始。

初始化会核对发布仓库、标签、当前提交和四个镜像摘要，生成数据库口令、Webhook 密钥和令牌加密密钥。文件 `deploy/.env` 权限为 0600，重复执行会保留原文件并退出。编辑该文件，填写 `PUBLIC_BASE_URL`、`GITLAB_URL`、机器人令牌和用户名、OAuth 客户端 ID 和密钥。启动脚本以文件里的核心镜像、数据库、GitLab、站点地址和端口配置为准，避免当前终端的同名变量改变迁移目标或登录凭据。妥善备份密钥，不要上传配置文件。

使用[现有 Substrate](./substrate-external)时，填完 GitLab 配置后运行一次 `connect`。只用 Docker 时跳过这一步。

```bash
bash deploy/release.sh up "$tag"
```

带标签运行 `up` 时，脚本在拉取镜像和数据库迁移前，将 Compose 实际生效的镜像与发布清单逐一核对，包括 Runner 和 `docker-capture` 复用的 Server 镜像。只做配置和连接预检可运行 `bash deploy/release.sh check "$tag"`。两条命令都会对已接入的外部控制面执行只读查询，配置评审路由后还会检查出口规则和签发方密钥。预检可能拉取 Server 镜像。

启动命令会拉取镜像（含 Runner）、启动 PostgreSQL 和 Redis、执行数据库迁移，再启动完整服务栈。Server 的 `/healthz` 和 Web 的 `/` 均须返回 HTTP 200。失败时排查后重新执行 `up`。切回旧镜像不会撤销迁移。首次安装后请[接入项目并验证审查](../guide/getting-started.md#connect-project)。

要检查从 Web 到 Server 的完整链路，请访问 Web 端口的 `/healthz`。Web 会把该请求转发给 Server。即使 Server 不可用，首页仍可能正常加载。Compose 替换 Server 后，Web 会通过 Docker DNS 自动刷新地址。单实例 Server 重启期间，请求仍可能短暂中断。

## 升级官方发布版

同机升级时，`guide` 保留现有配置和用户自定义项。缺少机器人或 OAuth 必填字段时，仅编辑引导在新目录中提示的临时副本。预检前退出会删除临时副本。通过预检后，更新的配置保存在 `deploy/.env`。如果缺少数据库配置、令牌加密密钥或 Webhook 密钥，需先恢复原设置。

沿用同一主机和 Compose 项目名 `dev-agent`。将 `tag` 设为目标发布标签。从旧目录的上一级执行以下命令，在旁边**新建目录**，保留运行中的安装。

```bash
previous="$PWD/dev-agent/deploy/.env"
git clone --depth 1 --branch "${tag:?Set tag to the new release}" https://github.com/linghaoSu/dev-agent.git dev-agent-next &&
  cd dev-agent-next &&
  bash deploy/release.sh upgrade "$tag" "$previous"
```

`upgrade` 复制原配置，只替换 `init` 写入的四个官方镜像摘要。发布清单与连接预检通过后才创建权限为 0600 的 `deploy/.env`，保留密钥、绝对路径挂载和外部路由，拒绝覆盖已有文件。使用自定义镜像、相对路径挂载或私有 Compose 文件时，按下方手工步骤升级。省略标签的 `check` 和 `up` 会保留自定义镜像并跳过发布清单比对。

向 `upgrade` 或 `guide` 提供旧配置文件时，预览会对照该文件与已核验发布版的四项镜像摘要，并提示其余文本是否变化，包括在临时副本上补填的设置。Compose 默认值的变化需另行核对。挂载数量对照来自现有 Server 容器和候选 Compose 配置。显示 `unknown` 表示缺少原挂载记录，继续前请私下核对原路径。

将恢复记录与版本信息一起保管。安装脚本不会创建或验证备份。

1. **切换前**暂停接单并排空任务。验证 PostgreSQL 快照，记录时间和 SHA-256，保存对应配置、密钥及持久化目录。
2. **服务回退**前先确认旧版兼容当前数据库结构和数据，再恢复旧版镜像、配置与挂载。
3. **数据库迁移后**先另存一份当前快照。切换镜像不会撤销数据库变更。若要恢复迁移前的数据，先在隔离环境演练恢复升级前的备份。[核对后续写入及已撤销的授权](./disk-and-images#确认恢复点与影响范围)，验证服务健康和任务回执后再开放流量。

在部署机执行 `bash deploy/release.sh check "$tag"`，可查看排队及运行中的任务、未关闭的会话、待完成的悬停索引回填和未完成的 Prisma 迁移数量。该命令只读查询随服务部署的 PostgreSQL，不输出项目或任务明细。切换前逐项等待或处理，已回滚的迁移不计入阻塞项。

排空期间可以用 `upgrade` 准备配置。引导、带标签的 `up` 及 `nightly` 会在切换服务前复查，期间仍需暂停接单。首次安装时没有数据库卷可以继续。旧卷存在但数据库已停时，先启动原 PostgreSQL 服务再复查。外部或自定义数据库需手工确认以上各项，再按不带标签的步骤操作。

新目录放在旧检出目录之外。已有 Server 容器时，安装脚本会在运行探测或切换前，对比现有容器与候选 Compose 配置里的凭据和工作目录挂载。目录缺失或挂载变化时停止升级。请恢复原挂载，计划迁移时另行人工核对。检查只读取挂载信息，仍需确认凭据内容完整。

执行过 `docker compose down` 后，可能已无法读取旧容器的挂载位置。向 `guide` 或 `upgrade` 提供旧配置时，安装脚本会在探测 Control 前逐一检查候选凭据目录和工作目录是否存在。请在本机对照备份核实原位置，先恢复缺失挂载再重试。新建空目录会掩盖凭据丢失。首次安装仍可正常初始化目录。

核对数据库和挂载路径。备份 PostgreSQL、凭据和持久化目录，暂停接单，等任务与会话结束后在新目录执行 `bash deploy/release.sh up "$tag"`。保留旧目录供回退。切回旧版前确认数据库结构兼容，必要时恢复备份。外部 Substrate 由集群管理员[单独升级](./substrate-external)。

历史副本应保持离线。正常启动可能恢复排队写入、报告和 Webhook。先[核对已批准的 MR 实施记录和项目权限](./disk-and-images#离线核对历史-mr)，再决定哪些事项需要人工处理。

### 在隔离接收端演练新主机迁移

在独立主机演练，源实例保持不变。还有未结执行时，保留原 Control 地址和 Atespace，交由原集群管理员核销。接收端使用独立数据库、卷、测试凭据、隔离的 Substrate 环境和受限回调。不要让演练实例接管原任务。

| 准备项 | 处理方法 |
| --- | --- |
| 可复制 | 已核验的发布标签、清单、Compose 模板及不含密钥的设置。复核主机地址、回调和项目范围，使用隔离项目替换源项目。 |
| 需重新挂载 | 工作目录、技能库、浏览器产物目录和自定义 `PROVIDER_AUTH_DIR`。按需为 Agent 和 Substrate 准备独立的凭据目录及证书，复核绝对路径和只读权限。 |
| 需单独保管 | 源 `deploy/.env`、令牌加密密钥与数据库备份。不要将生产凭据、队列或活动卷接入演练。另行[核对恢复副本](./disk-and-images)。 |

空白机在目标标签运行 `bash deploy/release.sh guide "$tag"`，仅启动隔离服务。已部署的接收端使用带接收端检查的同版 Server，先备好发布、扩展和 Redis 镜像，暂停接单并备份接收端。按以下命令核对。

```bash
bash deploy/release.sh targets --routes
bash deploy/release.sh check "$tag" --receiver
```

预检核对发布元数据、本机镜像、挂载、Docker 网络和迁移历史。临时 Server 禁止拉取镜像，不执行迁移、不创建 Actor、不更改路由。遇到多个问题，先处理唯一的 `NEXT`，再运行 `Recheck` 返回只读预检。配置或挂载由部署人员核对，授权交给集群管理员，网络交给网络管理员，版本和镜像交给发布人员。未结执行或迁移优先交给数据库和原集群管理员。

已有接收端需要更新候选版本时，`bash deploy/release.sh up "$tag" --receiver` 会重做预检并在接收端执行迁移和启动服务。该操作不转移源实例流量。必需镜像或扩展回执缺失、未结执行或迁移、迁移文件缺失、必需的 Control、签发方或评审回调核验失败都会阻止启动。

**切换条件**　恢复接收端的隔离测试入口。在获准的临时项目使用同一合成提交，分别按 Docker、Substrate 路由运行一次新的[草稿 MR 首评](../guide/onboarding)。登录接收端，分别读取 `GET /api/tasks/<id>?expectedBackend=docker` 和 `GET /api/tasks/<id>?expectedBackend=substrate`。记录本次演练的新任务 ID，核对项目、MR、提交、实际执行端、完成状态及 GitLab 回写。历史记录、托管 CI 回执、匿名 401 和健康检查均不足以证明通过。任一端缺证或失败时，保留原实例。仅在两端均通过且原任务核销后，再安排暂停接单、备份与人工切换流量。

已配置评审的项目会对比最近一次普通 Codex 首评的执行回执与新任务路由。权限允许时，还会只读核对原 Actor 模板的镜像和回调。升级时出现 `CHANGE` 可能符合预期。没有样本、模板已回收或查阅受限时标为 `UNTESTED`。Control 的 TLS、签发方密钥和匿名回调只从 Server 核验。集群管理员仍需确认节点缓存、网关出口和签名回调，项目维护者需验证浏览器访问和下一次任务的实际执行端。可[单独查看目标或路由](./substrate-egress)。

### 整组预拉主镜像和扩展镜像

在两条带标签的命令末尾加上 `--prepull`，一次最多并行拉取四个镜像。

```bash
bash deploy/release.sh upgrade "$tag" "$previous" --prepull
# 核对配置、完成备份并排空旧服务后再启动。
bash deploy/release.sh up "$tag" --prepull
```

脚本将发布清单中的四个摘要、各 Agent 的 Runner 覆盖镜像、`CODING_AGENT_ADDONS` 中的 Docker 和 Substrate 镜像合为一份拉取清单。使用配置文件里的镜像设置，忽略终端同名变量。更新扩展摘要前请单独[验证回执](./agent-addons)。缺少摘要、使用可变引用或拉取失败时，脚本不会写入新配置或切换服务。省略该参数可沿用原拉取顺序。

Compose 主机按完整引用去重准备 Docker 镜像，重试时复用本机摘要完全一致的 `linux/amd64` 镜像。Redis 作为 Compose 依赖单独拉取。集群管理员可同时[预热全部目标节点](../../development/ax-runtime#routing-and-sessions)。逐节点核对本次发布、角色和摘要均正确后，在新目录生成私有回执 `deploy/.substrate-prewarm.json`。下例为合成数据。

```json
{"tag":"v0.0.0-nightly.20270101","commit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","workers":{"worker-a":[{"addon":"addon-ink","role":"substrateAnthropicImage","image":"registry.example.invalid/ink-review@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}]}}
```

接收端核对标签、提交和所列每个节点的全部扩展 ID、角色字段（`substrateAnthropicImage`、`substrateGeminiImage` 或 `substrateGeminiSession`）及镜像摘要。只有一个角色时兼容旧版镜像引用列表。回执缺失、不匹配或切换前发生变化时保留运行版本，待管理员确认后重试。节点清单与回执真实性由集群管理员负责。Compose 主机不会拉取集群内引用。外部 Substrate 角色镜像和路由仍单独升级。

只要有扩展配置了 `pilot`，安装脚本就先准备已验证的 Server 镜像。在禁网、只读、无宿主挂载的容器中，Server 通过标准输入接收扩展列表并核对试点审批。设置 `pilot.enabled=false` 后，保留两版镜像引用，直到使用原摘要的任务全部结束。脚本会准备两版 Docker 镜像，重试时复用已缓存的镜像。

试点评审镜像与稳定版引用不同时，在每个节点的回执中保留稳定版条目，并用同一扩展 ID 追加角色 `pilot.substrateGeminiImage` 或 `pilot.substrateAnthropicImage` 和对应的完整镜像引用。两版引用相同时只需保留稳定版条目。审批核验失败或节点回执不完整时，脚本会停止切换。

启用 AGY 终端时，逐节点核查终端镜像的两项标签，并在回执中写入 `substrateGeminiSession.image` 的完整摘要和下列标签。终端镜像的摘要必须与稳定版、试点版的 Docker 和评审镜像摘要分别不同。

```json
{"addon":"addon-agy","role":"substrateGeminiSession","image":"registry.example.org/agy-terminal@sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc","labels":{"io.dev-agent.agy-session":"v1","io.dev-agent.agy-cli.version":"1.6.4"}}
```

**Compose release installation** 使用合成回环仓库，串行、并行各测五轮冷缓存拉取，按共享层摘要配对。任务摘要列出总耗时、GET 响应字节数与失败率，`release-pulls-serial` 和 `release-pulls-parallel` 制品保留共享层每次 GET 的耗时。五组都成功、并行均更快且传输量未增加，并在目标网络复现后再采用并行方式，否则保持原策略。

## 运维手册

| 操作 | 最短路径 | 核验依据 |
| --- | --- | --- |
| 首装 | 在对应标签的检出目录运行 `bash deploy/release.sh guide "$tag"`。选择执行端，输入 `new`，在本机私下补齐缺项，依次输入 `check` 和 `up`。 | Server 与 Web 均返回 HTTP 200。另行核对[草稿 MR 首评](../guide/onboarding.md)。 |
| 同机升级 | 备份并排空任务，在新标签的独立检出目录运行引导，输入旧配置路径。若有缺项，仅补齐临时副本中列出的字段。 | 遇到不兼容布局或未完成的更新时停止。确认旧配置未变、挂载一致后再输入 `up`。 |
| 部署失败 | 暂停流量，保留原实例和中断记录。先核对镜像、迁移和未结任务。 | 切回镜像无法还原数据。先[离线核对备份](./disk-and-images.md)，取得批准并隔离演练后再恢复。 |
| 项目路由 | 在已部署目录运行 `bash deploy/release.sh targets --routes`，逐项核对评审、实施和会话配置。 | 路由输出只预览配置，再用[新任务核对真实执行端](./substrate-egress.md)。 |

在 **Compose release installation** 中查找同一日版标签、提交和清单摘要对应的 `published-guide` 成功记录。该作业在干净主机使用合成 GitLab 设置安装 Docker 版本。日版接收作业另行核验双端评审。**Compose release rollback** 使用固定版本和隔离快照。跳过的步骤仍待验证，人工独立走查需单独记录。

### 替换旧示例

| 旧示例 | 现行入口 |
| --- | --- |
| `GITLAB_TOKEN`、`BOT_USERNAME` | `GITLAB_FE_PR_TOKEN`、`GITLAB_FE_PR_TOKEN_NAME` |
| `MR_REVIEW_TRIGGER_FIELD`、`PLANNOTATOR_ANNOTATION_MODE` | `MR_REVIEW_TRIGGER`、`PLANNOTATOR_MODE` |
| `CODEX_BIN`、`CLAUDE_BIN`、`OPENCODE_BIN` | `CODEX_EXECUTABLE`、`CLAUDE_EXECUTABLE`、`OPENCODE_EXECUTABLE`。对应宿主机变量的 `_BIN_HOST` 后缀也要改为 `_EXECUTABLE_HOST`。 |
| `REVIEW_VIEW_MAX_CHANGED_LINES`、`REVIEW_VIEW_MAX_FILES` | 用 `REVIEW_VIEW_BATCH_MAX_CHANGED_LINES` 和 `REVIEW_VIEW_BATCH_MAX_FILES` 设置整理批次大小。 |
| AX 路由与 `TASK_CONTROL_ENABLED` | 先核销历史执行，再移除旧开关，配置 Docker 或[原生 Substrate](./substrate-external.md)。 |
| Selenium 会话 | [迁移到 Playwright](./browser-preview.md#migration)。旧会话无法续接。 |
| Cursor 选择项 | 改用受支持的 Agent，迁移前先核对并处理历史记录。 |
| 用 `PUT /api/auth-sources/:agent` 写入 API Key 或 OAuth | 由所有者在控制台[验证凭证并绑定](./auth.md)。 |

### 延伸阅读

- [认证与凭证](./auth)
- [磁盘、镜像和回滚](./disk-and-images)
- [任务与会话](./task-control)
- [Webhook 投递](./webhook-inbox)
- [浏览器预览](./browser-preview)
- [接入外部 Substrate 控制面](./substrate-external)

## 项目工具缓存与私有镜像 {#project-tools}

每个项目的 Docker 派生镜像和 Substrate ROOTFS 快照分别计量。每个后端默认可用 20 GiB，闲置 14 天后回收，平台上限分别为 100 GiB 和 30 天。参数使用正整数，显式设置的默认值不能超过上限。请保留 Server 的 `GITLAB_USER_TOKEN_ENCRYPTION_KEY`，以便读取已保存的工具安装命令。

Docker 派生镜像保存在 Runner 使用的 Docker Engine 上，使用同一引擎的任务可复用。计量采用每个派生镜像报告的完整大小，共享层会重复计算。工具镜像需要提供 `/bin/sh`。Docker 提交镜像时会遗漏卷内的文件，因此不支持声明了 `VOLUME` 的工具镜像。

Substrate 按预热前后 ROOTFS 的可用空间变化加上父版本大小估算用量。两端的计量结果都可能与磁盘实际占用不同。回收时先处理到期版本，再按最近使用时间从早到晚清理，跳过正在使用的版本，因此用量可能暂时超过上限。

当 Substrate 仅返回卷快照或恢复失败时，任务会在干净的 Actor 中重新预热并验证。验证成功后记录为缓存未命中，继续执行，临时 Actor 不会发布为共享快照。

将以下字段合并到私有 Compose 配置的 `server` 服务，修改后重新创建该服务。只用公开镜像时可省略凭证配置和目录挂载。

```yaml
services:
  server:
    environment:
      CI_AGENT_PROJECT_TOOL_DEFAULT_MAX_BYTES: '21474836480'
      CI_AGENT_PROJECT_TOOL_MAX_BYTES: '107374182400'
      CI_AGENT_PROJECT_TOOL_DEFAULT_IDLE_DAYS: '14'
      CI_AGENT_PROJECT_TOOL_MAX_IDLE_DAYS: '30'
      CI_AGENT_PROJECT_TOOL_PULL_CREDENTIALS: >-
        [{"id":"team-pull","projectId":42,"repositoryPrefix":"registry.example.invalid/team","dockerConfigDir":"/run/secrets/team-pull"}]
    volumes:
      - /etc/dev-agent/team-pull:/run/secrets/team-pull:ro
```

在挂载目录的 `config.json` 中为 `auths["registry.example.invalid"].auth` 配置仅有拉取权限的凭证。请将目录放在任务工作区之外，避免打入镜像。使用 Substrate 时还需单独为节点授予拉取权限。项目 42 的 Maintainer 可以为 `registry.example.invalid/team` 下的镜像绑定 `team-pull`。控制台只显示凭证 ID 和仓库前缀。

### Substrate 工具路由

请同步更新 Manager 和 Runner 镜像摘要。每条启用工具的评审路由都需要新版 `images.codex`，其中须包含 `/usr/local/bin/project-tool-host`。任务 Runner 须提供 `project-run`，对应的 Manager 须支持工具套接字。

无需开启交互式 Session。将以下顶层字段与 `review` 并列写入 [Substrate 部署配置](./substrate-external)，仅需 mTLS 证书和密钥，无需配置 Session 镜像或能力密钥。省略 `projectToolRouter` 时复用已配置的 Session 路由。两者都没有时，Substrate 工具环境不可用。

```json
{
  "projectToolRouter": {
    "routerOrigin": "https://tools.example.invalid",
    "routerCaFile": "/run/secrets/substrate/router-ca.pem",
    "routerCertFile": "/run/secrets/substrate/router-client.pem",
    "routerKeyFile": "/run/secrets/substrate/router-key.pem"
  }
}
```

请把凭证文件只读挂载到 Server。路由地址填写不带路径的 HTTPS 源，文件路径填写容器内绝对路径。Server 启动时检查文件可读性，每次为新 Actor 建立通道时重新读取。独立配置优先，指定的文件不可读时会阻止启动。请确保路由能访问工具 Actor 的 80 端口，并为平台授予创建和删除私有 ROOTFS 标签的权限。

## 任务浏览器 {#task-browser}

任务浏览器统一使用 Playwright。需要页面验证时，请[配置 Docker 浏览器策略](./browser-preview)或 Substrate 的 Playwright 模板。没有浏览器策略的项目仍可执行静态审查。Docker 浏览器的 HTTP 正向代理与模型出口代理、集群出口网关各自配置。

已使用浏览器的部署请在升级前[迁移配置并核对历史录像](./browser-preview#migration)。

## 从发布安装镜像

发布作业会先匿名读取每个镜像摘要对应的 OCI 清单，再上传部署清单。首次发布 GHCR 包时，请在核对镜像内容后，从 Package settings 设为公开，再重跑失败的发布作业。[GitHub 镜像包可见性说明](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility#configuring-visibility-of-packages-for-your-personal-account)

GitHub Release 提供 `deployment-manifest.json` 时，对照发布本身核验仓库、标签、源码提交和不可变镜像引用。将同一份 manifest 的镜像引用填入 `SERVER_IMAGE`、`WEB_IMAGE`、`RUNNER_IMAGE` 和 `POSTGRES_IMAGE`。在 Compose 主机拉取四枚镜像，其中 Runner 不对应 Compose 服务：

```bash
manifest=/path/to/verified/deployment-manifest.json
for component in server web runner postgres; do
  image=$(jq -er ".images.$component" "$manifest") || exit 1
  docker pull "$image" || exit 1
done
```

使用[源码部署的数据库、迁移和健康检查步骤](../guide/getting-started.md#启动并检查服务)。升级前备份 PostgreSQL、凭证和持久化目录，留好原镜像引用并验证迁移兼容性。更换应用镜像并不会撤销数据库迁移。

从曾支持 Cursor 的版本升级前，选择受支持的默认 Agent，同时检查部署默认值及控制台已保存的选择。如果数据库仍有 Cursor 任务、会话、用量、凭证、绑定或偏好，迁移会报错并回滚。请先备份并单独处理这些数据，再重试迁移。

`docker-capture` 服务复用 Server 镜像，在 `server` 容器重启时继续捕获符合条件的 Docker 审查执行。单独重启 API 时，只重启 `server` 服务，让捕获端继续运行并写完私有回执。两个服务共用已有的工作区挂载。

### 重启前排空

整栈升级前，等待在途任务结束，请终端使用者先关闭会话。确认实例空闲后再执行迁移和替换 `docker-capture`。原终端连接不会迁移到新的 API 进程。

Server 收到 SIGTERM 或 SIGINT 后，停止从两个队列接单、回放 Webhook 和调度新任务。新 Webhook、API 写入和新终端连接会收到 HTTP 503 和 `Retry-After`。在途执行器的回调、取消任务及关闭终端仍按原有权限校验。Substrate 断开本地观察，保留远端执行供恢复。Docker 等待在途任务完成，不向执行器发送取消请求。Worker 有 50 秒收尾，其中 GitLab 写回预算为 45 秒。Server 总退出时限为 65 秒，Compose 等待 75 秒。

在 Server 日志中确认 `Server drain complete`。超时会报错退出并保留未完成的任务认领记录，重试写入前先核对任务日志和归属。新进程启动时先核对旧会话、恢复符合条件的任务并按剩余等待时间安排回写重试，再消费队列和接收请求。重新连接终端前请检查会话状态。

### 每次合入的 Dev 版本

产品变更合入 `main` 后，通过 CI 和镜像核验即发布 `v0.0.0-dev.<完整提交 SHA>` 预发布版。部署测试实例时，使用该标签及其 `deployment-manifest.json` 中的不可变镜像摘要。纯文档变更走文档流水线。

### 每日测试镜像

GitHub Actions 每天北京时间 02:17 从 `main` 开始构建。预发布标签为
`v0.0.0-nightly.YYYYMMDD`，日期取该次运行创建时的上海日期。重跑沿用原日期和原提交。
若定时运行错过，维护者可在 `main` 手动运行 **CI and release images** 并勾选
**Publish the verified nightly from main**。发布清单中的产品镜像全部通过核验后才公开发布。
与稳定版相同，`images` 包含 `server`、`web`、`runner` 和 `postgres` 四个核心镜像。旧清单中的 `ci-tools` 无需部署。

Nightly 用于测试部署，不会成为最新稳定发行版。选择和部署镜像仍须经过目标环境原有审批。

#### 隔离环境自动接收日版

仅在获批且没有在途任务的**独立测试主机**上按前文初始化。保留同一工作目录和已审核的 Compose 文件，用定时任务从仓库根目录执行 `bash deploy/release.sh nightly`，例如每天北京时间 05:00 和 07:00 各执行一次。此命令只更新镜像摘要，需要新 Compose 配置的版本请手工升级。

脚本从 GitHub 选择上海当天已公开的预发布版，核对标签提交、清单 SHA-256 和镜像摘要，再执行整组预拉。公开列表为空或完整列表中没有当天标签时，保留当前安装。无权访问、响应无效或来源不明的 HTTP 404 会让任务失败，请排查 API 可见性和连接。

脚本通过 Linux `flock` 防止并发更新。启动服务前将标签、提交和清单摘要写入 `deploy/.nightly/pending`，Server 和 Web 健康检查均通过后才替换 `deploy/.env`，并将记录移到 `current`。同日重试会跳过已部署的版本。存在 `pending` 时暂停后续更新，先核实实际容器与数据库迁移状态，人工恢复配置并归档该记录后再继续。

定时流水线首次公开当天日版并发布已签名的 Substrate 镜像后，**CI and release images** 会调用 **Compose release installation**。每天在全新的 GitHub 托管运行器上保留运行中的公开基线。候选版使用独立的临时空库执行迁移，随后由 Docker Runner 与已验签的 Substrate Codex 监督进程运行同一合成评审。缺少扩展或首评失败时在切换前停止。双端通过后只切换一次，确认同日重试跳过部署，再次验证上线后的双端首评。回执保留旧版镜像 `previousImages`、候选验收结果 `candidate` 和切换后的任务结果 `firstTasks`。

从可信且通过验收的回执取出 `sha256:…` 格式的清单摘要，运行 `bash deploy/release.sh nightly --expect-manifest "$digest"` 可在原有发布核验之外锁定这份清单。缺失或更换清单时停止更新。合成评审仅在托管运行器中执行。开始切换后，仍需按前述步骤处理迁移和中断恢复。

验收时按上海日期连续三天各取一份 `nightly-receiver-schedule-*` 产物，核对 `nightly-receipt.json` 中的 `activatedAt` 换算成上海日期后与标签一致，并检查提交、清单摘要、跳过重试及双端首任务结果。产物保留 30 天，缺一天就重新计数。手动演练请在 `main` 运行 **Compose release installation**，填写已公开的 `nightly-tag`。演练按标签日期回放，产物前缀为 `nightly-receiver-workflow_dispatch-*`。手动回放和 PR 模拟日期均不计入连续天数。

## 用 Plannotator 增加文档批注

标准服务端已经提供内置审批。若需要互动批注，从核验过的发布 digest 构建派生服务端，并在构建任务中检出 manifest 对应的提交：

```bash
manifest=/path/to/verified/deployment-manifest.json
test "$(git rev-parse HEAD)" = "$(jq -er .commit "$manifest")" || exit 1
base=$(jq -er .images.server "$manifest") || exit 1
derived=registry.example.com/team/dev-agent-server:with-annotations
bash scripts/build-server-with-plannotator.sh "$base" "$derived" &&
  bash scripts/verify-server-with-plannotator.sh "$derived" &&
  docker push "$derived" &&
  docker buildx imagetools inspect "$derived"
```

使用自己的镜像仓库和正常认证方式，把核验过的派生 digest 填入 `SERVER_IMAGE`。派生构建会下载固定的上游 Bun 发行版、Plannotator 源码和 npm 依赖。公共服务端基础镜像不包含 Bun 或 Plannotator。

### 启用待审批计划的私下问答

服务端和编辑器要使用配套版本。Docker 派生镜像和 Substrate Plannotator Actor 使用相同的 [Ask AI](https://docs.plannotator.ai/open-source/workflows/ask-ai) 侧栏。旧版编辑器不会显示问答入口。请启用 GitLab OAuth，为项目配置可用的 Codex 凭证，并用项目 Developer 身份[验证选段提问和刷新续问](../guide/console.md#在-plannotator-里问一问)。

每个服务进程在内存中最多保留 128 份独立的编辑记录。多副本部署需将同一用户对同一计划的请求路由到同一进程。问答和未提交的批注草稿会随闲置过期、容量淘汰或进程重启而清空。

### 在一次性环境验证批注

用已授权的一次性项目、临时数据库和上述派生 digest，记录基础与派生镜像摘要。运行时 smoke 会在断网环境启动真实 Plannotator。浏览器和任务生命周期验收再使用两个不同的待审批计划：

1. 在第一个计划打开批注，选中一句，添加唯一评论并提交修订。核对仅记录一次修订，而且保留了选文和评论。
2. 在第二个计划通过批注界面批准。核对仅批准正确计划一次。刷新两个页面确认结果已持久化。
3. 记录构建 SHA、镜像摘要、浏览器结果和两个决策的回执，保留测试环境至复核完成。私有链接和报告应留在内部。

直连 Substrate 的部署请参照[环境变量参考](./environment-variables)配置。选择 Claude Code 前，请阅读[部署者自建 Agent 镜像](agent-addons.md)。

业务集成测试使用一次性 GitLab 项目，并同时配置数字 `E2E_GITLAB_PROJECT_ID` 和完整 `E2E_GITLAB_PROJECT_PATH`。测试更改分支、合并请求或议题前会核对实际项目路径。默认工作流无需连接真实 GitLab 项目即可检查应用与浏览器契约。
