#!/usr/bin/env sh
# Wait until the production stack is idle before deploy-vm.sh restarts it. Run
# on the deploy host from the compose project directory (uploaded there by
# deploy-vm.sh), so `docker compose exec postgres` reaches THIS stack's
# database only; the e2e stack (another project and directory) is never read.
#
#   sh deploy-wait-idle.sh --user U --db D [--poll S] [--timeout S] [--force 0|1]
#                          [--env-file .env]
# release.sh uses --release-summary VERIFIED_POSTGRES_IMAGE for a counts-only check of
# the bundled database with the verified Compose project and environment.
#
# The database is the one the server actually uses: DATABASE_URL from the
# deploy .env. When it points at the bundled `postgres` service, psql runs in
# that container as --user on --db (no password needed). Any other URL (an
# external Postgres) is queried with psql from a one-off container of the
# postgres service image (`docker compose run --no-deps`), the URL passed via
# the environment, never on a command line.
#
# Busy means: a Task with status PENDING or RUNNING, or a review-view hover
# backfill row still 'pending' (review-view-design §18.8.5; skipped when the
# table or column does not exist yet). Restarting the server interrupts both.
#
# Exit 0 when idle (or with --force 1, without querying anything). While busy,
# print a summary and recheck every --poll seconds; exit 1 once --timeout
# seconds have passed, listing what is still busy. Exit 1 too when a query
# fails: an unreadable database is not proof of idleness. A postgres service
# that is not running counts as idle: no server can be working without it.
#
# Every query runs in a read-only transaction (default_transaction_read_only).
# DEPLOY_IDLE_DOCKER overrides the docker binary (tests).
set -u

docker_bin="${DEPLOY_IDLE_DOCKER:-docker}"
pg_user=""
pg_db=""
poll_seconds=180
timeout_seconds=3600
force=0
env_file=.env
release_summary=0
receiver=0

die_usage() { echo "deploy-wait-idle: $1" >&2; exit 2; }

while [ $# -gt 0 ]; do
  case "$1" in
    --user) pg_user="${2:-}"; shift 2 ;;
    --db) pg_db="${2:-}"; shift 2 ;;
    --poll) poll_seconds="${2:-}"; shift 2 ;;
    --timeout) timeout_seconds="${2:-}"; shift 2 ;;
    --force) force="${2:-}"; shift 2 ;;
    --release-summary) release_summary=1; postgres_image=${2:?Expected the verified PostgreSQL image}; shift 2 ;;
    --env-file) env_file="${2:-}"; shift 2 ;;
    --receiver) receiver=1; shift ;;
    *) die_usage "unknown argument '$1'" ;;
  esac
done

[ -n "$pg_user" ] || die_usage "--user is required"
[ -n "$pg_db" ] || die_usage "--db is required"
for pair in "poll:$poll_seconds" "timeout:$timeout_seconds"; do
  case "${pair#*:}" in
    ''|*[!0-9]*) die_usage "--${pair%%:*} must be a non-negative integer, got '${pair#*:}'" ;;
  esac
done
[ "$poll_seconds" -gt 0 ] || die_usage "--poll must be greater than 0"

if [ "$force" = "1" ]; then
  echo "deploy-wait-idle: DEPLOY_FORCE=1, skipping the idle gate; running tasks will be interrupted"
  exit 0
fi

# DATABASE_URL as deploy-vm.sh writes it (NAME='value', ' escaped as \'); a
# plain NAME=value line is accepted too.
database_url=""
if [ "$release_summary" = 0 ] && [ -f "$env_file" ]; then
  database_url=$(sed -n "s/^DATABASE_URL=//p" "$env_file" | tail -n 1 | tr -d '\r')
  case "$database_url" in
    \'*\') database_url=$(printf '%s' "$database_url" | sed "s/^'//; s/'\$//; s/\\\\'/'/g") ;;
  esac
fi
# Prisma-only query parameters are not libpq's and would make psql refuse the
# URL: drop them, and look the tables up in Prisma's ?schema= (default public).
# Everything else (sslmode, connect_timeout, ...) is kept, so the gate connects
# the way the deployment requires.
pg_schema=public
case "$database_url" in
  *\?*)
    query="${database_url#*\?}"
    database_url="${database_url%%\?*}"
    schema_param=$(printf '%s' "$query" | tr '&' '\n' | sed -n 's/^schema=//p' | tail -n 1)
    [ -n "$schema_param" ] && pg_schema="$schema_param"
    libpq_query=$(printf '%s' "$query" | tr '&' '\n' \
      | grep -Ev '^(schema|connection_limit|pool_timeout|pgbouncer|statement_cache_size|socket_timeout|sslidentity|sslpassword|sslaccept)(=|$)' \
      | grep . | paste -s -d '&' -)
    [ -n "$libpq_query" ] && database_url="$database_url?$libpq_query"
    ;;
