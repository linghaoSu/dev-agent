#!/usr/bin/env bash
set -euo pipefail
source fixtures/compose-rollback/stack.sh baseline candidate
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
