#!/usr/bin/env bash
set -euo pipefail
source fixtures/compose-rollback/stack.sh baseline candidate
source "$root/fixtures/compose-rollback/recovery.sh"
review baseline
compose exec -T postgres psql -Xq -v ON_ERROR_STOP=1 -U ci_agent -d ci_agent -v revision="$revision" \
  < "$root/fixtures/compose-rollback/recovery.sql"
original_refs=$(git -C "$fixture/work" show-ref)
records > "$RUNNER_TEMP/baseline.rows"
baseline_state=$(active_stack)
commit=$(git -C "$root/candidate" rev-parse HEAD)
probe=(bash "$root/fixtures/compose-release/candidate-review.sh" "v0.0.0-dev.$commit" "$commit" "")
if "${probe[@]}" "$RUNNER_TEMP/missing.image" "$revision" > "$RUNNER_TEMP/missing.log" 2>&1; then exit 1; fi
grep -Fq 'Missing verified Substrate supervisor.' "$RUNNER_TEMP/missing.log"
check_original
# Deliberately request the wrong synthetic revision. The candidate's handler must reject the first review.
if "${probe[@]}" "$RUNNER_TEMP/candidate.image" "$(printf '%040d' 0)" > "$RUNNER_TEMP/rejected.log" 2>&1; then exit 1; fi
grep -Fq 'Candidate first review failed.' "$RUNNER_TEMP/rejected.log"
test ! -e "$RUNNER_TEMP/candidate-review.json"
check_original
"${probe[@]}" "$RUNNER_TEMP/candidate.image" "$revision"
check_original
echo "Both rejected upgrades preserved the original service, pending approval, binding, runs and Git refs." >> "$GITHUB_STEP_SUMMARY"
compose stop web server docker-capture
original_tasks=$(tasks)
test "$(tasks | wc -l)" = 3
original_migrations=$(migrations)
check_token seed
snapshot baseline
check_token revoke
(source "$root/fixtures/compose-rollback/inspect-history.sh")

cd "$root/candidate"
bash deploy/release.sh upgrade "v0.0.0-dev.$(git rev-parse HEAD)" "$root/baseline/deploy/.env"
up
test "$(migrations)" = "$((original_migrations + 2))"
test "$(tasks)" = "$original_tasks"
review candidate
test "$(tasks | wc -l)" = 5
snapshot candidate
expect_two_reviews "$RUNNER_TEMP/baseline.rows" "$RUNNER_TEMP/candidate.rows"
source_containers=$(compose ps -q | sort)
source_settings=$(sha256sum "$root"/{baseline,candidate}/deploy/.env)

cat >> "$GITHUB_STEP_SUMMARY" <<'EOF'

Each synthetic restore uses a fresh volume. Later tasks were created after the snapshot.
Times are separate stages in milliseconds. Task times cover creation through verified completion.
Live GitLab, model access, native scheduling and actual publication remain untested.
Stop on a record mismatch, a usable revoked grant, a failed migration or a failed probe.
Keep the last verified stack available and reconcile later work without replaying writes.

