# 部署者自建 Agent 镜像

公共 Runner 内置 Codex 和 OpenCode。启用 Claude Code 前，需要提供兼容的自建镜像。

如果镜像缺少所选的可执行文件，Docker 任务会在运行日志中记录原因。先配置包含对应 CLI 的 Runner 镜像，再重试任务。

## 接入自己的 Coding Agent

部署管理员负责安装受信任的适配器。每位用户在「我的凭证」登录自己的账号。同一个适配器升级时保留 ID。不同服务请使用不同 ID，并用 `serviceId` 标明授权范围。

在部署环境中将 `CODING_AGENT_ADDONS` 设为单行 JSON 数组。下例使用合成数据，两个镜像地址和摘要都需要替换成已审核的实际值。只使用 Docker 时可省略 `substrateAnthropicImage`。

```dotenv
CODING_AGENT_ADDONS='[{"id":"addon-ink","serviceId":"ink-public","displayName":"Ink","image":"registry.example.org/ink@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","login":["interactive","apikey","json"],"substrateAnthropicImage":"registry.example.org/ink-review@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}]'
```

按正常发布流程执行数据库迁移。服务端和 Worker 使用相同配置重启。新增的数据库字段保存任务和会话使用的完整 addon ID。ID 以 `addon-` 和一个小写字母开头，后面可接最多 30 个小写字母、数字或连字符。登记信息中不存放凭证或命令。

1. 打开「我的凭证」并点击「新建凭证」，选择「Ink · addon-ink」。只有 `login` 列出的方式可用，默认选中第一项。
2. 按终端提示完成设备授权，或粘贴密钥、JSON。粘贴后点击「验证」。交互登录结束后平台会自动验证。
3. 在项目、群组或系统设置里给对应的 Agent 绑定凭证。可在运行偏好中选定 Agent 和模型，也可以使用 `/review --agent addon-ink`。移除 addon 前先切换默认 Agent，等待执行中的任务结束。

### 限定扩展可执行的操作

首次试跑可在该扩展条目中加入 `"operations":["review"]`，只启用评审。旧配置省略 `operations` 时保留 Docker 原有的三项操作。显式声明时至少选一项，不能重复。

| 操作 | Docker | Substrate |
| --- | --- | --- |
| `review` | 评审、只读审查视图和画像任务 | 指派首评和 `/review`，需要兼容的固定摘要镜像和原生模型网关 |
| `implementation` | 修复计划、Issue 计划、仓库写入、变基和提交整理 | 扩展暂不支持 |
| `session` | 交互终端和会话问答 | AGY 首评可使用下文的独立项目终端角色。其他扩展暂不支持原生会话。 |

需要实施时改为 `"operations":["review","implementation"]`。GitLab 权限、凭证、审批和提交版本检查仍按原流程执行。AGY 支持 `apikey` 和 `interactive`，不支持上传登录产物 JSON。

修改 `displayName`、调整 `login` 顺序或添加登录方式，原有匹配凭证仍可用。移除凭证采用的登录方式或变更 `serviceId` 后，Docker 和 Substrate 都会拒绝使用该凭证。「我的凭证」会提示新建凭证、重新授权并绑定。新导入的 JSON 凭证不能用交互登录覆盖。恢复匹配配置后，原绑定可以再次使用。

扩展每次交互登录都使用独立的空目录，服务端验证通过后才保存新凭证。取消、超时或验证失败会保留原账号和绑定。完全相同的 `auth.json` 可以再次验证。文件内容发生变化时，即使只是令牌轮换，`auth check` 也无法确认是否为同一账号。请在「我的凭证」中新建独立凭证，在服务商页面确认账号，验证通过后手动切换需要更新的绑定。

升级 Server 和 Worker 前先应用新增可空登录方式字段的迁移。旧版 OAuth 凭证未区分 JSON 导入和交互登录。在同一授权域内，只要保留任一 OAuth 入口，就继续兼容这些旧凭证。已有部署切换到不兼容的协议时，请同步更换 `serviceId` 或扩展 ID，让旧凭证也必须重新授权。

运行中的服务通过 `/api/runners` 和 `/api/auth/gitlab/me` 返回每个扩展的 `login`、`capabilities.docker` 和 `capabilities.substrate`。在有权访问的项目中，读取 `/api/projects/:projectId/settings/effective` 的 `addonReviewBackend` 来确定首评适用哪一列。字段缺失时路由尚未确认。其他操作可能使用不同的后端。已声明的能力仍需匹配的凭证绑定和模型。

操作不受支持时，服务会在建任务前返回 `runner_environment_unsupported`。可根据命令回执中的原因核对部署配置。显式选择的扩展不会被替换，已选定的原生操作也不会自动切到 Docker。

### 生成只启用评审的最小样例

本机准备好已审核的 Server 镜像后，选择一种登录方式。两个示例都输出可导入 `CODING_AGENT_ADDONS` 的 JSON 数组，仅启用评审。具备兼容的原生评审镜像时再加 `--substrate`。默认输出含占位镜像，不可直接部署。实际部署前，将已验签的完整镜像摘要引用导出为 `ADDON_DOCKER_IMAGE`，使用原生评审时还要导出 `ADDON_SUBSTRATE_IMAGE`。将 `ADDON_SERVICE_ID` 设为已确认的授权域。

