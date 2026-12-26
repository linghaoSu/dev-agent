#!/usr/bin/env bash
# Install or check an official release on a dedicated Linux Compose host.
set -euo pipefail

fail() { echo "$*" >&2; exit 1; }

action=${1:-}
tag=${2:-}
prepull=false
case "$action:$#" in
  init:2|check:2|up:2) ;;
  up:3) [[ $3 == --prepull ]] || fail "Expected --prepull."; prepull=true ;;
  upgrade:3|upgrade:4)
    previous=$(realpath -e -- "$3")
    if [[ $# == 4 ]]; then [[ $4 == --prepull ]] || fail "Expected --prepull."; prepull=true; fi ;;
  nightly:1) prepull=true ;;
  connect:4|connect:5) ;;
  check:1|targets:1|up:1) ;;
  *) fail "Usage: bash deploy/release.sh init TAG | upgrade TAG PREVIOUS_ENV [--prepull] | connect HOST:PORT ATESPACE CREDENTIAL_DIR [AUTHORITY] | targets | check [TAG] | up [TAG [--prepull]] | nightly" ;;
esac
cd "$(dirname "$0")"
if [[ $action == init || $action == upgrade ]]; then
  [[ ! -e .env && ! -L .env ]] || fail "Keeping existing deploy/.env. Back it up before upgrading."
fi
umask 077
tmp=$(mktemp -d .release.XXXXXXXX)
pending=
trap 'rm -rf -- "$tmp"; if [[ -n ${pending:-} ]]; then rm -f -- "$pending"; fi' EXIT
env_file=.env
manifest=/dev/null
repo=linghaoSu/dev-agent
if [[ $action == nightly ]]; then
  [[ -f .env && ! -L .env ]] || fail "Initialize an isolated installation first."
  mkdir -p .nightly
  exec 9<.nightly
  flock -n 9 || fail "Another nightly update is running."
  [[ ! -e .nightly/pending ]] || fail "Inspect the interrupted rollout in deploy/.nightly/pending before retrying."
  tag=v0.0.0-nightly.$(TZ=Asia/Shanghai date +%Y%m%d)
  if [[ -f .nightly/current ]] && grep -qFx "$tag" .nightly/current; then
    echo "Already deployed $tag."
    exit 0
  fi
  selection=$(bash nightly-release.sh "$tag")
  if [[ -z $selection ]]; then exit 0; fi
  read -r commit digest <<< "$selection"
  cp .env "$tmp/original"
  previous=$tmp/original
fi
if [[ $action != connect && ( $# -ge 2 || $action == nightly ) ]]; then
  [[ $tag =~ ^v[0-9][a-zA-Z0-9._-]*$ ]] || fail "Expected a release tag."
  if [[ $action != nightly ]]; then commit=$(git rev-parse HEAD); fi
  manifest=$tmp/manifest
  curl -qfsSL --proto '=https' --max-time 60 "https://github.com/$repo/releases/download/$tag/deployment-manifest.json" -o "$manifest"
  if [[ $action == nightly ]]; then
    [[ "sha256:$(sha256sum < "$manifest" | cut -d' ' -f1)" == "$digest" ]] || fail "Nightly manifest digest mismatch."
  fi
  GITHUB_REPOSITORY=$repo GITHUB_SHA=$commit RELEASE_TAG=$tag \
    bash ../scripts/github-release-manifest.sh "$manifest" --published ||
    fail "Check the release tag, checkout commit and GHCR access."
fi

if [[ $action == init ]]; then
  password=$(openssl rand -hex 24)
  secret=$(openssl rand -hex 32)
  key=$(openssl rand -base64 32)
  while IFS= read -r line; do
    case "$line" in
      SERVER_IMAGE=|WEB_IMAGE=|RUNNER_IMAGE=|POSTGRES_IMAGE=)
        name=${line%_IMAGE=}
        image=$(jq -er ".images.${name,,}" "$manifest")
        line+=$image ;;
      POSTGRES_PASSWORD=) line+=$password ;;
      DATABASE_URL=) line+="postgresql://ci_agent:$password@postgres:5432/ci_agent" ;;
      GITLAB_WEBHOOK_SECRET=) line+=$secret ;;
      GITLAB_USER_TOKEN_ENCRYPTION_KEY=) line+=$key ;;
    esac
    printf '%s\n' "$line"
  done < .env.example > "$tmp/.env"
  ln -T "$tmp/.env" .env
  echo "Created deploy/.env. Set PUBLIC_BASE_URL and the GitLab fields, then run bash deploy/release.sh up $tag."
  exit 0
