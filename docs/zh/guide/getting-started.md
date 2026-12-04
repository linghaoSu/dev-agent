# 使用 Docker Compose 开始部署

[English](../../guide/getting-started.md)

首次部署使用独立 Linux amd64 Docker 主机和一次性 GitLab 项目。需要 Docker Engine、Compose v2、Bash、Git、curl、OpenSSL，以及 Go **1.25.0**。构建会下载公开依赖。浏览器和 GitLab 都需要能访问部署地址。使用反向代理提供 TLS，转发 WebSocket Upgrade，并限制只有代理能访问 Web 端口。Compose 服务端通过宿主 Docker socket 启动任务容器，请与无关工作负载隔离。

## 从源码构建镜像

服务端、Web、Runner 和 PostgreSQL 使用同一提交。Web 镜像包含从该提交构建的 CLI 下载。

```bash
git clone https://github.com/linghaoSu/dev-agent.git
cd dev-agent

export GITHUB_REPOSITORY=linghaoSu/dev-agent
export GITHUB_SHA="$(git rev-parse HEAD)"
CI_AGENT_SKIP_TESTS=1 CI_AGENT_VERSION="0.1.0-${GITHUB_SHA:0:12}" sh cli/build.sh

for component in server web runner postgres; do
  bash scripts/github-build-image.sh "$component" "local/dev-agent-$component:$GITHUB_SHA"
done
```

可以直接在 Compose 主机构建，也可通过自己的镜像仓库把四个镜像交付到该主机。使用镜像仓库时，在下方配置里填写同一批次的不可变镜像引用。

## 准备 GitLab 权限与部署配置

1. 创建机密型 GitLab OAuth 应用，勾选 `api` 和 `write_repository`。登记完整回调 `https://agent.example.com/api/auth/gitlab/callback`，将示例域名替换为实际部署 origin。
2. 创建专用 GitLab 机器人账号，为它生成带 `api` 权限的经典令牌，并在一次性项目中授予 Developer。填写真实机器人用户名，不带 `@`。项目接入、首次验证使用单独的个人 Maintainer 账号。
3. 以受限权限生成配置。在本机编辑器中替换部署地址、补齐 GitLab 字段。备份部署时一并保管加密密钥，已保存的凭证依赖该密钥解密。

```bash
(
set -eCu
umask 077
db_password="$(openssl rand -hex 24)"
webhook_secret="$(openssl rand -hex 32)"
encryption_key="$(openssl rand -base64 32)"

cat > deploy/.env <<ENV
SERVER_IMAGE=local/dev-agent-server:$GITHUB_SHA
WEB_IMAGE=local/dev-agent-web:$GITHUB_SHA
RUNNER_IMAGE=local/dev-agent-runner:$GITHUB_SHA
POSTGRES_IMAGE=local/dev-agent-postgres:$GITHUB_SHA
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
)
```

自建 GitLab 请将 `GITLAB_URL` 改为该实例的 origin。下方统一使用 `dev-agent` 作为 Compose 项目名，以匹配 `RUNNER_DOCKER_NETWORK`。更改项目名时同步修改该网络配置。

## 启动并检查服务

在源码根目录用 Bash 执行。Web 和 Server 是 Compose 服务，Runner 则由服务端收到任务后从镜像启动。

```bash
compose() { docker compose --project-name dev-agent --env-file deploy/.env -f deploy/docker-compose.yml "$@"; }
compose config --quiet
compose up -d --wait postgres redis
compose run --rm server pnpm --filter @ci-agent/server exec prisma migrate deploy
compose up -d --wait server web
compose ps
compose exec -T server curl -fsS http://127.0.0.1:8787/healthz
web_status="$(curl -fsS -o /dev/null -w '%{http_code}' http://127.0.0.1:8080/)"
printf 'Web HTTP %s\n' "$web_status"
test "$web_status" = 200
```

若修改了 `WEB_PORT`，改查对应端口，并用真实 HTTPS 地址打开控制台确认可达。服务端健康探针位于容器内部。启动失败时，可在宿主机执行 `compose logs --tail=100 server postgres web`，请妥善保管日志。

这些服务足以完成 GitLab 审查。Compose 中还定义了可选的 Selenium 服务，仅在需要浏览器工具时单独启动，并限制发布端口仅供受信客户端访问。

[GitHub Actions 全新环境演练](https://github.com/linghaoSu/dev-agent/actions/runs/47284972825)从源码构建了四个镜像，在空数据库上执行了 91 项迁移，并访问了 Web 控制台和服务端健康端点。下面的 GitLab 登录和首次评审需要使用你自己的账号。

## 接入项目并完成首次审查

1. 用 GitLab Maintainer 账号登录控制台，从项目设置接入一次性项目。手动配置时，在 GitLab 项目添加 `<PUBLIC_BASE_URL>/gitlab/webhook`，Secret Token 使用 `GITLAB_WEBHOOK_SECRET`。HTTPS 下启用 SSL 验证，选择合并请求、议题、评论和流水线事件。
2. 在控制台个人凭证设置中授权 Codex，按需绑定项目。标准 Runner 自带 Codex 和 OpenCode 可执行文件。模型提供方授权、GitLab OAuth 和机器人令牌各自独立。
3. 用个人账号在一次性项目中打开小型 MR 并评论 `/review`。确认 GitLab webhook 投递成功、控制台出现同一 MR 的新审查任务，且任务结束后在该 MR 回报结果。Webhook 投递成功只代表收到事件。
4. 任务受阻时查看控制台状态。授权失败优先核对 Agent 与凭证绑定；启动失败检查宿主 Docker 是否已有 Runner 镜像，以及 Runner 网络是否匹配 Compose 项目。

继续阅读[日常使用](using-dev-agent.md)或[可选组件与发布镜像部署](../operations/deploy.md)。