```bash
addon_example() {
  docker run --rm --pull never --network none -w /app/apps/server \
    -e ADDON_DOCKER_IMAGE -e ADDON_SUBSTRATE_IMAGE -e ADDON_SERVICE_ID \
    "$SERVER_IMAGE" node --import tsx src/check-coding-agent-addons.ts --example "$@"
}
addon_example interactive          # Ink，Docker 评审
addon_example apikey --substrate   # AGY，Docker 和原生 Gemini 评审
```

保留原有扩展，只合入所选条目。`serviceId` 用于识别服务。凭据所有者另行在「我的凭据」登录并按引用绑定凭据，实际密钥和登录令牌不得写入扩展配置。

### 预检、升级与回退

提前准备好已审核的服务端镜像，导出环境变量 `SERVER_IMAGE`、候选 `CODING_AGENT_ADDONS` 和可选的 `DEFAULT_AGENT`。关闭容器网络，在不挂载凭证目录的情况下运行预检。

```bash
docker run --rm --pull never --network none -e CODING_AGENT_ADDONS -e DEFAULT_AGENT \
  -w /app/apps/server "$SERVER_IMAGE" node --import tsx src/check-coding-agent-addons.ts
```

离线预检复用启动时的解析规则，按从 0 开始的数组下标报告声明的操作、登录方式和授权范围。Substrate 一列假设已启用原生路由。镜像缺失或摘要无效、ID 重复、操作或登录方式不支持等问题会一起列出，退出码为 1。预检不会运行适配器、发起登录或读写凭证。请在隔离的 CI 中另行核实镜像发布者、镜像可用性和适配器可执行文件。

升级时可为 `docker run` 增加 `-i`，在命令末尾追加 `--previous-stdin < previous.json` 读入旧配置。预检会指出已移除的扩展和变更的服务身份。管理员可用 `serviceId` 标记授权域，例如某个租户或签发方。它以小写字母开头，后面可接最多 62 个小写字母、数字、点或短横线。旧配置未声明时，已有凭证仍按扩展 ID 匹配。镜像摘要无法判断服务身份是否改变，切换服务时务必更新扩展 ID 或授权域。

**Synthetic AGY adapter verification** 作业摘要按阶段列出 Docker 和原生监督器已启用与明确拒绝的操作。仅升级阶段为 Docker 增加实施能力。验收使用合成身份和模拟响应，真实上游和集群需另行验证。

1. 兼容升级前保存两端已审核的镜像摘要，等待任务和登录会话结束。保留 `addon-ink` 和 `ink-public`，仅换镜像摘要。预检后同步重启各副本，用同一份合成评审在 Docker 和 Substrate 上核对原凭证所有者、绑定和权限。
2. 若新版适配器预检失败，再次排空任务和会话，恢复两端原镜像摘要。保持扩展 ID、授权域和登录协议不变。验证原凭证，再用原绑定重复两端评审。适配器不可用时会保留上次凭证验证结果。保留可空的凭证字段。旧版服务端无法识别授权域，若要回退到该版本，先排空并停用受影响的扩展。
3. 切换服务时优先分配全新的扩展 ID。若将 `ink-public` 改为 `ink-private`，或在旧 ID 上新增、移除授权域，原授权域的凭证将无法使用。在「我的凭证」中新建凭证，重新授权并验证，再绑定到需要的项目或群组。确认旧凭证已停用后撤销旧授权。

