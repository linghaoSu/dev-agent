#!/usr/bin/env bash
# Install or check an official release on a dedicated Linux Compose host.
set -euo pipefail

fail() { echo "$*" >&2; exit 1; }

action=${1:-}
tag=${2:-}
prepull=false
receiver=false
case "$action:$#" in
  inspect-restore:11) exec bash "$(dirname "$0")/inspect-restore.sh" "${@:2}" ;;
  guide:2|init:2|check:2|up:2) ;;
  check:3|up:3)
    if [[ $3 == --receiver ]]; then receiver=true
    elif [[ $action == up && $3 == --prepull ]]; then prepull=true
    else fail "Expected --receiver for an existing receiver or --prepull with up."; fi ;;
  upgrade:3|upgrade:4)
    previous=$(realpath -e -- "$3" 2>/dev/null) && [[ -f $previous && -r $previous ]] ||
      fail "Check that the previous settings file exists and is readable."
    if [[ $# == 4 ]]; then [[ $4 == --prepull ]] || fail "Expected --prepull."; prepull=true; fi ;;
  nightly:1|nightly:3)
    if [[ $# == 3 ]]; then
      [[ $2 == --expect-manifest && $3 =~ ^sha256:[0-9a-f]{64}$ ]] || fail "Expected --expect-manifest sha256:DIGEST."
    fi
    prepull=true ;;
  connect:4|connect:5) ;;
  targets:2) [[ $2 == --callback || $2 == --routes ]] || fail "Expected --callback or --routes." ;;
  targets:3) [[ $2 == --review-origin ]] || fail "Expected --review-origin HTTPS_ORIGIN." ;;
  check:1|targets:1|up:1) ;;
  *) fail "Usage: bash deploy/release.sh guide TAG | init TAG | upgrade TAG PREVIOUS_ENV [--prepull] | connect HOST:PORT ATESPACE CREDENTIAL_DIR [AUTHORITY] | targets [--routes | --callback | --review-origin HTTPS_ORIGIN] | check [TAG [--receiver]] | up [TAG [--prepull | --receiver]] | nightly [--expect-manifest sha256:DIGEST] | inspect-restore MANIFEST --expect-manifest sha256:DIGEST DUMP PROJECT_ID PROJECT_PATH MR_IID SOURCE_BRANCH TARGET_BRANCH MIRROR" ;;
esac
cd "$(dirname "$0")"
if [[ $action == init || $action == upgrade ]]; then
  [[ ! -e .env && ! -L .env ]] || fail "Keeping existing deploy/.env. Back it up before upgrading."
fi
check_upgrade_location() {
  local old_dir=${1%/*} here
  here=$(pwd -P)
  if [[ $here == "$old_dir" || ( $old_dir == */deploy && $here/ == "${old_dir%/*}/"* ) ]]; then
    fail "Keep the previous checkout intact. Prepare the upgrade in a separate directory."
  fi
  [[ ! -e $old_dir/.nightly/pending ]] || fail "Resolve the interrupted rollout in the previous checkout first."
}
if [[ $action == upgrade ]]; then check_upgrade_location "$previous"; fi
# Compose otherwise prefers exported shell values, including an unrelated DATABASE_URL.
unset SERVER_IMAGE WEB_IMAGE RUNNER_IMAGE POSTGRES_IMAGE COMPOSE_FILE
unset POSTGRES_USER POSTGRES_DB POSTGRES_PASSWORD DATABASE_URL PUBLIC_BASE_URL WEB_PORT RUNNER_DOCKER_NETWORK
unset GITLAB_URL GITLAB_FE_PR_TOKEN GITLAB_FE_PR_TOKEN_NAME GITLAB_OAUTH_CLIENT_ID GITLAB_OAUTH_CLIENT_SECRET
unset GITLAB_USER_TOKEN_ENCRYPTION_KEY GITLAB_WEBHOOK_SECRET
if [[ $prepull == true || $receiver == true || $action == guide ]]; then unset CODEX_RUNNER_IMAGE CLAUDE_RUNNER_IMAGE OPENCODE_RUNNER_IMAGE CODING_AGENT_ADDONS; fi
umask 077
tmp=$(mktemp -d .release.XXXXXXXX)
pending=
receiver_step=version
finish_release() {
  local status=$? next
  rm -rf -- "$tmp"
  if [[ -n ${pending:-} ]]; then rm -f -- "$pending"; fi
  # Suggest only the read-only check, including when the operator requested up.
  if [[ $receiver == true && $status != 0 && -n $receiver_step ]]; then
    case "$receiver_step" in
      version) next="[release operator] Verify the tag, checkout and pinned images against the release manifest." ;;
      configuration) next="[deployment operator] Correct the receiver settings or mounts identified above." ;;
      authorization) next="[cluster operator] Verify the mounted identity's scoped GetActor access in the original Atespace." ;;
      control) next="[cluster operator] Check the Control gRPC route and API compatibility with Substrate v1.1.0." ;;
      network) next="[network operator] Check the failed Docker network or Server route above against the receiver's network policy." ;;
      database) next="[database operator] Reconcile outstanding work and migration history with the original operators." ;;
    esac
    [[ $tag =~ ^v[0-9][a-zA-Z0-9._-]*$ ]] || tag='"$tag"'
    printf 'NEXT %s\nRecheck: bash deploy/release.sh check %s --receiver\n' "$next" "$tag" >&2
  fi
}
trap finish_release EXIT
env_file=.env
manifest=/dev/null
repo=linghaoSu/dev-agent
check_official_pins() {
  # Limit automatic upgrades to the four unquoted pins written by init.
  local name key
  for name in server web runner postgres; do
    key=${name^^}_IMAGE
    [[ $(grep -c "^$key=" "$1") == 1 ]] &&
      grep -Eq "^$key=ghcr[.]io/${repo,,}-$name@sha256:[0-9a-f]{64}$" "$1" ||
      fail "Keep custom $key settings on the manual upgrade path."
  done
}
if [[ $action == nightly ]]; then
  [[ -f .env && ! -L .env ]] || fail "Initialize an isolated installation first."