fi

if [[ $action == up && $prepull == true ]]; then
  env_file=$tmp/.env
  cat .env > "$env_file"
elif [[ $action == upgrade || $action == nightly ]]; then
  env_file=$tmp/.env
  cat -- "$previous" > "$env_file"
  for name in server web runner postgres; do
    key=${name^^}_IMAGE
    # Limit automatic upgrades to the four unquoted pins written by init.
    [[ $(grep -c "^$key=" "$env_file") == 1 ]] &&
      grep -Eq "^$key=ghcr[.]io/${repo,,}-$name@sha256:[0-9a-f]{64}$" "$env_file" ||
      fail "Keep custom $key settings on the manual upgrade path."
    image=$(jq -er ".images.$name" "$manifest")
    sed -i "s|^$key=.*|$key=$image|" "$env_file"
  done
fi

if [[ $action == connect ]]; then
  dir=$4
  [[ -f .env && ! -L .env && $dir =~ ^/[a-zA-Z0-9._/-]+$ && -d $dir ]] ||
    fail "Use a regular deploy/.env and an absolute private credential directory."
  if grep -Eq '^[[:space:]]*(export[[:space:]]+)?(COMPOSE_FILE|SUBSTRATE_CONFIG_DIR)[[:space:]]*=' .env ||
    [[ -e $dir/config.json || -L $dir/config.json ]]; then
    fail "Keeping the existing Compose or Substrate configuration. Use the manual setup guide."
  fi
  mount=/run/secrets/substrate
  if [[ -f $dir/token && ! -e $dir/client.crt && ! -e $dir/client.key ]]; then
    auth='{"tokenFile":"/run/secrets/substrate/token"}'
  elif [[ -f $dir/client.crt && -f $dir/client.key && ! -e $dir/token ]]; then
    auth='{"certFile":"/run/secrets/substrate/client.crt","keyFile":"/run/secrets/substrate/client.key"}'
  else
    fail "Provide either token or both client.crt and client.key in the private directory."
  fi
  ca=
  if [[ -f $dir/ca.crt ]]; then ca=$mount/ca.crt; fi
  pending=$(mktemp "$dir/.config.XXXXXXXX")
  jq -n --arg address "$2" --arg atespace "$3" --arg authority "${5:-}" --arg caFile "$ca" --argjson auth "$auth" \
    '{ $address, $atespace, $authority, $caFile } + $auth | map_values(select(. != ""))' > "$pending"
  env_file=$tmp/.env
  cp .env "$tmp/original"
  cat "$tmp/original" > "$env_file"
  printf '\nCOMPOSE_FILE=docker-compose.yml:examples/substrate-external.compose.yml\nSUBSTRATE_CONFIG_DIR=%s\n' "$dir" >> "$env_file"
fi

# Compose otherwise prefers exported shell values, including an unrelated DATABASE_URL.
unset SERVER_IMAGE WEB_IMAGE RUNNER_IMAGE POSTGRES_IMAGE COMPOSE_FILE
unset POSTGRES_USER POSTGRES_DB POSTGRES_PASSWORD DATABASE_URL PUBLIC_BASE_URL WEB_PORT RUNNER_DOCKER_NETWORK
unset GITLAB_URL GITLAB_FE_PR_TOKEN GITLAB_FE_PR_TOKEN_NAME GITLAB_OAUTH_CLIENT_ID GITLAB_OAUTH_CLIENT_SECRET
unset GITLAB_USER_TOKEN_ENCRYPTION_KEY GITLAB_WEBHOOK_SECRET
if [[ $prepull == true ]]; then unset CODEX_RUNNER_IMAGE CLAUDE_RUNNER_IMAGE OPENCODE_RUNNER_IMAGE CODING_AGENT_ADDONS; fi
if grep -q '^SUBSTRATE_CONFIG_DIR=' "$env_file"; then unset SUBSTRATE_CONFIG_DIR; fi
compose() { docker compose --project-name dev-agent --env-file "$env_file" "$@"; }