在 GitHub Actions 运行[扩展演练](https://github.com/linghaoSu/dev-agent/actions/workflows/docker-coding-agent-addon.yml)，打开 **agy** 作业。作业用相同的 AGY CLI（1.6.4）分别构建 `e657d562` 和所选版本的适配器，要求适配器文件和镜像摘要都不同。核对基线、升级、回退三轮记录中的所有者、凭证、系统绑定及评审提交是否一致。每轮重新连接同一个临时 PostgreSQL 数据库，并检查另一名管理员无法绑定该凭证。随后仅更换 `serviceId`，验证旧凭证无法通过验证、重新绑定、注入 Docker 或访问 Substrate 网关。演练在隔离容器中运行 CLI 和原生监督器，使用合成 GitLab 身份、模拟 Actor 认证和 Gemini 响应。

升级时，Docker 还会运行 AGY 修改临时副本中的 `sum.js`。作业检查加法结果，并确认 Git 差异中只替换了一行。最后一次预检会模拟缺少适配器，随后恢复两端原镜像，验证原账号和绑定。切换授权域时，正在使用的模型授权也应失效，并提示用户重新授权。恢复原 `serviceId` 后，先确认两端都能使用原凭证，再由所有者删除测试凭证。作业检查绑定和凭证目录均已清除，并确认两端都拒绝再次使用该凭证。撤销 Google 侧密钥需要另行操作。

### 只在一个项目试用评审扩展

保留稳定版本的扩展 ID、显式 `serviceId`、登录方式和授权。只有项目 ID 和路径同时匹配，指派首评和 `/review` 才能使用 `pilot` 中已有角色的候选镜像。其他项目、模型设置、登录和实施仍沿用稳定版。

通过原发布流程核验发布者、源提交、签名和镜像可用性。另取已审核的构建回执，格式如下。示例值只用于演示。Anthropic 适配器使用 `substrateAnthropicImage`，仅用 Docker 时省略原生镜像。

```json
{"id":"addon-agy","serviceId":"gemini","login":["apikey"],"commit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","image":"registry.example.test/agy@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","substrateGeminiImage":"registry.example.test/agy-review@sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"}
```

从待部署配置导出 `ADDON_ID`、`ADDON_PROJECT_ID`、`ADDON_PROJECT_PATH`、`ADDON_COMMIT`、`ADDON_DOCKER_IMAGE`，启用原生评审时加上 `ADDON_SUBSTRATE_IMAGE`。在现有 Compose 项目中与回执对照。两份输入均不含凭据。

```bash
preview_addon_pilot() {
  docker compose exec -T -w /app/apps/server \
    -e ADDON_ID -e ADDON_PROJECT_ID -e ADDON_PROJECT_PATH -e ADDON_COMMIT \
    -e ADDON_DOCKER_IMAGE -e ADDON_SUBSTRATE_IMAGE server \
    node --import tsx src/check-coding-agent-addons.ts --pilot-stdin "$@" < approved-build.json
}
preview_addon_pilot
# 核对项目、登录方式、镜像摘要和影响数量后，填入预览显示的确认值。
preview_addon_pilot --confirm "$REVIEW_HASH"
```

如需在「系统设置 → 助手扩展」对照版本，确认前运行 `preview_addon_pilot --preview-json > addon-preview.json`。只看扩展声明时，给离线预检容器加上 `-e ADDON_ID`，在检查命令末尾追加 `--preview-json` 或 `--previous-stdin --preview-json`。控制台只打开检查成功后导出的预览文件。请将注册配置、构建回执、凭据和确认值留在部署环境。

预览只读，列出目标项目待首次领取、已领取或锁定的评审数量，以及项目直接绑定记录数。首次配置试点前已领取的评审即使返回队列，也会沿用稳定版。直接绑定记录数不含群组和系统绑定，授权仍需单独校验。镜像统计只包含可核对到两版摘要的已锁定任务。离线缺少 `DATABASE_URL` 时数量未知。确认前务必在命令行重新核对最新影响。

确认后只输出 `pilot` 对象。将其加入同一条注册配置，预检后向 Server 和 Worker 部署相同配置。启动时用确认指纹检查配置是否变化，发布者签名仍由原发布流程核验。

**撤回**时在两端设置 `pilot.enabled=false`。评审首次领取时选择版本，排队中尚未领取的任务也适用。先前领取的任务或保留的会话仍依赖原版本时，请保留两组摘要。缺少原版本时恢复会停止。撤回会保留兼容绑定，取消项目授权后无法再依赖该绑定领取新任务。

### 适配器约定

镜像中需提供 `sh`、`script` 和可执行文件 `/usr/local/bin/dev-agent-addon`。平台直接传递参数，由镜像内的适配器调用厂商 CLI。在 Docker 中，`DEV_AGENT_AUTH_DIR` 指向当前 Agent 选中的单份用户凭证目录。

| 操作 | 适配器行为 |
| --- | --- |
| `apikey` | 从 `auth.json` 中读取 `{"apiKey":"…"}`。 |
| `json` | 用户粘贴 `auth.json` 对象，每个值都是非空的密钥字符串。厂商特有的嵌套格式由适配器转换。平台按所有值进行日志脱敏。 |
| `auth login` | 声明 `interactive` 时，在终端显示设备码或授权链接，在容器内等待授权。成功后原子替换 `auth.json`，设置为仅属主可读写，并确保服务端能读取。切勿打印令牌。 |
| `auth check` | 用挂载的凭证向服务商确认登录状态。仅验证成功时返回零，验证期间保持文件不变。 |
| `run` | 在项目目录从标准输入读取提示词，接收可选参数 `--model` 和 `--effort`。每行输出一个 JSON 对象，成功时最后输出唯一的 `{"type":"result","subtype":"success","is_error":false,"result":"…"}`，失败时退出码非零。 |
| `session` | 在项目目录启动交互式 CLI。 |

登录和验证容器不挂载仓库或其他账号，也不注入 GitLab 令牌。厂商授权由适配器完成。平台没有通用 OAuth 回调入口。仅支持浏览器回调本机地址的工具需要提供设备码或凭证导入方式。

### Substrate 评审

指派评审和 `/review` 可选用 **Anthropic Messages** 网关。部署需启用原生模型路由，设置明确的模型，并让 `auth.json` 包含 `apiKey`。只对确实发往该 Anthropic 上游的密钥启用此方式。网关校验 Actor、任务、项目、有效租约以及同一 addon 的凭证。Actor 只收到网关地址和占位令牌。适配器需使用 `ANTHROPIC_BASE_URL`、`ANTHROPIC_AUTH_TOKEN` 和注入的 CA 证书。

在隔离的远端 CI 中，使用当前发布版本的 Substrate Codex Runner 和 addon 镜像构建评审镜像。配方只复制一个独立可执行文件。如有额外依赖，请在兼容的派生镜像中安装。

```bash
docker buildx build -f docker/substrate-coding-agent-addon.Dockerfile \
  --build-arg SUBSTRATE_RUNNER_IMAGE="$SUBSTRATE_RUNNER_DIGEST" \
  --build-arg ADDON_IMAGE="$ADDON_DIGEST" --tag "$REVIEW_IMAGE" --push .
```

将产物摘要填入 `substrateAnthropicImage`。已指定原生评审的项目缺少兼容配置时会阻止这次 MR 评审。Gemini 请使用下文的 Antigravity 适配器。单独配置评审镜像不会授予终端、发布或凭证透传权限。[合成适配器](https://github.com/linghaoSu/dev-agent/tree/main/fixtures/docker-coding-agent-addon) 在 CI 中验证两种 Runner 的接口，无需真实上游或集群。

### Google Antigravity CLI (agy)

在经授权的隔离 CI 中用同一版本的公共 Runner 和 Substrate Codex Runner 作为基础镜像。两个 `*_DIGEST` 变量都使用完整的镜像名和 SHA-256 摘要。两个 `*_TAG` 指定自己的镜像仓库和标签。配方会验证 Google 发布的 Linux amd64 CLI 1.6.4 的 SHA-512 和版本。

```bash
docker buildx build --platform linux/amd64 -f docker/agy-addon.Dockerfile --target docker \
  --build-arg RUNNER_IMAGE="$PUBLIC_RUNNER_DIGEST" --tag "$AGY_DOCKER_TAG" --push .
docker buildx build --platform linux/amd64 -f docker/agy-addon.Dockerfile --target substrate \
  --build-arg RUNNER_IMAGE="$SUBSTRATE_CODEX_RUNNER_DIGEST" --tag "$AGY_REVIEW_TAG" --push .
```

将以下示例里的两个地址换成刚推送的镜像摘要，再把这一项追加到现有数组。仅部署 Docker 时省略 `substrateGeminiImage`。保留已有的其他扩展配置，重启服务端和 Worker。

```dotenv
CODING_AGENT_ADDONS='[{"id":"addon-agy","displayName":"Google Antigravity CLI","image":"registry.example.org/agy@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","login":["apikey","interactive"],"substrateGeminiImage":"registry.example.org/agy-review@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}]'
```

旧镜像请保留 `"login":["apikey"]`。先更新 Docker 和原生 Substrate 镜像，再加入 `interactive`。如果「交互式登录」为灰色，先核对运行中的配置和版本。已有密钥和绑定无需重建。

1. 在「我的凭证 → 新建凭证」选择「Google Antigravity CLI · addon-agy」。选「交互式登录」，按终端里的链接完成 Google 授权。只在登录终端粘贴授权码，需要选择套餐时输入编号。登录成功后点击验证。也可以选择 [Gemini API Key](https://antigravity.google/docs/install/?tab=cli)，保存后点击「验证」。
2. 将该凭证绑定到项目或群组的 `addon-agy`。Google 登录由 CLI 按账号选择默认模型。使用密钥时指定该密钥可访问的 Gemini API 模型 ID，例如 `gemini-3.8-flash`。推理强度单独填写，例如 `high`。
3. 在测试 MR 上评论 `/review --agent addon-agy`。检查任务详情的执行后端、模型和实际评审结果。

Docker 默认在批量任务和交互终端中挂载所选账号目录。只读 Issue 规划使用 `plan` 模式，普通批量评审使用 `accept-edits`。需要额外批准的操作可能无法执行。

如需为 Docker 上使用 API Key 的指派评审和 `/review` 启用任务网关，在 `addon-agy` 条目中设置 `"dockerGeminiReview": true`，同步重启服务端和 Worker。在每台 Worker 拉取带 `io.dev-agent.agy-review-gateway=1` 标签的固定 Docker 镜像，包括试点镜像。明确指定 Gemini 模型。容器需能访问 `PROVIDER_PROXY_BASE_URL` 或 `PUBLIC_BASE_URL` 下的 `/proxy/gemini`。评审容器只拿到模型任务令牌，不挂载模型账号目录。服务端按请求核对运行中的任务、原绑定和模型。镜像不支持、缺少模型或签发失败时，评审停止。旧镜像请省略此选项。独立凭证验证、终端及其他 Docker 任务仍直接使用所选账号。

原生 Substrate 的指派评审与 `/review` 需启用原生模型网关。使用 API Key 时，Actor 只拿到占位值，服务端核对项目、Actor、任务、模型和租约后向 Google 发送请求。服务端和直连的 Docker 任务需要允许到 `generativelanguage.googleapis.com:443` 的 HTTPS 出站连接。此模式无需为 Actor 放开 Google 直连。

使用 Google 交互登录时，CLI 直接连接 Google。原生 Actor 用任务或会话身份获取当前绑定的登录凭证，在临时主目录中恢复，退出后清理。该路径需要通过 HTTPS 访问 `oauth2.googleapis.com`、`www.googleapis.com` 和 `daily-cloudcode-pa.googleapis.com`。请为 Docker 登录、验证及运行容器提供相同的网络条件。

#### 在 Issue 中生成只读计划

启用交互登录、评审和计划查看服务。为项目绑定已验证的 AGY 账号。在原生 Substrate 主项目还需启用 `allowIssuePlan`，配置原生规划与 AGY 评审镜像。项目默认 Agent 可保持不变。

在新 Issue 评论 `/plan --agent addon-agy 分析导出代码并列出验证步骤`。两个后端都使用只读工作区。同一项目同时绑定账号和 API Key 时，此命令只选择交互账号。

在任务详情中打开只读计划，核对账号、后端、提交和计划正文后即可归档。计划不会进入待审批列表，不能修订或批准实施。若执行失败且未生成计划，请在原任务点击「重跑」。重复发送评论不会启动新任务。

#### 从 AGY 首评进入终端

原生 AGY 终端默认关闭。为主项目配置 GitLab OAuth 和原生会话，确保固定的会话检出镜像支持 `--checkout-pack-v1`。保留已有的 AGY 评审镜像和验证通过的 AGY 绑定。在隔离 CI 中单独构建终端镜像。

```bash
docker buildx build --platform linux/amd64 -f docker/agy-addon.Dockerfile --target substrate-session \
  --build-arg RUNNER_IMAGE="$SUBSTRATE_CODEX_RUNNER_DIGEST" --tag "$AGY_TERMINAL_TAG" --push .
```

在 `addon-agy` 条目中加入以下字段，用主项目的精确 ID、完整路径和终端镜像摘要替换示例值。预检配置并同步重启服务端和 Worker。

```json
{
  "operations": ["review"],
  "substrateGeminiSession": {
    "projectId": 17,
    "projectPath": "fixture/agy",
    "image": "registry.example.org/agy-terminal@sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
  }
}
```

在源和目标属于同一项目的 MR 上，打开当前提交已完成的指派首评或 `/review` 任务，选择「终端」。使用具备 GitLab 写入授权和项目 Developer 权限的账号登录。只有会话所有者可以重新连接原进程。服务端会持续核对评审使用的模型和凭证绑定。Actor 只拿到受限的项目副本，使用 API Key 时只拿到密钥占位值，副本没有 Git 远端，也没有发布授权。本地修改是临时的。关闭后授权立即失效，执行器随后由后台回收。过期或已关闭的会话不能续接原进程。

Docker 和 Substrate 在启动或重连评审终端时，都要求评审使用的原凭据绑定仍然可用。解绑后即使重新绑定同一密钥，也会产生新的授权。原绑定缺失或已撤销时，请重新发起评审。Substrate 在交付项目副本、启动终端和访问模型前也会核对原授权。撤销 Docker 授权前，请先关闭正在运行的终端以停止原进程。

此角色独立于 `approvedMrPatch`。停用时，先关闭终端再移除 `substrateGeminiSession`。Docker 终端沿用已有的 `session` 操作。若要同时启用 Docker 评审和终端，仅在未设置 `approvedMrPatch` 的部署上使用 `"operations":["review","session"]`。

#### 让 AGY 提出一行修改并交给审批人确认

此流程默认关闭。启用后，两个后端的扩展权限都限于评审，服务端负责发布审批人确认的差异。在 `CODING_AGENT_ADDONS` 的现有 `addon-agy` 条目中加入以下字段，用已获授权项目的数字 ID 和完整路径替换示例值。

```json
{
  "operations": ["review"],
  "approvedMrPatch": { "projectId": 17, "projectPath": "fixture/agy" }
}
```

保留已核验的镜像摘要和 API Key 绑定，配置计划归档，并保持集成环境变量为空。使用 Substrate 时，主项目需已配置 `allowMrFixPlan`、`approvedMrImplementation` 和 `substrateGeminiImage`。附加只读评审项目或 Codex 单个 MR 的授权不能启用此流程。先预检扩展配置，再同步重启服务端和 Worker。

1. 在源和目标属于同一项目的开放 MR 中评论 `/fix --agent addon-agy 请将 sum.js 改为两数相加`。Docker 单独检出指定提交，仅以只读方式挂载所选模型凭证。Substrate 沿用只读评审监督器。两端都不会获得发布凭证或沿用历史会话。
2. 打开计划归档，核对 MR、分支、原提交、代次、文件、行号和完整差异，并核对任务中的计划哈希。仅支持替换现有 UTF-8 普通文件中的一行非空文本。隐藏路径、制表符、行尾空白、额外字段或多处修改会被拒绝。服务端从原提交独立构造 Git 文件树，扩展副本中的其他改动无法进入提交。
3. 有审批权和源分支推送权限的成员可使用 `/plan approve`。服务端核对归档哈希、GitLab 批准人、当前分支和完整文件树，以批准人身份创建提交。请在回执中核对确认的提交与计划哈希。如果推送回复丢失，重试前会先回读分支，命中同一提交后直接完成，不再调用模型或重复推送。

来源、路由或授权发生变化时，请停止并核对任务。需要新版本时重新明确发起 `/fix`。本授权不支持 `--no-plan`、批量、修订或会话。停用时删除 `approvedMrPatch` 并保留 `"operations":["review"]`。删除操作列表会恢复该扩展默认的 Docker 能力。

### 升级后检查网关出口

使用当前部署的 Server 镜像和 Compose 配置。离线预检通过后，可对已启用的原生扩展评审执行以下检查。

```bash
docker compose --project-name dev-agent --env-file deploy/.env \
  -f deploy/docker-compose.yml -f deploy/examples/substrate-external.compose.yml \
  run --rm --no-deps --pull never -w /app/apps/server server \
  node --import tsx src/check-coding-agent-addons.ts --upstreams
```

命令先核对评审出口规则。若允许 Actor 直连 `api.anthropic.com` 或 `generativelanguage.googleapis.com`，请先移除直连规则再重试。只有 Server 访问已启用网关的固定地址。配置了模型代理时沿用原代理及其认证设置。每项服务仅发一次匿名 HTTPS `HEAD /` 请求，不跟随重定向。命令不接受目标地址，不读取账号密钥，也不创建 Actor。

HTTP 2xx、401、404 或 405 仅说明 HTTPS 可达。失败时核对 DNS、证书信任链和[出口限制](./substrate-egress)。登录和原生评审需另行验证。

### 对照两种登录方式评估扩展接入成本

无需真实账号即可在 GitHub Actions 选择已审查的版本运行[隔离扩展演练](https://github.com/linghaoSu/dev-agent/blob/main/.github/workflows/docker-coding-agent-addon.yml)。两个作业分别创建含相同错误的 `sum.js`。在每个作业内，核对 Docker 和原生 Substrate 监督器评审的是**同一提交**，且都指出第 1 行把加法写成了减法。

| 步骤 | Ink 交互登录 | Google Antigravity CLI 密钥登录 |
| --- | --- | --- |
| 声明登录方式 | 演练使用 `login: ["interactive"]`。[Ink 适配器](https://github.com/linghaoSu/dev-agent/tree/main/fixtures/docker-coding-agent-addon)仅用于合成测试。 | `addon-agy` 使用 `login: ["apikey"]`。作业使用打包的 CLI 和本地 HTTPS 模拟服务。 |
| 验证 Docker 账号 | 启动指定凭证的登录会话。适配器写入账号文件后自动验证。 | 演练通过 API 创建合成凭证并执行 `auth check`。实际使用时，在控制台输入密钥并选择「验证」。 |
| 核对原生评审 | 配置 `substrateAnthropicImage`。适配器须生成可供该网关使用的 `apiKey`。 | 配置 `substrateGeminiImage`。演练会检查所选 Gemini 模型和网关请求。 |

AGY 作业在断网容器中用官方 CLI 和模拟的 Google 接口完成登录，检查在新主目录中恢复账号、刷新及拒绝已撤销的授权。手动运行扩展工作流还会启动隔离的 gVisor 集群。Docker 和原生 Substrate 用同一份合成授权读取同一提交的文件，比较只读计划并核对实例及租约清理。真实账号仍需在两个后端分别运行同一项任务。

AGY 作业还会禁用网络，分别通过 Docker WebTTY 和原生会话镜像打开 CLI。检查其他用户或错误会话无法接入、重连后仍使用原进程，以及关闭后专用临时主目录被移除。这些检查不会向模型发送提示词。

从开始创建合成工作区到第二个后端返回评审结果，[Ink 作业](https://github.com/linghaoSu/dev-agent/actions/runs/51967314197/job/160673940997)约 73 秒，[AGY 作业](https://github.com/linghaoSu/dev-agent/actions/runs/51967314197/job/160673941293)约 57 秒。两次单轮记录包含各自的镜像构建。原生运行器均使用占位令牌。演练在隔离容器中完成，未连接真实集群，未进行外部登录或人工操作。

实际接入时，分别记录核对两端镜像摘要与配置、验证并绑定账号、检查两端首次评审所花的人工分钟数。单独记录构建、排队和设备授权等待时间。记录中仅保留耗时、任务引用与适配器缺少的操作，切勿保存密钥、设备码或登录链接。

## 经授权构建

使用隔离的远端 CI。确认已有授权覆盖原厂 CLI 的安装、运行，以及向目标使用者分发派生镜像。镜像内不要存用户凭证，用户使用厂商提供的认证方式。构建过程保留原厂二进制。

- [Claude Code 许可与预装条件](https://code.claude.com/docs/en/legal-and-compliance)

Linux amd64 用 `docker/runner-agent-addons.Dockerfile` 和完整 digest 引用。构建从官方 npm 锁定版本安装 Claude Code 2.1.336，然后用临时 HOME 检查 CLI 版本。派生镜像继承基础镜像的入口、PTY 辅助程序、账号目录与缓存配置。

```bash
docker buildx build --platform linux/amd64 \
  --build-arg PUBLIC_RUNNER_IMAGE="$BASE_IMAGE_DIGEST" \
  --file docker/runner-agent-addons.Dockerfile \
  --tag "$AUTHORIZED_DERIVED_IMAGE" \
  --push .
```

配置时使用推送成功后核验的 digest。Docker 部署以发布 manifest 的 `runner` 为基础，通过 `CLAUDE_RUNNER_IMAGE` 指定对应的派生镜像。若 Claude Code 依赖默认 Runner 入口，也可将部署者自建镜像设为默认。Substrate 使用独立签名的角色镜像。

切换前验证所选 Agent 能经正常入口启动、授权和使用 PTY，同时确认账号目录和缓存可用。已有会话沿用其原镜像身份至生命周期结束。

## 为 Nightly 构建仅包含 Claude 的扩展镜像

在部署者自己的 GitHub Actions 作业中，检出包含以下构建脚本、已经审阅的确切提交。使用隔离的 Linux amd64 Runner，准备 GitHub CLI、jq、Docker Buildx 和部署者镜像仓库写权限。先为目标镜像配置受限访问，再授予 Docker 宿主拉取权限。公开项目的 Nightly 工作流不构建这些扩展镜像。

可手动运行 **Nightly add-on provenance**，在临时 GitHub Actions Runner 中从指定的已发布 Nightly 构建Docker Claude 扩展镜像，并断网检查 CLI 版本。该作业只做构建验收，不上传镜像或生成部署回执。

Dev Agent 维护者可从 `main` 手动运行 **Operator Claude add-on**，填写完整发布标签。工作流将 Docker 扩展镜像发布到单独的公开 GHCR package。镜像通过核验后，工作流会将 `claude-addon-images.json` 附到对应的基础 Release，其中列出 Docker 的扩展镜像及基础镜像的精确摘要。完整回执通过工作流制品保留。镜像预装 CLI，Agent 凭证在运行时配置。

部署方也可从私有仓库调用以下工作流。将两处 `RECIPE_SHA` 替换为同一个已批准的完整提交，并填写实际的 Nightly 标签。授予调用仓库对受限镜像 `ghcr.io/<owner>/<repository>-claude-addon` 的写权限。工作流为 Docker 生成回执，可接入现有验证和部署步骤。

```yaml
jobs:
  claude-addon:
    uses: linghaoSu/dev-agent/.github/workflows/operator-claude-addon.yml@RECIPE_SHA
    permissions:
      contents: read
      packages: write
    with:
      nightly-tag: v0.0.0-nightly.YYYYMMDD
      recipe-sha: RECIPE_SHA
```

使用其他镜像仓库时，可按需执行以下命令。目标镜像变量填部署者镜像仓库的名称，不含 tag。

```bash
scripts/build-nightly-claude-addon.sh "$NIGHTLY_TAG" docker "$DOCKER_ADDON_REPOSITORY" docker-addon.json
```

脚本也接受已发布的 `v0.0.0-dev.<完整提交>` 标签。标签后缀必须等于核验的发布提交。调用工作流时仍使用 `nightly-tag` 参数。自动部署端需要显式支持 Dev 扩展镜像，才能使用此类回执。

脚本核对已发布版本的 manifest 摘要与提交。Docker 取 `.images.runner`。`claude` 构建目标只安装 Claude Code。脚本复核已推送的精确摘要，确认派生镜像保持基础镜像的层顺序、平台、启动入口和运行用户，并在断网条件下对已推镜像执行 `claude --version`。将 JSON 回执作为受限 CI 制品保留，其中记录镜像摘要、基础镜像摘要、发布与配方提交、CLI 版本及 BuildKit SLSA v0.2 来源证明。

直接使用 Compose 部署时，将 Docker 回执的 `image` 配给 `CLAUDE_RUNNER_IMAGE`。若走自动发布接收器，接收器需明确支持自建镜像并核验其回执。不要修改公开部署 manifest 或替换核心镜像 tag 以适配接收器。

配置后分别在需要的路由开启新 Claude 会话，确认 Claude 成功启动、配置的模型能回答一个简短问题，并正常关闭会话。构建回执验证镜像和 CLI，实际部署验收验证认证及会话行为。

### 部署前核对收据

在能读取已批准 Registry 的隔离 Linux amd64 CI 上运行验证器。清单、资产摘要、
标签和提交取自已受信验证的 Nightly。镜像摘要与配方提交需由运维方单独批准，
不要从待验证收据中读取这些批准值。

```bash
scripts/verify-nightly-claude-addon.sh deployment-manifest.json "$MANIFEST_SHA256" \
  "$NIGHTLY_TAG" "$RELEASE_COMMIT" docker "$APPROVED_DOCKER_IMAGE" \
  "$APPROVED_RECIPE_COMMIT" docker-addon.json
```

使用已批准的 Docker 镜像验证收据。验证器按摘要
读取基础和附加镜像，比较实际镜像元数据、镜像层和 provenance，成功时输出精确
镜像引用。它要求当前构建脚本写入的配方提交标签，不运行附加镜像。运维审批提供
制品信任。镜像标签与 BuildKit provenance 提供制品信息，本身不能证明发布者身份。

### 核对 Substrate 的 Playwright 镜像

Dev 和 Nightly 的 `main` 提交通过验证后，八个独立的 Substrate 角色镜像与核心镜像并行构建。构建任务为镜像摘要签名，临时回执保留七天。核心版本公开后，挂载任务分别核对发布 ID、标签、提交、角色、摘要和签名来源。在此期间可重跑失败的挂载任务，复用已准备的回执。已有同摘要资产会保留，回执冲突时停止。会话镜像仍需先获得已验证的 Codex 基础镜像。发布操作不会切换运行中的部署。

浏览器容器和 Codex 浏览器客户端的两份回执均可用后，核对相同的 `releaseTag`、`releaseCommit` 和 `recipeCommit`，按[镜像验签说明](../../operations/agent-addons#publish-and-verify-substrate-review-and-session-images)分别核验。将 `playwright` 的摘要引用填入 `review.playwright.image`，将 `codex-playwright` 的摘要引用填入 `review.playwright.codexImage`。前者按发布标签标记版本，后者按 CLI 版本标记。

如果其中一份回执缺失或验签失败，保留现有配置，待同一版本的两份回执均核验通过后再更新。发布镜像不会启用项目的[浏览器视觉验证](../guide/console#浏览器视觉验证)。

### 核对可选的 Vue 持久缓存镜像

Dev 和 Nightly 会并行构建并签发 `vue-hover-durable`，其他角色无需等待。
启用 Vue 持久缓存前，按[镜像验签说明](../../operations/agent-addons#publish-and-verify-substrate-review-and-session-images)核对
`substrate-vue-hover-durable-<标签>-<recipeCommit>.json`。将 `IMAGE_VERSION` 设为发布标签，配方提交和镜像摘要使用运维方独立批准的值。
等挂载任务结束后，若目标版本仍缺少匹配回执，再手动运行 **Publish Substrate add-on image**。
启用缓存仍需配置已验签的镜像、明确的包仓库和 `viewHover.durableVueCache.preparerDigest`。

### 审查视图私有提问镜像校验

使用构建了 `/opt/ci-agent/private-question/entrypoint.mjs` 的普通 Codex 组件回执。相同 CLI 版本可能包含不同执行入口。同步镜像前，按审批的构建提交和完整摘要执行校验。

```bash
bash scripts/verify-substrate-addon-image.sh --private-question "$RECEIPT" codex \
  "$RELEASE_TAG" "$RELEASE_COMMIT" "$RECIPE_COMMIT" "$IMAGE_VERSION" "$APPROVED_IMAGE"
```

脚本核对签名及镜像中的 `io.dev-agent.substrate.private-question=v1` 标记。镜像同步后再次核对清单摘要。仅在以上校验成功时，才将受信部署 JSON 的 `review.privateQuestion.codexImage` 设为与 `review.images.codex` 完全相同的带摘要引用。解析器要求 OAuth 评审项目和两处引用一致。签名与能力由部署方在写入前验证。配置本身不会开启任务路由或授予凭据访问权。

省略该配置块表示未声明原生私有提问入口。回退前等私有提问结束，恢复旧评审摘要时移除配置块。每次更新都要重新验签并核对标记后再写入配置，禁止按可变标签自动选取镜像。

### 部署实施失败分类

先部署会宣告 `supportsFinalAnswerFailure` 的服务端，再启用实现该能力的
Manager 镜像。Manager 连接旧服务端时沿用 `final-answer` 阶段，新服务端
可读取带分类和旧格式回执。回退服务端前先排空在途实施任务，避免已经收到
能力声明的任务在回退后提交新字段。此变更需更新 Manager 镜像。

对于已批准的 Issue 实施，`finalAnswerDeclineReasonVersion: 1` 允许签名拒绝
回执附带一个可选的固定原因。先更新服务端，再更新 Manager。回退服务端前先
排空在途实施。应用只在首次接收时把原因写入任务的运行过程，持久化结果沿用
原格式。

### 验证支持选轮的 Session 镜像

普通 Session 无需额外配置。新构建的 `codex` 和 `codex-playwright` 从 npm 获取最新版。手动发布或验证 `codex-session` 时，使用已批准的 Codex 基础镜像摘要和配方提交，将 `IMAGE_VERSION` 设为基础镜像回执中的 CLI 版本。

```bash
bash scripts/verify-substrate-addon-image.sh --session-turn "$RECEIPT" codex-session \
  "$RELEASE_TAG" "$RELEASE_COMMIT" "$RECIPE_COMMIT" "$IMAGE_VERSION" "$SESSION_IMAGE" \
  "$CODEX_BASE" "$BASE_RECIPE_COMMIT"
```

验签要求 Session 镜像包含 `io.dev-agent.substrate.session-turn=v1` 标签。另需核对镜像同步后的摘要。
部署文件可选的 `session.turnSelection.sessionImage` 必须与 `session.images.session` 完全一致，
并已配置验签通过的私有提问镜像。通过检查不会自动授权读取终端轮次。
更新 Session 镜像或退回旧服务端前先移除该可选字段。
