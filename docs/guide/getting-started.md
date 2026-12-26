# Get started with Docker Compose

For official images use the [release quickstart](../operations/deploy#release-setup). It skips the source build and requires no build runner. The instructions below cover source builds.

Use a dedicated Linux amd64 Docker host and a disposable GitLab project for the
first review. You need Docker Engine with Compose v2, Bash, Git, curl, OpenSSL,
and a separate GitHub Actions runner with Go **1.25.0** for the image build.
The build downloads public dependencies. GitLab and your
browser must both be able to reach the deployment URL. Configure TLS at your
reverse proxy, forward WebSocket upgrades, and restrict direct access to the
web port to that proxy. The Compose server uses the host Docker socket to
launch task containers, so keep this host separate from unrelated workloads.

## Build the images from source

The Runner build uses the exact Codex CLI version in `docker/runner.Dockerfile`. Leave `CODEX_CLI_VERSION` unset in the build job or match that version. Native OAuth for private questions and terminals depends on this tested protocol. For a mismatched image, rebuild and deploy the matching release digest. Changing a version label alone cannot fix the installed CLI.

In your fork, create a GitHub Actions build job on a hosted `ubuntu-24.04`
runner. Check out the intended commit, install Go from `cli/go.mod` with
`actions/setup-go`, and authenticate to your registry with GitHub Actions
secrets. Run the builds and their smoke checks in this CI job. The deployment
host pulls the resulting images. Replace the example registry prefix with
one you can push to. The web image includes CLI downloads from this checkout.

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

Save `images.env` as an artifact from this job and copy it to the deployment
host. It contains the source repository, its commit, and four verified digest references.
Authenticate the deployment host to the same registry and set the absolute
path to the receipt in the next step. Run subsequent commands from the new
`dev-agent` checkout.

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
compose up -d --wait docker-capture server web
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

This starts the services needed for GitLab review. For browser verification,
configure [Playwright or the legacy Grid override](../operations/deploy#task-browser).
The default stack starts no shared browser or recorder.

A [clean-host rehearsal on GitHub Actions](https://github.com/linghaoSu/dev-agent/actions/runs/47285625485/job/144881514236) built all four images from source, applied 91 migrations to an empty database, verified server health, and received HTTP 200 from the web console. The rehearsal built and started the images on the same isolated runner, so it did not exercise registry handoff. GitLab sign-in and the first review below require your own accounts.

## Connect a project and run a first review {#connect-project}

1. Sign in to the console with your GitLab Maintainer account. In project
   settings, connect your disposable project. If configuring by hand, add a
   GitLab project webhook at `<PUBLIC_BASE_URL>/gitlab/webhook`. Use
   `GITLAB_WEBHOOK_SECRET` as its Secret Token, enable SSL verification with
   HTTPS, and select merge request, issue, comment and pipeline events.
2. Authorize Codex in the console's personal credential settings. Then open
   Project Settings → Runner credential routing, select your project, and
   select that credential in the Codex row. Confirm that the credential is
   active for the project before posting `/review`. The public runner contains
   Codex and OpenCode. Provider authorization is separate from GitLab OAuth
   and the GitLab bot token.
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
