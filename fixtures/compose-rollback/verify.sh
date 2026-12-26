#!/usr/bin/env bash
# Run only on a fresh hosted Actions runner with two verified, public releases.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && -n ${RUNNER_TEMP:-} ]]
test -z "$(docker ps -aq --filter label=com.docker.compose.project=dev-agent)"
test -z "$(docker volume ls -q --filter label=com.docker.compose.project=dev-agent)"
root=$PWD
fixture=$RUNNER_TEMP/review-fixture
mkdir "$fixture"
git init -q "$fixture/work"
echo 'export const sum = (a, b) => a - b;' > "$fixture/work/sum.js"
git -C "$fixture/work" add sum.js
git -C "$fixture/work" -c user.name=Fixture -c user.email=fixture@example.test commit -qm fixture
revision=$(git -C "$fixture/work" rev-parse HEAD)
cp fixtures/docker-coding-agent-addon/verify-substrate.mjs docker/substrate-claude-review.mjs "$fixture/"
install -m 755 fixtures/docker-coding-agent-addon/dev-agent-addon "$fixture/dev-agent-addon"
printf '%s\n' '#!/bin/sh' 'exec node /fixture/substrate-claude-review.mjs "$@" --addon' > "$fixture/ci-agent-claude-review"
chmod 755 "$fixture/ci-agent-claude-review"
for dir in baseline candidate; do
  cp -R deploy/. "$dir/deploy/"
  cp scripts/github-release-manifest.sh "$dir/scripts/"
done

compose() { (cd deploy && docker compose --project-name dev-agent --env-file .env "$@"); }
sql() { compose exec -T postgres psql -XAt -v ON_ERROR_STOP=1 -U ci_agent -d ci_agent -c "$1"; }
migrations() { sql 'SELECT count(*) FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL'; }
tasks() { sql "SELECT id FROM \"Task\" WHERE status = 'COMPLETED' ORDER BY id"; }
up() {
  local service key image
  bash deploy/release.sh up "v0.0.0-dev.$(git rev-parse HEAD)"
  for service in postgres web server docker-capture; do
    key=${service^^}
    if [[ $service == docker-capture ]]; then key=SERVER; fi
    image=$(sed -n "s/^${key}_IMAGE=//p" deploy/.env)
    test "$(docker inspect --format '{{.Image}}' "$(compose ps -q "$service")")" = "$(docker image inspect --format '{{.Id}}' "$image")"
  done
}
review() {
  compose exec -T -w /app/apps/server -e "FIXTURE_ROOT=$fixture" -e "FIXTURE_REVISION=$revision" \
    -e "FIXTURE_SUBSTRATE_IMAGE=$(cat "$RUNNER_TEMP/$1.image")" server \
    node --import tsx --input-type=module - < "$root/fixtures/compose-rollback/review.mjs"
}

cd "$root/baseline"
bash deploy/release.sh init "v0.0.0-dev.$(git rev-parse HEAD)"
sed -i 's|^GITLAB_URL=.*|GITLAB_URL=https://gitlab.example.invalid|;s/^GITLAB_OAUTH_CLIENT_.*=$/&fixture/;s/^GITLAB_FE_PR_TOKEN.*=$/&fixture/' deploy/.env
up
review baseline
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
compose down

cd "$root/baseline"
# Keep the upgraded volumes intact. Never replay a stale Redis queue into the restored database.
printf '\nCOMPOSE_FILE=docker-compose.yml:restore.yml\n' >> deploy/.env
cat > deploy/restore.yml <<'EOF'
services:
  postgres:
    volumes: ["restored-postgres:/var/lib/postgresql/data"]
  redis:
    volumes: ["restored-redis:/data"]
volumes:
  restored-postgres:
  restored-redis:
EOF
compose up -d --wait postgres redis
test "$(sql "SELECT to_regclass('\"Task\"') IS NULL")" = t
compose exec -T postgres pg_restore --exit-on-error --single-transaction --no-owner -U ci_agent -d ci_agent < "$RUNNER_TEMP/baseline.dump"
test "$(migrations)" = "$original_migrations"
test "$(tasks)" = "$original_tasks"
up
review baseline
test "$(tasks | wc -l)" = 4
echo "Restored $original_migrations migrations and the original task IDs. Both review runners completed again at $revision."
