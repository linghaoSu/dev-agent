#!/usr/bin/env bash
# First installation on a dedicated Linux Compose host.
set -euo pipefail
cd "$(dirname "$0")"

fail() { echo "$*" >&2; exit 1; }

if [[ $# == 2 && $1 == init ]]; then
  [[ ! -e .env && ! -L .env ]] || fail "Keeping existing deploy/.env. Back it up before upgrading."
  [[ $2 =~ ^v[0-9][a-zA-Z0-9._-]*$ ]] || fail "Expected a release tag."
  umask 077
  tmp=$(mktemp -d .release.XXXXXXXX)
  trap 'rm -rf -- "$tmp"' EXIT
  repo=linghaoSu/dev-agent
  commit=$(git rev-parse HEAD)
  curl -qfsSL --proto '=https' --max-time 60 "https://github.com/$repo/releases/download/$2/deployment-manifest.json" -o "$tmp/manifest"
  GITHUB_REPOSITORY=$repo GITHUB_SHA=$commit RELEASE_TAG=$2 \
    bash ../scripts/github-release-manifest.sh "$tmp/manifest" --published ||
    fail "Check the release tag, checkout commit and GHCR access."

  password=$(openssl rand -hex 24)
  secret=$(openssl rand -hex 32)
  key=$(openssl rand -base64 32)
  while IFS= read -r line; do
    case "$line" in
      SERVER_IMAGE=|WEB_IMAGE=|RUNNER_IMAGE=|POSTGRES_IMAGE=)
        name=${line%_IMAGE=}
        image=$(jq -er ".images.${name,,}" "$tmp/manifest")
        line+=$image ;;
      POSTGRES_PASSWORD=) line+=$password ;;
      DATABASE_URL=) line+="postgresql://ci_agent:$password@postgres:5432/ci_agent" ;;
      GITLAB_WEBHOOK_SECRET=) line+=$secret ;;
      GITLAB_USER_TOKEN_ENCRYPTION_KEY=) line+=$key ;;
    esac
    printf '%s\n' "$line"
  done < .env.example > "$tmp/.env"
  ln -T "$tmp/.env" .env
  echo "Created deploy/.env. Set PUBLIC_BASE_URL and the GitLab fields, then run bash deploy/release.sh up."
  exit 0
fi

[[ $# == 1 && $1 == up ]] || fail "Usage: bash deploy/release.sh init TAG | up"
# Compose otherwise prefers exported shell values, including an unrelated DATABASE_URL.
unset SERVER_IMAGE WEB_IMAGE RUNNER_IMAGE POSTGRES_IMAGE COMPOSE_FILE
unset POSTGRES_USER POSTGRES_DB POSTGRES_PASSWORD DATABASE_URL PUBLIC_BASE_URL WEB_PORT RUNNER_DOCKER_NETWORK
unset GITLAB_URL GITLAB_FE_PR_TOKEN GITLAB_FE_PR_TOKEN_NAME GITLAB_OAUTH_CLIENT_ID GITLAB_OAUTH_CLIENT_SECRET
unset GITLAB_USER_TOKEN_ENCRYPTION_KEY GITLAB_WEBHOOK_SECRET
compose() { docker compose --project-name dev-agent --env-file .env "$@"; }

# Resolve Compose interpolation once for checks. Never print or source the secrets file.
settings=$(compose config --format json | jq -er '
  .services.server.environment |
  if ( [.GITLAB_FE_PR_TOKEN, .GITLAB_FE_PR_TOKEN_NAME, .GITLAB_WEBHOOK_SECRET] | any(. == null or . == "") )
  then error("Fill in the GitLab bot token, username and webhook secret in deploy/.env.")
  else [.RUNNER_IMAGE, .SUBSTRATE_ACTOR_CLEANUP_CONFIG_FILE // ""] | @tsv end')
IFS=$'\t' read -r runner substrate <<< "$settings"
docker pull -- "$runner"
compose pull
if [[ -n "$substrate" ]]; then
  compose run --rm --no-deps -w /app/apps/server server node --import tsx src/runtime/substrate/check-control.ts
fi
compose up -d --wait postgres redis
compose run --rm --no-deps server pnpm --filter @ci-agent/server exec prisma migrate deploy
compose up -d --wait
compose exec -T server curl -fsS -o /dev/null http://127.0.0.1:8787/healthz
address=$(compose port web 80)
status=$(curl -qfsS --noproxy '*' --retry 5 --retry-connrefused --max-time 10 -o /dev/null -w '%{http_code}' "http://127.0.0.1:${address##*:}/")
[[ $status == 200 ]] || fail "Web returned HTTP $status."
echo "Server healthy. Web HTTP 200."