fi
if [[ $action == nightly || $action == guide ]]; then
  mkdir -p .nightly
  exec 9<.nightly
  flock -n 9 || fail "Another nightly update or installation guide is running."
  [[ ! -e .nightly/pending ]] || fail "Inspect the interrupted rollout in deploy/.nightly/pending. Reconcile running images, migrations and health before archiving it and retrying."
fi
if [[ $action == guide ]]; then
  # Only the prompts may consume input, even when Compose attaches to a container.
  exec 8<&0 </dev/null
  ask() {
    printf '%s ' "$1"
    IFS= read -r "$2" <&8 || { echo "Stopped before startup."; exit 0; }
  }
  guide_missing() {
    # Compose resolves quoted values and references. Only missing key names leave this pipeline.
    local field
    {
      printf 'services:\n  inputs:\n    image: scratch\n    environment:\n'
      for field in POSTGRES_PASSWORD DATABASE_URL GITLAB_USER_TOKEN_ENCRYPTION_KEY GITLAB_WEBHOOK_SECRET \
          GITLAB_OAUTH_CLIENT_ID GITLAB_OAUTH_CLIENT_SECRET GITLAB_FE_PR_TOKEN GITLAB_FE_PR_TOKEN_NAME; do
        printf '      %s: ${%s:-}\n' "$field" "$field"
      done
    } | docker compose --project-name dev-agent --env-file "$1" -f - config --format json 2>/dev/null |
      jq -er '.services.inputs.environment | to_entries | map(select((.value // "") == "") | .key) |
        if any(.[]; . == "POSTGRES_PASSWORD" or . == "DATABASE_URL" or . == "GITLAB_USER_TOKEN_ENCRYPTION_KEY" or . == "GITLAB_WEBHOOK_SECRET")
        then error("Restore the original database and secret settings before continuing. Missing " + join(" "))
        else join(" ") end'
  }
  guide_layout() {
    if grep -E '^[[:space:]]*(export[[:space:]]+)?COMPOSE_FILE[[:space:]]*=' "$1" |
        grep -Ev '^COMPOSE_FILE=docker-compose[.]yml(:examples/substrate-external[.]compose[.]yml)?$' >/dev/null; then
      fail "Review custom Compose files using the manual upgrade path."
    fi
    if grep -Fxq 'COMPOSE_FILE=docker-compose.yml:examples/substrate-external.compose.yml' "$1"; then
      grep -Eq '^[[:space:]]*(export[[:space:]]+)?SUBSTRATE_CONFIG_DIR[[:space:]]*=.+' "$1" ||
        fail "Restore the original SUBSTRATE_CONFIG_DIR in the private settings before checking this connection."
    elif grep -Eq '^[[:space:]]*(export[[:space:]]+)?SUBSTRATE_CONFIG_DIR[[:space:]]*=' "$1"; then
      fail "SUBSTRATE_CONFIG_DIR has no external Compose override. Verify the saved config.json privately and complete the manual connection in docs/operations/substrate-external.md."
    fi
    # Once Compose resolves a relative source against the new checkout it looks absolute.
    if ! (unset COMPOSE_FILE SUBSTRATE_CONFIG_DIR
      docker compose --project-name dev-agent --env-file "$1" config --no-path-resolution --format json 2>/dev/null |
        jq -e 'all(.services[].volumes[]?; .type != "bind" or (.source | startswith("/"))) and
          (.services.server.environment |
            all([.CODEX_RUNNER_IMAGE, .CLAUDE_RUNNER_IMAGE, .OPENCODE_RUNNER_IMAGE][]; (. // "") == "") and
            ((.CODING_AGENT_ADDONS // "") | . == "" or . == "[]"))' >/dev/null); then
      fail "Review relative mounts, custom runner images or invalid settings using the manual upgrade path."
    fi
  }
  echo "Where will tasks run? Both options use Docker Compose for Dev Agent services."
  echo "  1  Docker              Run task containers on this host."
  echo "  2  Existing Substrate  Connect an external Kubernetes cluster for routed projects."
  ask "Choose 1 or 2." choice
  case $choice in
    1|docker) backend=Docker ;;
    2|substrate) backend=Substrate ;;
    *) fail "Choose Docker or Substrate to continue." ;;
  esac
  settings_file=.env
  if [[ -e .env || -L .env ]]; then
    echo "Keeping deploy/.env. Skip initialization, run check, then confirm up to start."
  else
    echo "Upgrading? Back up the database, settings and credentials, drain tasks and keep the old checkout."
    echo "Use the manual upgrade for custom images, relative mounts or private Compose files."
    ask "Type new to initialize, or enter the absolute path to the previous deploy/.env." previous
    if [[ $previous == new ]]; then
      echo "Initialize private settings, review them, run check, then confirm up to start."
      bash release.sh init "$tag" >/dev/null
      echo "Created private deploy/.env with fresh database, webhook and encryption secrets."
      echo "Review PUBLIC_BASE_URL (HTTPS) and GITLAB_URL for this installation."
    else
      [[ $previous == /* && -f $previous ]] || fail "Expected the absolute path to the previous deploy/.env."
      previous=$(realpath -e -- "$previous")
      check_upgrade_location "$previous"
      check_official_pins "$previous"
      echo "Copy the previous settings with updated pins, review them, run check, then confirm up to switch."
      settings_file=$previous
    fi
  fi
  [[ -f $settings_file && ! -L $settings_file ]] || fail "Use a regular deploy/.env."
  missing=$(guide_missing "$settings_file") || fail "Check the settings file before continuing."
  if [[ -n $missing ]]; then
    if [[ $settings_file != .env ]]; then
      # Reject incompatible layouts before asking for private inputs. Only the
      # offline Compose config sees placeholders for the missing fields.
      (
        for field in $missing; do export "$field=missing-for-layout"; done
        guide_layout "$settings_file"
      )
      cat -- "$settings_file" > "$tmp/upgrade.env"
      settings_file=$tmp/upgrade.env
      echo "Only this temporary copy will be discarded if you stop before preflight."
    fi
    echo "Use a private editor to add or complete these required settings in deploy/$settings_file."
    echo "$missing"
  fi
  echo "Never paste secrets into this guide. Preflight may pull the Server and PostgreSQL images."
  ask "Type check when ready, or press Enter to stop and rerun this guide later." answer
  [[ $answer == check ]] || exit 0
  [[ -f $settings_file && ! -L $settings_file ]] || fail "Use a regular settings file."
  if [[ $settings_file != .env ]]; then
    guide_layout "$settings_file"
    bash release.sh upgrade "$tag" "$settings_file" >/dev/null
    echo "Prepared deploy/.env with the new release pins. Verify the copied settings and mounts."
  fi
fi
if [[ $action == nightly ]]; then
  tag=v0.0.0-nightly.$(TZ=Asia/Shanghai date +%Y%m%d)
  if [[ -f .nightly/current ]] && grep -qFx "$tag" .nightly/current; then
    [[ $# == 1 || $(sed -n '3p' .nightly/current) == "${3:-}" ]] || fail "Running nightly differs from the verified candidate."
    echo "Already deployed $tag."
    exit 0
  fi
  selection=$(bash nightly-release.sh "$tag")
  if [[ -z $selection ]]; then
    [[ $# == 1 ]] || fail "The verified candidate is no longer published."
    exit 0
  fi
  read -r commit digest <<< "$selection"
  [[ $# == 1 || $digest == "${3:-}" ]] || fail "Published nightly differs from the verified candidate. No rollout or migration."
  cp .env "$tmp/original"
  previous=$tmp/original
fi
if [[ $action != connect && $action != targets && ( $# -ge 2 || $action == nightly ) ]]; then
  [[ $tag =~ ^v[0-9][a-zA-Z0-9._-]*$ ]] || fail "Expected a release tag. Copy the tag from a published release containing deployment-manifest.json."
  if [[ $action != nightly ]]; then commit=$(git rev-parse HEAD); fi
  manifest=$tmp/manifest
  status=$(curl -qfsSL --proto '=https' --max-time 60 "https://github.com/$repo/releases/download/$tag/deployment-manifest.json" \
    -o "$manifest" -w '%{http_code}' 2>/dev/null) || {
    case $status in
      404) fail "Release manifest not found (HTTP 404). Copy the tag from a published release containing deployment-manifest.json and use its matching checkout." ;;
      401|403) fail "Release download denied (HTTP $status). Restore anonymous access to the public GitHub release assets from this host." ;;
      000|'') fail "Cannot reach the release assets. Check DNS, the proxy and TLS trust for GitHub on this host, then retry the same command." ;;
      *) fail "Release download failed (HTTP $status). Check GitHub release asset availability before retrying." ;;
    esac
  }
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

if [[ $receiver == true || $action == guide || ( $action == up && -n $tag ) ]]; then
  receiver_step=configuration
  env_file=$tmp/.env
  cat .env > "$env_file"
elif [[ $action == upgrade || $action == nightly ]]; then
  env_file=$tmp/.env
  cat -- "$previous" > "$env_file"
  check_official_pins "$env_file"
  for name in server web runner postgres; do
    key=${name^^}_IMAGE
    image=$(jq -er ".images.$name" "$manifest")
    sed -i "s|^$key=.*|$key=$image|" "$env_file"
  done
fi

connection_credentials() {
  dir=$1
  [[ -f .env && ! -L .env ]] || fail "Use a regular deploy/.env."
  if [[ ! $dir =~ ^/[a-zA-Z0-9._/-]+$ || ! -d $dir ]]; then
    echo "Use an existing absolute private credential directory." >&2
    return 1
  fi
  if [[ -e $dir/config.json || -L $dir/config.json ]]; then
    fail "Keeping the existing config.json. Verify it privately and finish the manual connection in docs/operations/substrate-external.md before running bash deploy/release.sh check."
  fi
  if grep -Eq '^[[:space:]]*(export[[:space:]]+)?(COMPOSE_FILE|SUBSTRATE_CONFIG_DIR)[[:space:]]*=' .env; then
    fail "Keeping the existing Compose or Substrate configuration. Follow the manual setup in docs/operations/substrate-external.md."
  fi
  mount=/run/secrets/substrate
  if [[ -f $dir/token && ! -e $dir/client.crt && ! -e $dir/client.key ]]; then
    auth='{"tokenFile":"/run/secrets/substrate/token"}'
  elif [[ -f $dir/client.crt && -f $dir/client.key && ! -e $dir/token ]]; then
    auth='{"certFile":"/run/secrets/substrate/client.crt","keyFile":"/run/secrets/substrate/client.key"}'
  else
    echo "Provide either token or both client.crt and client.key in the private directory." >&2
    return 1
  fi
  ca=
  if [[ -f $dir/ca.crt ]]; then ca=$mount/ca.crt; fi
}
prepare_connection() {
  pending=$(mktemp "$dir/.config.XXXXXXXX" 2>/dev/null) || fail "Check write access to the private credential directory."
  jq -n --arg address "$1" --arg atespace "$2" --arg authority "$3" --arg caFile "$ca" --argjson auth "$auth" \
    '{ $address, $atespace, $authority, $caFile } + $auth | map_values(select(. != ""))' > "$pending"
  cp "$env_file" "$tmp/original"
  env_file=$tmp/.env
  cat "$tmp/original" > "$env_file"
  printf '\nCOMPOSE_FILE=docker-compose.yml:examples/substrate-external.compose.yml\nSUBSTRATE_CONFIG_DIR=%s\n' "$dir" >> "$env_file"
}
if [[ $action == connect ]]; then
  connection_credentials "$4"
  prepare_connection "$2" "$3" "${5:-}"
fi

compose() { docker compose --project-name dev-agent --env-file "$env_file" "$@"; }

resolve_settings() {
  if grep -q '^SUBSTRATE_CONFIG_DIR=' "$env_file"; then unset SUBSTRATE_CONFIG_DIR; fi
  # Compose can quote a malformed secret line in a parse error.
  if [[ $action == guide || $action == upgrade || $receiver == true ]]; then
    compose config --format json 2>/dev/null || fail "Deployment operator: check deploy/.env syntax, required settings and Compose mounts."
  else
    compose config --format json
  fi | jq -e --slurpfile release "$manifest" '
    $release[0].images as $images |
    if $images and (
      .services.server.image != $images.server or .services["docker-capture"].image != $images.server or
      .services.web.image != $images.web or .services.postgres.image != $images.postgres or
      .services.server.environment.RUNNER_IMAGE != $images.runner)
    then error("Compose images do not match the release manifest. Review custom images using the manual upgrade path.") else . end |
    .services.redis.image as $redis |
    .services.postgres.environment as $pg |
    .services.server.volumes as $mounts |
    .services.server.environment |
    if ( [.GITLAB_FE_PR_TOKEN, .GITLAB_FE_PR_TOKEN_NAME, .GITLAB_WEBHOOK_SECRET] | any(. == null or . == "") )
    then error("Fill in the GitLab bot token, username and webhook secret in deploy/.env.")
    else {RUNNER_IMAGE, SUBSTRATE_ACTOR_CLEANUP_CONFIG_FILE, CODEX_RUNNER_IMAGE, CLAUDE_RUNNER_IMAGE,
          OPENCODE_RUNNER_IMAGE, CODING_AGENT_ADDONS, RUNNER_DOCKER_NETWORK, REDIS_IMAGE: $redis,
          CREDENTIAL_MOUNTS: ([.CREDENTIALS_ROOT, .CODEX_HOME, .CLAUDE_CONFIG_DIR, .OPENCODE_CONFIG_DIR,
            .PROVIDER_AUTH_DIR, .WORKSPACE_ROOT] as $targets |
            [$mounts[]? | .target as $target | select(.type == "bind" and
              (($target | startswith("/run/secrets/")) or ($targets | index($target)))) | {source,target}]),
          LOCAL_POSTGRES: (if .DATABASE_URL == "postgresql://\($pg.POSTGRES_USER):\($pg.POSTGRES_PASSWORD)@postgres:5432/\($pg.POSTGRES_DB)"
            and ([$pg.POSTGRES_USER, $pg.POSTGRES_DB] | all(test("^[a-zA-Z0-9_]+$")))
            then [$pg.POSTGRES_USER, $pg.POSTGRES_DB] else null end)} end' > "$tmp/settings.json"
  settings=$(jq -r '[.RUNNER_IMAGE, .SUBSTRATE_ACTOR_CLEANUP_CONFIG_FILE // ""] | @tsv' "$tmp/settings.json")
  IFS=$'\t' read -r runner substrate <<< "$settings"
}
check_existing_mounts() {
  local server source
  server=$(compose ps --all -q server)
  rm -f "$tmp/compared-mounts.json"
  if [[ -n $server ]]; then
    # Compare metadata only. Keep aggregate counts for the upgrade preview.
    docker inspect --format '{{json .Mounts}}' -- "$server" 2>/dev/null |
      jq -e --slurpfile settings "$tmp/settings.json" '
        . as $old | $settings[0].CREDENTIAL_MOUNTS as $new |
        [$new[] | . as $mount | select(any($old[];
          .Type == "bind" and .Destination == $mount.target and .Source == $mount.source) | not)] as $added |
        if all($added[]; .target == "/run/secrets/substrate" and all($old[]; .Destination != "/run/secrets/substrate")) and
          all($old[] | select(.Destination | startswith("/run/secrets/")); . as $mount |
            any($new[]; .target == $mount.Destination and .source == $mount.Source))
        then {previous: (($new | length) - ($added | length)), current: ($new | length), added: ($added | length)}
        else false end
      ' > "$tmp/compared-mounts.json" || fail "Credential or workspace mounts changed. Keep the old services running and review the mounts manually."
  elif [[ $action == upgrade || $receiver == true || ( $action == guide && ${settings_file:-} != .env ) ||
    ( $action == nightly && -f .nightly/current ) ]]; then
    echo "No Server container to compare. Check original mount locations privately against the proposed directories."
  else
    # A fresh install can legitimately have no host directories or container yet.
    return 0
  fi
  # After compose down there is no Server to inspect. Check the directories
  # before any one-off Compose probe can recreate a missing bind as empty.
  jq -j '.CREDENTIAL_MOUNTS[].source + "\u0000"' "$tmp/settings.json" |
    while IFS= read -r -d '' source; do
      [[ -d $source ]] || fail "Missing credential or workspace directory. Restore the original mount before upgrading."
    done
}
targets() {
  [[ $1 == --targets || $1 == --routes || -n $substrate ]] || fail "Configure external Substrate first."
  compose run --rm --no-deps --pull never -w /app/apps/server server node --import tsx src/runtime/substrate/check-egress.ts "$@"
}
upgrade_inspection() {
  local mounts=/dev/null
  if [[ -f $tmp/compared-mounts.json ]]; then mounts=$tmp/compared-mounts.json; fi
  # Compare the two files in memory. Never print a setting, path, repository or raw diff.
  echo "Upgrade preview: previous settings file -> new checkout deploy/.env and Compose defaults."
  jq -ner --rawfile before "$previous" --rawfile after "$env_file" \
      --slurpfile settings "$tmp/settings.json" --slurpfile mounts "$mounts" '
    def pin($role):
      [split("\n")[] | select(startswith($role + "_IMAGE=")) |
        split("@")[-1] | select(test("^sha256:[0-9a-f]{64}$"))] |
      if length == 1 then .[0] else "unknown" end;
    def other_lines: split("\n") | map(select(test("^(SERVER|WEB|RUNNER|POSTGRES)_IMAGE=") | not));
    "File comparison outside the four pins: " +
      (if ($before | other_lines) == ($after | other_lines) then "unchanged." else "changed. Review edits privately." end),
    "Configured image digests: previous file -> verified release",
    (("SERVER", "WEB", "RUNNER", "POSTGRES") as $role |
      "  \($role) \($before | pin($role)) -> \($after | pin($role))"),
    "Credential and workspace binds: existing Server -> candidate Compose",
    (if $mounts[0] then ($mounts[0] | "  \(.previous) -> \(.current), added=\(.added).")
     else "  unknown -> \($settings[0].CREDENTIAL_MOUNTS | length). Verify prior mounts manually." end)
  ' 2>/dev/null || echo "Comparison unavailable. Check both files and mounts privately before switching."
  echo "Required recovery point before switching: pause new work, drain tasks and sessions, then verify a PostgreSQL backup."
  echo "Record its time and SHA-256. Retain previous images, settings, keys and persistent directories. Backup creation and verification are manual."
  echo "Service rollback: use the previous images, settings and mounts only with a compatible database."
  echo "After migration: preserve a second snapshot. Database rollback requires restoring the pre-upgrade backup in isolation."
  echo "Switching images does not undo migrations. Reconcile later writes and revoked access, then verify health and task receipts before reopening traffic."
}
upgrade_check() {
  local database user db
  database=$(jq -er '.LOCAL_POSTGRES | select(. != null) | @tsv' "$tmp/settings.json") || {
    echo "Cannot verify a custom database. Review active work, sessions and migrations using the manual upgrade path." >&2
    return 1
  }
  IFS=$'\t' read -r user db <<< "$database"
  sh ../scripts/deploy-wait-idle.sh --release-summary "$(jq -er .images.postgres "$manifest")" --user "$user" --db "$db" --env-file "$env_file" "$@"
}
receiver_check() {
  local role expected old id network blocked=false
  receiver_step=version
  # No pull or implicit database initialization on this path, including for Redis.
  bash pull-release.sh "$manifest" "$tmp/settings.json" "$tmp/prewarm.json" --inspect-only ||
    fail "BLOCKED [release operator] Prepare the verified local images and cluster add-on receipts before switching."
  expected=$(jq -er '.REDIS_IMAGE' "$tmp/settings.json")
  if [[ $(docker image inspect --format '{{.Os}}/{{.Architecture}}' -- "$expected" 2>/dev/null) != linux/amd64 ]]; then
    echo "MISSING [release operator] Prepare the configured Redis image for linux/amd64."
    blocked=true
  fi
  for role in redis postgres web docker-capture server; do
    if [[ $role == docker-capture ]]; then expected=$(jq -er '.images.server' "$manifest")
    elif [[ $role != redis ]]; then expected=$(jq -er --arg role "$role" '.images[$role]' "$manifest"); fi
    id=$(compose ps --status running -q "$role" 2>/dev/null) || id=
    if [[ -z $id ]] || ! old=$(docker inspect --format '{{.Config.Image}}' -- "$id" 2>/dev/null); then
      echo "UNTESTED [deployment operator] No running $role reference available for comparison."
      if [[ $role == server || $role == postgres ]]; then
        if [[ $blocked == false ]]; then receiver_step=configuration; fi
        blocked=true
      fi
    elif [[ $expected == "$old" ]]; then
      echo "MATCH [deployment operator] $role image reference."
    else
      echo "CHANGE [deployment operator] Running $role image reference differs from the candidate."
    fi
  done
  network=$(jq -r '.RUNNER_DOCKER_NETWORK // ""' "$tmp/settings.json")
  if [[ -n $network ]] && docker network inspect -- "$network" >/dev/null 2>&1; then
    echo "CHECKED [network operator] Configured Docker runner network exists."
  else
    echo "MISSING [network operator] Check RUNNER_DOCKER_NETWORK on the receiver."
    if [[ $blocked == false ]]; then receiver_step=network; fi
    blocked=true
  fi
  if [[ $blocked == false ]] && jq -e '.LOCAL_POSTGRES != null' "$tmp/settings.json" >/dev/null; then
    compose run --rm --no-deps --pull never -T -w /app/apps/server server node --import tsx \
        src/runtime/substrate/check-receiver.ts 2>/dev/null || {
      case $? in
        21) receiver_step=configuration ;;
        22) receiver_step=authorization ;;
        23) receiver_step=network ;;
        24) receiver_step=control ;;
        *) echo "BLOCKED [deployment operator] Receiver report unavailable for this Server version." ;;
      esac
      blocked=true
    }
  else
    echo "UNTESTED [deployment operator] Resolve receiver prerequisites before Server network and route checks."
    if [[ $blocked == false ]]; then receiver_step=database; fi
    blocked=true
  fi
  upgrade_check --receiver || {
    receiver_step=database
    fail "BLOCKED [database operator] Idle work, migrations or outstanding runs are unconfirmed."
  }
  [[ $blocked == false ]] || fail "Receiver checks failed. No migrations or rollout."
  receiver_step=configuration
}
probe_control() {
  compose run --rm --no-deps -w /app/apps/server -e "SUBSTRATE_ACTOR_CLEANUP_CONFIG_FILE=$mount/${pending##*/}" \
    server node --import tsx src/runtime/substrate/check-control.ts "$@"
}
retry_connection() {
  local answer
  printf 'Type retry to recheck the same inputs, edit to enter new connection details, or press Enter to stop. ' >&2
  IFS= read -r answer <&8 || answer=
  case $answer in
    retry) ;;
    edit) control= credentials= atespace= ;;
    *) fail "Connection not saved. Rerun the guide when ready. Existing settings are unchanged." ;;
  esac
  if [[ -n $pending ]]; then
    rm -- "$pending"
    pending=
    cat "$tmp/original" > "$env_file"
  fi
}
guide_connection() {
  local endpoint control= authority extra credentials= host atespace= discovered answer
  echo "Use a private directory outside the checkout and task workspaces (0700, mounted read-only)."
  echo "Provide token or both client.crt and client.key there. Add ca.crt for a private CA."
  echo "The guide will request a read-only Atespace lookup using this identity."
  while true; do
    if [[ -z $control ]]; then
      ask "Control TLS address (host:port, optionally followed by a space and an approved certificate DNS name)" endpoint
      read -r control authority extra <<< "$endpoint"
      [[ -n $control && -z $extra ]] || fail "Expected host:port and at most one approved certificate DNS name."
      ask "Absolute credential directory path" credentials
      if [[ -z $authority ]]; then
        host=${control%:*}
        if [[ $host == \[* || $host =~ ^[0-9.]+$ ]]; then
          ask "No certificate DNS name follows from an IP. Enter the approved DNS name, or press Enter to verify the IP itself." authority
        else
          # Never trust a name offered by an unverified peer.
          authority=${host,,}
        fi
      fi
    fi
    cmp -s "$env_file" .env || fail "deploy/.env changed. Restart the guide before connecting."
    if ! connection_credentials "$credentials"; then retry_connection; continue; fi
    prepare_connection "$control" "" "$authority"
    resolve_settings
    if ! discovered=$(probe_control --discover-atespace); then
      echo "Control discovery failed. If the TLS name differs, provide the approved certificate DNS name after host:port." >&2
      retry_connection
      continue
    fi
    echo "Verified TLS for ${authority:-${control%:*}}."
    if [[ -n $discovered ]]; then
      atespace=$discovered
      echo "Control returned one Atespace ($atespace)."
    elif [[ -z $atespace ]]; then
      ask "No unique Atespace visible. Enter the authorized Atespace without adding list permissions." atespace
      [[ -n $atespace ]] || fail "An authorized Atespace is required."
    fi
    jq --arg atespace "$atespace" '.atespace = $atespace' "$pending" > "$tmp/config.json"
    cat "$tmp/config.json" > "$pending"
    echo "A read-only GetActor check must pass before saving config.json and enabling the Compose override."
    ask "Type connect to save the connection without enabling any projects." answer
    [[ $answer == connect ]] || exit 0
    if probe_control --guide; then return; fi
    retry_connection
  done
}
pull_images() {
  docker pull -- "$runner"
  compose pull
}
if [[ $action == guide ]]; then guide_layout "$env_file"; fi
resolve_settings
if [[ $action == guide || $action == nightly || $action == upgrade || ( ( $action == check || $action == up ) && -n $tag ) ]]; then
  check_existing_mounts
fi
if [[ $action == targets ]]; then
  if [[ $# == 1 ]]; then targets --targets; else targets "${@:2}"; fi
  exit 0
fi
if [[ $action == guide ]]; then
  if [[ $settings_file != .env ]]; then upgrade_inspection; fi
  upgrade_check
  if [[ $backend == Docker ]]; then
    [[ -z $substrate ]] || fail "Keeping the existing Substrate connection. Choose Substrate to review it. Drain and reconcile Actors before removing it."
    echo "Verify that RUNNER_DOCKER_NETWORK matches the Compose network (default dev-agent_default)."
  else
    echo "Confirm Control compatibility with Substrate v1.1.0. This guide does not install or upgrade the cluster."
    echo "Credential directory SUBSTRATE_CONFIG_DIR -> /run/secrets/substrate (read-only, private host path hidden)."
    if [[ -n $substrate ]]; then
      echo "Keeping the existing connection and routes. Keep Control and Atespace unchanged while run records remain."
    else
      guide_connection
    fi
  fi
fi
pull_policy=()
if [[ $receiver == true ]]; then
  receiver_check
  pull_policy=(--pull never)
elif [[ $prepull == true ]]; then
  bash pull-release.sh "$manifest" "$tmp/settings.json" "$tmp/prewarm.json" || fail "Release pull failed. No rollout or migration."
  if [[ $action != upgrade ]]; then compose pull redis; fi
  pull_policy=(--pull never)
elif [[ $action == up ]]; then
  pull_images
fi
if [[ -n $pending ]]; then
  if [[ $action == connect ]]; then probe_control; fi
  cmp -s "$tmp/original" .env || fail "deploy/.env changed during the Control check. Retry with the current settings."
  ln -T "$pending" "$dir/config.json" 2>/dev/null || fail "Cannot save config.json. Check the private credential directory for an existing connection before retrying."
  if ! mv -T "$env_file" .env; then
    rm -- "$dir/config.json"
    fail "Could not enable Substrate in deploy/.env."
  fi
  echo "Connected external Substrate. No project routes enabled."
  if [[ $action == connect ]]; then exit 0; fi
  cat .env > "$env_file"
elif [[ -n $substrate && $action == guide ]]; then
  while ! compose run --rm --no-deps -w /app/apps/server server node --import tsx src/runtime/substrate/check-control.ts --with-egress --guide; do
    printf 'Type retry to recheck the saved connection after addressing the error, or press Enter to stop. ' >&2
    IFS= read -r answer <&8 && [[ $answer == retry ]] || fail "Saved connection unchanged. Rerun the guide when ready."
    cmp -s "$env_file" .env || fail "deploy/.env changed. Restart the guide before checking."
  done
elif [[ -n "$substrate" && $receiver == false ]]; then
  compose run --rm --no-deps "${pull_policy[@]}" -w /app/apps/server server node --import tsx src/runtime/substrate/check-control.ts --with-egress
fi
if [[ $action == upgrade ]]; then
  upgrade_inspection
  upgrade_check || echo "Staging settings only. Resolve the blockers before running up."
  ln -T "$env_file" .env
  echo "Prepared deploy/.env. Review mounts and drain the running stack before bash deploy/release.sh up $tag."
  exit 0
fi
if [[ $action == check || $action == guide ]]; then
  if [[ $action == check && -n $tag && $receiver == false ]]; then upgrade_check; fi
  echo "Compose preflight passed. No migrations or rollout."
  if [[ $receiver == true ]]; then
    echo "NEXT [project maintainer] For a host move, verify fresh Docker and Substrate reviews using isolated receiver data before moving traffic."
    echo "Historical routes and preflight results do not prove new reviews passed."
  fi
  if [[ $action == check ]]; then exit 0; fi
  if [[ $backend == Substrate ]]; then
    echo "Review project routes, read-only checkout credentials, worker images and SUBSTRATE_ACTOR_JWT_ISSUER separately."
    echo "SERVER_EGRESS_PROXY covers supported model requests only. Verify the source IP at each destination."
    echo "For a fixed source IP use cluster NAT. Preserve /internal/substrate/ and signed headers at Web ingress."
    echo "For browser tasks check the preview and API origins separately, including project-specific rules."
    targets --targets
    echo "After enabling review ingress, bash deploy/release.sh targets --callback checks Server -> Web ingress only (anonymous HTTPS)."
    echo "For configured reviews, --receiver requires this probe to pass even when Server and Actor egress differ."
    echo "Verify Actor -> cluster gateway -> Web ingress separately. Check DNS, TLS and the gateway source IP at ingress."
    echo "Preview a callback change offline with bash deploy/release.sh targets --review-origin HTTPS_ORIGIN."
    echo "Targets and preflight do not verify signed callbacks. Starting Server can reclaim recorded Actors."
  fi
  echo "Release $tag · $backend · images to pull"
  jq -r '.images | del(.["ci-tools"]) | to_entries[] | "  \(.value)"' "$manifest"
  jq -r '"  " + .REDIS_IMAGE' "$tmp/settings.json"
  echo "Startup pulls these images, starts PostgreSQL and Redis, then runs prisma migrate deploy."
  echo "Pending migrations can change the schema and stored data before Server, docker-capture and Web start."
  echo "Success requires HTTP 200 from both Server /healthz and Web /."
  echo "Back up and drain existing services first. Reverting images will not undo migrations."
  ask "Type up to start, or press Enter to keep the configuration and stop." answer
  [[ $answer == up ]] || exit 0
  cmp -s "$env_file" .env || fail "deploy/.env changed. Restart the guide before starting services."
  pull_images
fi
if [[ $action == guide || $action == nightly || ( $action == up && -n $tag ) ]]; then
  if [[ $receiver == false ]]; then upgrade_check; fi
  check_existing_mounts
  if [[ -e $tmp/prewarm.json ]]; then
    cmp -s "$tmp/prewarm.json" .substrate-prewarm.json || fail "Substrate prewarm receipt changed. Recheck all roles before switching."
  fi
fi
if [[ $action == guide || ( $action == up && -n $tag ) ]]; then
  cmp -s "$env_file" .env || fail "deploy/.env changed during preflight."
elif [[ $action == nightly ]]; then
  cmp -s "$tmp/original" .env || fail "deploy/.env changed during preflight."
  [[ $tag == "v0.0.0-nightly.$(TZ=Asia/Shanghai date +%Y%m%d)" ]] || fail "A new nightly day started during preflight."
  printf '%s\n' "$tag" "$commit" "$digest" > .nightly/pending
fi
receiver_step=
compose up -d --wait "${pull_policy[@]}" postgres redis
compose run --rm --no-deps "${pull_policy[@]}" server pnpm --filter @ci-agent/server exec prisma migrate deploy
compose up -d --wait "${pull_policy[@]}"
status=$(compose exec -T server curl -qfsS --noproxy '*' --max-time 10 -o /dev/null -w '%{http_code}' http://127.0.0.1:8787/healthz)
[[ $status == 200 ]] || fail "Server returned HTTP $status."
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
if [[ $action == guide ]]; then
  if [[ $backend == Docker ]]; then echo "Review Server and browser destinations offline with bash deploy/release.sh targets."; fi
  echo "Sign in with GitLab, connect a project, check its agent credential and run /review on a draft MR."
  if [[ $backend == Substrate ]]; then
    echo "Verify the routed commit, signed callback and Actor cleanup. A 401 only rejects anonymous traffic."
    echo "If callbacks are denied, check the gateway source, path, signature and issuer, then retry the same review without reinitializing."
  fi
fi
