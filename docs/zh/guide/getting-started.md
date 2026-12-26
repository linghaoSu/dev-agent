# 使用 Docker Compose 开始部署

使用官方镜像时，可直接按[发布版快速安装](../operations/deploy#release-setup)完成初始化与启动，无需搭建构建流水线。下文适合从源码构建。

首次部署使用独立 Linux amd64 Docker 主机和一次性 GitLab 项目。部署主机需要 Docker Engine、Compose v2、Bash、Git、curl 和 OpenSSL。镜像在独立的 GitHub Actions Linux amd64 Runner 上构建，构建需要 Go **1.25.0**，并会下载公开依赖。浏览器和 GitLab 都需要能访问部署地址。使用反向代理提供 TLS，转发 WebSocket Upgrade，并限制只有代理能访问 Web 端口。Compose 服务端通过宿主 Docker socket 启动任务容器，请与无关工作负载隔离。

## 从源码构建镜像

Runner 构建使用 `docker/runner.Dockerfile` 固定的 Codex CLI 版本。构建任务中的 `CODEX_CLI_VERSION` 可留空或与该版本保持一致。私有问答和终端的原生 OAuth 依赖已验证的协议。若现有镜像版本不匹配，请重新构建并部署同一发布版本的镜像摘要，单独修改标签无法修复已安装的 CLI。

在自己的 fork 中创建构建任务，使用 GitHub 托管的 `ubuntu-24.04` Runner。检出目标提交，用 `actions/setup-go` 按 `cli/go.mod` 安装 Go，再通过 GitHub Actions Secrets 登录自己的镜像仓库。镜像构建和验证均在 CI 内完成，部署主机只拉取镜像。Web 镜像包含同一提交的 CLI。将下方镜像仓库前缀改成你有权推送的地址。

```bash
(
set -euo pipefail
image_prefix=registry.example.com/team/dev-agent
source_sha="$(git rev-parse HEAD)"
CI_AGENT_SKIP_TESTS=1 CI_AGENT_VERSION="0.1.0-${source_sha:0:12}" sh cli/build.sh

umask 077
push_output="$(mktemp)"
trap 'rm -f "$push_output"' EXIT
printf 'SOURCE_REPOSITORY=%s\nSOURCE_SHA=%s\n' "$GITHUB_REPOSITORY" "$source_sha" > images.env
for component in server web runner postgres; do
  repository="$image_prefix-$component"
  tag="$repository:$source_sha"
  bash scripts/github-build-image.sh "$component" "$tag"
  docker push "$tag" | tee "$push_output"
  digest="$(sed -nE 's/.*digest: (sha256:[a-f0-9]{64}) size: [0-9]+$/\1/p' "$push_output")"
  [[ "$digest" =~ ^sha256:[a-f0-9]{64}$ ]]
  reference="$repository@$digest"
  docker buildx imagetools inspect "$reference" >/dev/null
  printf '%s_IMAGE=%s\n' "${component^^}" "$reference" >> images.env
done
)
```

将这次 CI 生成的 `images.env` 作为工作流制品保存，再复制到部署主机。文件只记录源码仓库、提交和四个不可变镜像引用。部署主机先登录同一个镜像仓库，再将下方示例路径改为该文件的实际绝对路径。后续命令在新建的 `dev-agent` 目录中执行。

## 准备 GitLab 权限与部署配置

1. 创建机密型 GitLab OAuth 应用，勾选 `api` 和 `write_repository`。登记完整回调 `https://agent.example.com/api/auth/gitlab/callback`，将示例域名替换为实际部署 origin。
2. 创建专用 GitLab 机器人账号，为它生成带 `api` 权限的经典令牌，并在一次性项目中授予 Developer。填写真实机器人用户名，不带 `@`。项目接入、首次验证使用单独的个人 Maintainer 账号。
3. 以受限权限生成配置。在本机编辑器中替换部署地址、补齐 GitLab 字段。备份部署时一并保管加密密钥，已保存的凭证依赖该密钥解密。

```bash
(
set -eCu
umask 077
image_receipt=/path/to/images.env
source_repository="$(sed -n 's/^SOURCE_REPOSITORY=//p' "$image_receipt")"
[[ "$source_repository" =~ ^[a-zA-Z0-9_-]+/[a-zA-Z0-9._-]+$ ]]
source_sha="$(sed -n 's/^SOURCE_SHA=//p' "$image_receipt")"
[[ "$source_sha" =~ ^[a-f0-9]{40}$ ]]
git clone "https://github.com/$source_repository.git" dev-agent
cd dev-agent
git checkout --detach "$source_sha"

image_settings=()
for component in SERVER WEB RUNNER POSTGRES; do
  reference="$(sed -n "s/^${component}_IMAGE=//p" "$image_receipt")"
  [[ "$reference" =~ ^[a-zA-Z0-9._:/-]+@sha256:[a-f0-9]{64}$ ]]
  docker pull "$reference"
  image_settings+=("${component}_IMAGE=$reference")
done

db_password="$(openssl rand -hex 24)"
webhook_secret="$(openssl rand -hex 32)"
encryption_key="$(openssl rand -base64 32)"

{
  printf '%s\n' "${image_settings[@]}"
  cat <<ENV
POSTGRES_USER=ci_agent
POSTGRES_DB=ci_agent
POSTGRES_PASSWORD=$db_password
DATABASE_URL=postgresql://ci_agent:$db_password@postgres:5432/ci_agent
PUBLIC_BASE_URL=https://agent.example.com
WEB_PORT=8080
RUNNER_BACKEND=docker
RUNNER_DOCKER_NETWORK=dev-agent_default
DEFAULT_AGENT=codex
GITLAB_URL=https://gitlab.com
GITLAB_FE_PR_TOKEN=
GITLAB_FE_PR_TOKEN_NAME=
GITLAB_OAUTH_CLIENT_ID=
GITLAB_OAUTH_CLIENT_SECRET=
GITLAB_USER_TOKEN_ENCRYPTION_KEY=$encryption_key
GITLAB_WEBHOOK_SECRET=$webhook_secret
ENV
} > deploy/.env
)
setup_status=$?
if (( setup_status == 0 )); then
  cd dev-agent
else
  printf 'Deployment setup failed (status %s).\n' "$setup_status" >&2
fi
```

自建 GitLab 请将 `GITLAB_URL` 改为该实例的 origin。下方统一使用 `dev-agent` 作为 Compose 项目名，以匹配 `RUNNER_DOCKER_NETWORK`。更改项目名时同步修改该网络配置。

## 启动并检查服务

在源码根目录用 Bash 执行。Web 和 Server 是 Compose 服务，Runner 则由服务端收到任务后从镜像启动。

```bash
compose() { docker compose --project-name dev-agent --env-file deploy/.env -f deploy/docker-compose.yml "$@"; }
compose config --quiet
compose up -d --wait postgres redis
compose run --rm server pnpm --filter @ci-agent/server exec prisma migrate deploy
compose up -d --wait docker-capture server web
compose ps
compose exec -T server curl -fsS http://127.0.0.1:8787/healthz
web_status="$(curl -fsS -o /dev/null -w '%{http_code}' http://127.0.0.1:8080/)"
printf 'Web HTTP %s\n' "$web_status"
test "$web_status" = 200
```

若修改了 `WEB_PORT`，改查对应端口，并用真实 HTTPS 地址打开控制台确认可达。服务端健康探针位于容器内部。启动失败时，可在宿主机执行 `compose logs --tail=100 server postgres web`，请妥善保管日志。

这些服务足以完成 GitLab 审查。默认部署不会启动共享浏览器或录像服务。如需浏览器验证，请按[部署说明](../operations/deploy#task-browser)配置 Playwright 或启用旧版 Grid 兼容文件。

[GitHub Actions 全新环境演练](https://github.com/linghaoSu/dev-agent/actions/runs/47285625485/job/144881514236)从源码构建了四个镜像，在空数据库上应用了 91 项迁移，服务端健康探针返回成功，Web 控制台返回 HTTP 200。演练使用同一台隔离 Runner 验证构建和启动，未执行镜像仓库交付步骤。下面的 GitLab 登录和首次评审需要使用你自己的账号。

## 接入项目并完成首次审查 {#connect-project}

1. 用 GitLab Maintainer 账号登录控制台，从项目设置接入一次性项目。手动配置时，在 GitLab 项目添加 `<PUBLIC_BASE_URL>/gitlab/webhook`，Secret Token 使用 `GITLAB_WEBHOOK_SECRET`。HTTPS 下启用 SSL 验证，选择合并请求、议题、评论和流水线事件。
2. 在控制台个人凭证设置中授权 Codex，再进入「项目设置 → Runner 凭证路由」，选择该项目，并在 Codex 行的「当前凭证」下拉框选中这份已授权的凭证。发起 `/review` 前确认显示「当前生效」。标准 Runner 自带 Codex 和 OpenCode。模型提供方授权、GitLab OAuth 和机器人令牌各自独立。
3. 用个人账号在一次性项目中打开小型 MR 并评论 `/review`。确认 GitLab webhook 投递成功、控制台出现同一 MR 的新审查任务，且任务结束后在该 MR 回报结果。Webhook 投递成功只代表收到事件。
4. 任务受阻时查看控制台状态。授权失败优先核对 Agent 与凭证绑定；启动失败检查宿主 Docker 是否已有 Runner 镜像，以及 Runner 网络是否匹配 Compose 项目。

继续阅读[日常使用](using-dev-agent.md)或[可选组件与发布镜像部署](../operations/deploy.md)。