esac
case "$pg_schema" in
  *[!A-Za-z0-9_]*) echo "deploy-wait-idle: unsupported schema name '$pg_schema' in DATABASE_URL" >&2; exit 2 ;;
esac
# The bundled service: postgres[:5432] as the host part of the URL.
case "$database_url" in
  ''|*@postgres/*|*@postgres:5432/*|*@postgres) external_db=0 ;;
  *) external_db=1 ;;
esac

compose() {
  if [ "$release_summary" = 1 ]; then
    set -- --project-name dev-agent --env-file "$env_file" "$@"
  fi
  "$docker_bin" compose "$@"
}

psql_ro() {
  set -- -X -q -A -t -F '|' -v ON_ERROR_STOP=1 \
    -c "SET default_transaction_read_only = on" -c "SET search_path TO \"$pg_schema\"" -c "$1"
  if [ "$external_db" = "1" ]; then
    DEPLOY_IDLE_DATABASE_URL="$database_url" "$docker_bin" compose run --rm --no-deps -T \
      -e DEPLOY_IDLE_DATABASE_URL postgres sh -c 'exec psql "$DEPLOY_IDLE_DATABASE_URL" "$@"' psql "$@"
  else
    compose exec -T postgres psql -U "$pg_user" -d "$pg_db" "$@"
  fi
}

postgres_running() {
  [ "$external_db" = "1" ] && return 0
  [ -n "$("$docker_bin" compose ps --status running -q postgres 2>/dev/null)" ]
}

schema_sql="SELECT (to_regclass('\"Task\"') IS NOT NULL)::int || '|' || EXISTS (
  SELECT 1 FROM information_schema.columns
  WHERE table_schema = current_schema() AND table_name = 'ReviewViewHoverIndex' AND column_name = 'status'
)::int"

active_task="status IN ('PENDING', 'RUNNING')"
task_sql="SELECT 'task' AS kind, t.id, t.status::text, t.\"trigger\"::text, t.\"projectId\"::text,
  COALESCE(t.\"mergeRequestIid\"::text, '-'), t.\"createdAt\"
FROM \"Task\" t WHERE t.$active_task"

hover_sql="SELECT 'hover' AS kind, h.\"viewId\", h.status, 'REVIEW_VIEW_HOVER', COALESCE(v.\"projectId\"::text, '-'),
  COALESCE(v.\"mergeRequestIid\"::text, '-'), h.\"createdAt\"
FROM \"ReviewViewHoverIndex\" h LEFT JOIN \"ReviewView\" v ON v.id = h.\"viewId\" WHERE h.status = 'pending'"

# Keep identifiers, queries and database diagnostics out of the release output.
# The release caller verifies the bundled target before selecting this mode.
release_counts() {
  running=$(compose ps --status running -q postgres) || return 2
  if [ -z "$running" ]; then
    if [ "$receiver" = 1 ]; then
      echo "UNTESTED [database operator] Receiver PostgreSQL must be running to verify migration and execution records."
      return 1
    fi
    volume=$("$docker_bin" volume ls -q --filter 'name=^dev-agent_postgres-data$') || return 2
    if [ -n "$volume" ]; then
      # Compose run --no-deps can allocate the volume before the first PostgreSQL container.
      previous=$(compose ps --all -q postgres) || return 2
      if [ -z "$previous" ] && [ "$volume" = dev-agent_postgres-data ] &&
        "$docker_bin" run --rm --network none --read-only --pull missing --entrypoint sh \
          --mount type=volume,source=dev-agent_postgres-data,target=/var/lib/postgresql/data,readonly,volume-nocopy \
          "$postgres_image" -ec 'entries=$(ls -A /var/lib/postgresql/data); test -z "$entries"'; then
        echo "Empty Compose database volume. Startup will initialize the database."
        return 0
      fi
      echo "Upgrade blocked. Start the existing PostgreSQL service and recheck its data before switching."
      return 1
    fi
    echo "No existing Compose database volume. Startup will initialize the database."
    return 0
  fi
  schema=$(psql_ro "$schema_sql, (to_regclass('\"AgentSession\"') IS NOT NULL)::int,
    (to_regclass('_prisma_migrations') IS NOT NULL)::int, (to_regclass('\"SubstrateActorRun\"') IS NOT NULL)::int") || return 2
  case "$schema" in
    '0|0|0|0|0') echo "Fresh database. Startup will apply the initial migrations."; return 0 ;;
    [01]'|'[01]'|'[01]'|1|'[01]) ;;
    *) return 2 ;;
  esac
  IFS='|' read -r has_task has_hover has_session _ has_actors <<EOF
$schema
EOF
  tasks=0 sessions=0 hover=0 actors=0
  if [ "$has_task" = 1 ]; then tasks="(SELECT count(*) FROM \"Task\" WHERE $active_task)"; fi
  if [ "$has_hover" = 1 ]; then hover="(SELECT count(*) FROM \"ReviewViewHoverIndex\" WHERE status = 'pending')"; fi
  if [ "$has_session" = 1 ]; then sessions="(SELECT count(*) FROM \"AgentSession\" WHERE status = 'OPEN')"; fi
  if [ "$has_actors" = 1 ]; then actors="(SELECT count(*) FROM \"SubstrateActorRun\" WHERE state <> 'released')"; fi
  counts=$(psql_ro "SET statement_timeout = '5s'; SELECT $tasks, $sessions, $hover,
    (SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NULL AND rolled_back_at IS NULL), $actors") || return 2
  IFS='|' read -r tasks sessions hover migrations actors <<EOF
$counts
EOF
  for count in "$tasks" "$sessions" "$hover" "$migrations" "$actors"; do
    case "$count" in ''|*[!0-9]*) return 2 ;; esac
  done
  echo "Upgrade check: $tasks pending/running tasks, $sessions open sessions, $hover pending hover backfills, $migrations unfinished migrations."
  if [ "$actors" != 0 ]; then
    echo "$actors unreleased Substrate runs. Keep the original Control address and Atespace until all runs are reconciled."
    if [ "$receiver" = 1 ]; then
      echo "BLOCKED [cluster operator] Reconcile the original runs before moving this receiver."
      return 1
    fi
  fi
  if [ "$tasks$sessions$hover" != 000 ]; then
    echo "Pause new work, wait for tasks and backfills to finish and close open sessions before switching."
  fi
  if [ "$migrations" != 0 ]; then
    echo "Wait for migrations to finish or reconcile failed migrations before switching."
  fi
  [ "$tasks$sessions$hover$migrations" = 0000 ]
}

if [ "$release_summary" = 1 ]; then
  release_counts 2>/dev/null
  status=$?
  if [ "$status" = 2 ]; then
    echo "Cannot verify the Compose database and migration state. Inspect the running database before switching." >&2
  fi
  exit "$status"
fi

# Sets busy_rows (kind|id|status|trigger|project|mr, oldest first). Returns 1 on
# a query failure.
collect_busy() {
  busy_rows=""
  if ! postgres_running; then
    echo "deploy-wait-idle: the bundled postgres is not running in this compose project; nothing to interrupt"
    return 0
  fi
  schema=$(psql_ro "$schema_sql") || return 1
  schema=$(printf '%s' "$schema" | tr -d '\r' | head -n 1)
  has_task="${schema%%|*}"
  has_hover="${schema#*|}"
  parts=""
  if [ "$has_task" = "1" ]; then
    parts="$task_sql"
  else
    echo "deploy-wait-idle: no Task table yet (fresh database); treating tasks as idle"
  fi
  if [ "$has_hover" = "1" ]; then
    parts="${parts:+$parts UNION ALL }$hover_sql"
  fi
  [ -n "$parts" ] || return 0
  busy_rows=$(psql_ro "SELECT kind, id, status, \"trigger\", project, mr FROM ($parts) AS busy(kind, id, status, \"trigger\", project, mr, created) ORDER BY created") || return 1
  busy_rows=$(printf '%s' "$busy_rows" | tr -d '\r' | sed '/^$/d')
  return 0
}

print_busy() {
  total=$(printf '%s\n' "$busy_rows" | grep -c .)
  tasks=$(printf '%s\n' "$busy_rows" | grep -c '^task|')
  hovers=$(printf '%s\n' "$busy_rows" | grep -c '^hover|')
  echo "deploy-wait-idle: $1: $total busy ($tasks task(s) PENDING/RUNNING, $hovers hover backfill(s) pending)"
  printf '%s\n' "$busy_rows" | head -n 10 | while IFS='|' read -r kind id status trigger project mr; do
    echo "  $kind id=$id status=$status trigger=$trigger project=$project mr=$mr"
  done
  if [ "$total" -gt 10 ]; then
    echo "  ... and $((total - 10)) more"
  fi
}

start=$(date +%s)
deadline=$((start + timeout_seconds))
while :; do
  if ! collect_busy; then
    echo "deploy-wait-idle: could not read the production database; refusing to restart. Set DEPLOY_FORCE=1 to skip the idle gate." >&2
    exit 1
  fi
  if [ -z "$busy_rows" ]; then
    echo "deploy-wait-idle: host is idle after $(( $(date +%s) - start ))s; deploying"
    exit 0
  fi
  now=$(date +%s)
  if [ "$now" -ge "$deadline" ]; then
    print_busy "still busy after ${timeout_seconds}s" >&2
    echo "deploy-wait-idle: timed out waiting for the host to go idle; nothing was restarted. Re-run the job later, or set DEPLOY_FORCE=1 to skip the idle gate (running tasks will be interrupted)." >&2
    exit 1
  fi
  print_busy "waiting (next check in ${poll_seconds}s, $((deadline - now))s left)"
  sleep_for=$poll_seconds
  if [ $((now + sleep_for)) -gt "$deadline" ]; then
    sleep_for=$((deadline - now))
  fi
  sleep "$sleep_for"
done