| Restore | Missing | Extra | Later tasks | Database | Services | Docker first task | Substrate first task | Result |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
EOF
# Leave the upgraded instance running. Only each synthetic dump crosses into its recovery project.
restore_point() (
  point=$1 port=$2 expected_migrations=$3
  phase=isolation missing=untested extra=untested later=untested
  db_ms=untested health_ms=untested docker_ms=untested substrate_ms=untested
  trap 'report_restore "$?"' EXIT
  project=dev-agent-restore-$point
  test -z "$(docker ps -aq --filter label=com.docker.compose.project=$project)"
  test -z "$(docker volume ls -q --filter "name=^${project}_")"
  test -z "$(docker network ls -q --filter "name=^${project}_default$")"
  restore=$RUNNER_TEMP/restore-$point
  data=$restore/data
  mkdir -m 700 "$restore" "$data" "$restore/scripts"
  cd "$restore"
  cp -R "$root/deploy" .
  cp "$root/scripts/github-release-manifest.sh" scripts/
  GIT_DIR="$root/$point/.git" bash deploy/release.sh init "v0.0.0-dev.$(git -C "$root/$point" rev-parse HEAD)"
  sed -i "s|^GITLAB_URL=.*|GITLAB_URL=https://restore.example.invalid|;s/^GITLAB_OAUTH_CLIENT_.*=$/&$point-fixture/;s/^GITLAB_FE_PR_TOKEN.*=$/&$point-fixture/;s/127.0.0.1:8080/127.0.0.1:$port/g;s/dev-agent_default/${project}_default/" deploy/.env
  for key in POSTGRES_PASSWORD GITLAB_WEBHOOK_SECRET GITLAB_USER_TOKEN_ENCRYPTION_KEY GITLAB_OAUTH_CLIENT_SECRET GITLAB_FE_PR_TOKEN; do
    grep -q "^$key=." deploy/.env
    for previous in "$root/candidate/deploy/.env" "$RUNNER_TEMP/restore-baseline/deploy/.env"; do
      if [[ ! deploy/.env -ef $previous ]] && cmp -s <(grep "^$key=" deploy/.env) <(grep "^$key=" "$previous"); then
        echo "Reused $key in recovery" >&2
        exit 1
      fi
    done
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
  compose config --format json | jq -e --arg root "$data/" --arg port "$port" --arg project "$project" '
    .networks.default.internal and
    .services.server.environment.GITLAB_URL == "https://restore.example.invalid" and
    .services.server.environment.PUBLIC_BASE_URL == ("http://127.0.0.1:" + $port) and
    .services.server.environment.RUNNER_DOCKER_NETWORK == ($project + "_default") and
    .services.web.ports[0].host_ip == "127.0.0.1" and
    all(.services[].volumes[]? | select(.type == "bind"); .source == "/var/run/docker.sock" or (.source | startswith($root))) and
    all(.volumes[]; .name | startswith($project + "_"))' >/dev/null
  compose up -d --wait --pull never postgres redis
  test "$(docker network inspect --format '{{.Internal}}' "${project}_default")" = true
  test "$(sql "SELECT to_regclass('\"Task\"') IS NULL")" = t
  test "$(compose exec -T redis redis-cli DBSIZE)" = 0
  phase=database
  start=$(date +%s%3N)
  compose exec -T postgres pg_restore --exit-on-error --single-transaction --no-owner -U ci_agent -d ci_agent < "$RUNNER_TEMP/$point.dump"
  db_ms=$(( $(date +%s%3N) - start ))
  test "$(migrations)" = "$expected_migrations"
  phase=records
  compare_restore
  phase=revocation
  check_token "$point"
  phase=health
  start=$(date +%s%3N)
  compose run --rm --no-deps --pull never server pnpm --filter @ci-agent/server exec prisma migrate deploy
  compose up -d --wait --pull never
  verify_images
  compose exec -T server curl -qfsS --noproxy '*' --max-time 10 -o /dev/null http://127.0.0.1:8787/healthz
  compose exec -T server curl -qfsS --noproxy '*' --max-time 10 -o /dev/null http://web/
  health_ms=$(( $(date +%s%3N) - start ))
  test "$(migrations)" = "$expected_migrations"
  phase=replay
  records | cmp - "$restore/restored.rows"
  test "$(sql 'SELECT count(*) FROM "ProxyTaskToken" WHERE "revokedAt" IS NOT NULL')" = 1
  phase=first-task
  review "$point" | tee "$restore/review.log"
  docker_ms=$(awk '$1=="synthetic-task-ms" && $2=="docker" {print $3}' "$restore/review.log")
  substrate_ms=$(awk '$1=="synthetic-task-ms" && $2=="substrate" {print $3}' "$restore/review.log")
  [[ $docker_ms =~ ^[0-9]+$ && $substrate_ms =~ ^[0-9]+$ ]]
  phase=replay
  records > "$restore/after.rows"
  expect_two_reviews "$restore/restored.rows" "$restore/after.rows"
  test "$(git -C "$fixture/work" show-ref)" = "$original_refs"
  compose stop
)
restore_point baseline 18080 "$original_migrations"
restore_point candidate 18081 "$((original_migrations + 2))"
records | cmp - "$RUNNER_TEMP/candidate.rows"
test "$(migrations)" = "$((original_migrations + 2))"
test "$(compose ps -q | sort)" = "$source_containers"
test "$(sha256sum "$root"/{baseline,candidate}/deploy/.env)" = "$source_settings"
test "$(git -C "$fixture/work" rev-parse HEAD)" = "$revision"
test -z "$(git -C "$fixture/work" status --porcelain)"
echo "Both recovery points retained the snapshot records. The original instance and Git refs stayed unchanged." >> "$GITHUB_STEP_SUMMARY"