# Resolve Compose interpolation once for checks. Never print or source the secrets file.
compose config --format json | jq -e --slurpfile release "$manifest" '
  $release[0].images as $images |
  if $images and (
    .services.server.image != $images.server or .services["docker-capture"].image != $images.server or
    .services.web.image != $images.web or .services.postgres.image != $images.postgres or
    .services.server.environment.RUNNER_IMAGE != $images.runner)
  then error("Compose images do not match the release manifest.") else . end |
  .services.server.environment |
  if ( [.GITLAB_FE_PR_TOKEN, .GITLAB_FE_PR_TOKEN_NAME, .GITLAB_WEBHOOK_SECRET] | any(. == null or . == "") )
  then error("Fill in the GitLab bot token, username and webhook secret in deploy/.env.")
  else {RUNNER_IMAGE, SUBSTRATE_ACTOR_CLEANUP_CONFIG_FILE, CODEX_RUNNER_IMAGE, CLAUDE_RUNNER_IMAGE,
        OPENCODE_RUNNER_IMAGE, CODING_AGENT_ADDONS} end' > "$tmp/settings.json"
settings=$(jq -r '[.RUNNER_IMAGE, .SUBSTRATE_ACTOR_CLEANUP_CONFIG_FILE // ""] | @tsv' "$tmp/settings.json")
IFS=$'\t' read -r runner substrate <<< "$settings"
if [[ $action == targets ]]; then
  [[ -n $substrate ]] || fail "Configure external Substrate first."
  compose run --rm --no-deps --pull never -w /app/apps/server server node --import tsx src/runtime/substrate/check-egress.ts --targets
  exit 0
fi
pull_policy=()
if [[ $prepull == true ]]; then
  bash pull-release.sh "$manifest" "$tmp/settings.json" || fail "Release pull failed. No rollout or migration."
  if [[ $action != upgrade ]]; then compose pull redis; fi
  pull_policy=(--pull never)
elif [[ $action == up ]]; then
  docker pull -- "$runner"
  compose pull
fi
if [[ $action == connect ]]; then
  compose run --rm --no-deps -w /app/apps/server -e "SUBSTRATE_ACTOR_CLEANUP_CONFIG_FILE=$mount/${pending##*/}" \
    server node --import tsx src/runtime/substrate/check-control.ts
  cmp -s "$tmp/original" .env || fail "deploy/.env changed during the Control check. Retry with the current settings."
  ln -T "$pending" "$dir/config.json"
  if ! mv -T "$env_file" .env; then
    rm -- "$dir/config.json"
    fail "Could not enable Substrate in deploy/.env."
  fi
  echo "Connected external Substrate. No project routes enabled."
  exit 0
fi
if [[ -n "$substrate" ]]; then
  compose run --rm --no-deps "${pull_policy[@]}" -w /app/apps/server server node --import tsx src/runtime/substrate/check-control.ts --with-egress
fi
if [[ $action == upgrade ]]; then
  ln -T "$env_file" .env
  echo "Prepared deploy/.env. Review mounts and drain the running stack before bash deploy/release.sh up $tag."
  exit 0
fi
if [[ $action == check ]]; then
  echo "Compose preflight passed. No migrations or rollout."
  exit 0
fi
if [[ $action == up && $prepull == true ]]; then
  cmp -s "$env_file" .env || fail "deploy/.env changed during preflight."
elif [[ $action == nightly ]]; then
  cmp -s "$tmp/original" .env || fail "deploy/.env changed during preflight."
  [[ $tag == "v0.0.0-nightly.$(TZ=Asia/Shanghai date +%Y%m%d)" ]] || fail "A new nightly day started during preflight."
  printf '%s\n' "$tag" "$commit" "$digest" > .nightly/pending
fi
compose up -d --wait "${pull_policy[@]}" postgres redis
compose run --rm --no-deps "${pull_policy[@]}" server pnpm --filter @ci-agent/server exec prisma migrate deploy
compose up -d --wait "${pull_policy[@]}"
compose exec -T server curl -fsS -o /dev/null http://127.0.0.1:8787/healthz
address=$(compose port web 80)
status=$(curl -qfsS --noproxy '*' --retry 5 --retry-connrefused --max-time 10 -o /dev/null -w '%{http_code}' "http://127.0.0.1:${address##*:}/")
[[ $status == 200 ]] || fail "Web returned HTTP $status."
if [[ $action == nightly ]]; then
  cmp -s "$tmp/original" .env || fail "deploy/.env changed during rollout. Reconcile the running stack manually."
  mv -T "$env_file" .env
  mv -T .nightly/pending .nightly/current
  echo "Deployed $tag at $commit."
fi
echo "Server healthy. Web HTTP 200."
