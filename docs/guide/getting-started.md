# Get started with Docker Compose

[简体中文](../zh/guide/getting-started.md)

Use a dedicated Linux amd64 Docker host and a disposable GitLab project for the
first review. You need Docker Engine with Compose v2, Bash, Git, curl, OpenSSL,
and Go **1.25.0**. The build downloads public dependencies. GitLab and your
browser must both be able to reach the deployment URL. Configure TLS at your
reverse proxy, forward WebSocket upgrades, and restrict direct access to the
web port to that proxy. The Compose server uses the host Docker socket to
launch task containers, so keep this host separate from unrelated workloads.

## Build the images from source

Use the same checkout for the server, web, runner, and PostgreSQL images.
The web image includes CLI downloads built from that checkout.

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

Run the build on the Compose host or transfer all four images to it through your
own registry. For a registry-backed deployment, use the matching immutable
references from your registry in the next step.

## Prepare GitLab access and deployment settings

1. Create a confidential GitLab OAuth application with the `api` and
   `write_repository` scopes. Register the complete redirect URL
   `https://agent.example.com/api/auth/gitlab/callback`, using your deployment
   origin in place of the example.
2. Create a dedicated GitLab bot account with a classic API token scoped
   `api`. Give it Developer access to the disposable project. Use the
   account's actual username without the leading `@`. Use a separate human
   Maintainer account to connect the project and issue the first review.
3. Generate local settings with restrictive permissions. Change the deployment
   origin and fill in the GitLab fields in a local editor. Keep the encryption
   key with your deployment backups because stored credentials depend on it.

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

Use your GitLab instance origin for `GITLAB_URL`. Keep the Compose project name
`dev-agent` in the commands below so its default network matches
`RUNNER_DOCKER_NETWORK`. If you change the project name, change the network
setting with it.

## Start and check the stack

Run from the checkout root in Bash. The Web and Server names below are Compose
services. Runner is an image launched by the server as tasks arrive.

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

If you changed `WEB_PORT`, check that port instead. Verify the console through
the real HTTPS origin as well. The server health endpoint is internal to the
server container. For startup failures, inspect `compose logs --tail=100 server
postgres web` on the host and keep the logs private.

This starts the services needed for GitLab review. The Compose file also
defines optional Selenium services for browser tools. Start those separately
only if needed, with their published ports restricted to trusted clients.

A [clean-host rehearsal on GitHub Actions](https://github.com/linghaoSu/dev-agent/actions/runs/47284972825) built all four images from source, applied 91 migrations to an empty database, and reached the web console and server health endpoint. GitLab sign-in and the first review below require your own accounts.

## Connect a project and run a first review

1. Sign in to the console with your GitLab Maintainer account. In project
   settings, connect your disposable project. If configuring by hand, add a
   GitLab project webhook at `<PUBLIC_BASE_URL>/gitlab/webhook`. Use
   `GITLAB_WEBHOOK_SECRET` as its Secret Token, enable SSL verification with
   HTTPS, and select merge request, issue, comment and pipeline events.
2. Authorize Codex in the console's personal credential settings and bind its
   credential for the project as needed. The public runner contains the Codex
   and OpenCode executables. Provider authorization is separate from GitLab
   OAuth and the GitLab bot token.
3. From a human account, open a small merge request in the disposable project
   and post `/review` in a comment. Check that GitLab records a successful
   webhook delivery, that the console shows a new review task for the MR, and
   that the finished task posts a result on the same MR. A successful delivery
   alone only confirms the webhook was received.
4. If a task is blocked, check its status in the console. For authorization
   failures, verify the selected agent and its credential binding. For startup
   failures, check that the runner image is in the host Docker daemon and the
   runner network matches the Compose project.

Continue with [daily usage](using-dev-agent.md) or
[optional components and release deployment](../operations/deploy.md).
