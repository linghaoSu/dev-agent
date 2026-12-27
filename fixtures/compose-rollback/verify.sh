#!/usr/bin/env bash
set -euo pipefail
source fixtures/compose-rollback/stack.sh baseline candidate
review baseline
baseline_state=$(active_stack)
commit=$(git -C "$root/candidate" rev-parse HEAD)
probe=(bash "$root/fixtures/compose-release/candidate-review.sh" "v0.0.0-dev.$commit" "$commit" "")
if "${probe[@]}" "$RUNNER_TEMP/missing.image" "$revision" > "$RUNNER_TEMP/missing.log" 2>&1; then exit 1; fi
grep -Fq 'Missing verified Substrate supervisor.' "$RUNNER_TEMP/missing.log"
check_baseline
# Deliberately request the wrong synthetic revision. The candidate's handler must reject the first review.
if "${probe[@]}" "$RUNNER_TEMP/candidate.image" "$(printf '%040d' 0)" > "$RUNNER_TEMP/rejected.log" 2>&1; then exit 1; fi
grep -Fq 'Candidate first review failed.' "$RUNNER_TEMP/rejected.log"
test ! -e "$RUNNER_TEMP/candidate-review.json"
check_baseline
"${probe[@]}" "$RUNNER_TEMP/candidate.image" "$revision"
check_baseline
compose stop web server docker-capture
original_tasks=$(tasks)
test "$(tasks | wc -l)" = 2
original_migrations=$(migrations)
compose exec -T postgres pg_dump -Fc -U ci_agent ci_agent > "$RUNNER_TEMP/baseline.dump"

cd "$root/candidate"
bash deploy/release.sh upgrade "v0.0.0-dev.$(git rev-parse HEAD)" "$root/baseline/deploy/.env"
up
test "$(migrations)" = "$((original_migrations + 2))"
test "$(tasks)" = "$original_tasks"
review candidate
test "$(tasks | wc -l)" = 4
source_tasks=$(tasks)
source_containers=$(compose ps -q | sort)
source_settings=$(sha256sum "$root"/{baseline,candidate}/deploy/.env)

# Leave the upgraded instance running. Only the synthetic dump crosses into the restore project.
(
  project=dev-agent-restore
  test -z "$(docker ps -aq --filter label=com.docker.compose.project=$project)"
  test -z "$(docker volume ls -q --filter label=com.docker.compose.project=$project)"
  restore=$RUNNER_TEMP/restore
  data=$restore/data
  mkdir -m 700 "$restore" "$data" "$restore/scripts"
  cd "$restore"
  cp -R "$root/deploy" .
  cp "$root/scripts/github-release-manifest.sh" scripts/
  GIT_DIR="$root/baseline/.git" bash deploy/release.sh init "v0.0.0-dev.$(git -C "$root/baseline" rev-parse HEAD)"
  sed -i 's|^GITLAB_URL=.*|GITLAB_URL=https://restore.example.invalid|;s/^GITLAB_OAUTH_CLIENT_.*=$/&restore-fixture/;s/^GITLAB_FE_PR_TOKEN.*=$/&restore-fixture/;s/127.0.0.1:8080/127.0.0.1:18080/g;s/dev-agent_default/dev-agent-restore_default/' deploy/.env
  for key in POSTGRES_PASSWORD GITLAB_WEBHOOK_SECRET GITLAB_USER_TOKEN_ENCRYPTION_KEY GITLAB_OAUTH_CLIENT_SECRET GITLAB_FE_PR_TOKEN; do
    grep -q "^$key=." deploy/.env
    if cmp -s <(grep "^$key=" deploy/.env) <(grep "^$key=" "$root/candidate/deploy/.env"); then
      echo "Reused $key in recovery" >&2
      exit 1
    fi
  done
  for key in WORKSPACE_ROOT BROWSER_ARTIFACT_ROOT SKILL_STORE_ROOT PROVIDER_AUTH_DIR PNPM_STORE_HOST \
      CODEX_HOME_HOST CLAUDE_CONFIG_HOST OPENCODE_CONFIG_HOST CREDENTIALS_ROOT_HOST PLANNOTATOR_ARTIFACT_DIR; do
    mkdir -m 700 "$data/$key"
    printf '%s=%s/%s\n' "$key" "$data" "$key" >> deploy/.env
  done
  mkdir -m 700 "$data/ax"
  cat > deploy/restore.yml <<EOF
services:
  server:
    volumes: ["$data/ax:/run/secrets/ax:ro"]
networks:
  default:
    internal: true
EOF
  compose() { (cd deploy && docker compose --project-name "$project" --env-file .env -f docker-compose.yml -f restore.yml "$@"); }
  compose config --format json | jq -e --arg root "$data/" '
    .networks.default.internal and
    .services.server.environment.GITLAB_URL == "https://restore.example.invalid" and
    .services.server.environment.PUBLIC_BASE_URL == "http://127.0.0.1:18080" and
    .services.web.ports[0].host_ip == "127.0.0.1" and
    all(.services[].volumes[]? | select(.type == "bind"); .source == "/var/run/docker.sock" or (.source | startswith($root))) and
    all(.volumes[]; .name | startswith("dev-agent-restore_"))' >/dev/null
  compose up -d --wait --pull never postgres redis
  test "$(sql "SELECT to_regclass('\"Task\"') IS NULL")" = t
  test "$(compose exec -T redis redis-cli DBSIZE)" = 0
  compose exec -T postgres pg_restore --exit-on-error --single-transaction --no-owner -U ci_agent -d ci_agent < "$RUNNER_TEMP/baseline.dump"
  test "$(migrations)" = "$original_migrations"
  test "$(tasks)" = "$original_tasks"
  compose run --rm --no-deps --pull never server pnpm --filter @ci-agent/server exec prisma migrate deploy
  compose up -d --wait --pull never
  verify_images
  compose exec -T server curl -qfsS --noproxy '*' --max-time 10 -o /dev/null http://127.0.0.1:8787/healthz
  compose exec -T server curl -qfsS --noproxy '*' --max-time 10 -o /dev/null http://web/
  review baseline
  test "$(tasks | wc -l)" = 4
)
test "$(tasks)" = "$source_tasks"
test "$(migrations)" = "$((original_migrations + 2))"
test "$(compose ps -q | sort)" = "$source_containers"
test "$(sha256sum "$root"/{baseline,candidate}/deploy/.env)" = "$source_settings"
test "$(git -C "$fixture/work" rev-parse HEAD)" = "$revision"
test -z "$(git -C "$fixture/work" status --porcelain)"
echo "Restored $original_migrations migrations and the original task IDs. Both review runners completed again at $revision."
