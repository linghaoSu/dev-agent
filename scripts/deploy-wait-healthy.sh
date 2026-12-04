#!/usr/bin/env sh
# Wait until the compose `server` service reports healthy. Run on the deploy
# host from the compose project directory; uploaded there by deploy-vm.sh.
#
#   sh deploy-wait-healthy.sh [timeout_seconds]
#
# Exit 0 once Docker's healthcheck says healthy. Exit 1 when the container is
# gone, has crash-looped (RestartCount grew by 2+), or the deadline passes —
# in each case the last 100 server log lines go to stderr. `unhealthy` on its
# own is NOT terminal: startup reconciliation on a loaded host can legitimately
# outlast the healthcheck's start_period and recover; that is exactly the
# situation the deadline exists for.
set -u

timeout_seconds="${1:-300}"
case "$timeout_seconds" in
  ''|*[!0-9]*) echo "deploy-wait-healthy: timeout must be an integer, got '$timeout_seconds'" >&2; exit 2 ;;
esac

inspect_field() {
  cid=$(docker compose ps -aq server 2>/dev/null | head -n 1) || cid=""
  [ -n "$cid" ] || { echo missing; return; }
  docker inspect --format "$1" "$cid" 2>/dev/null || echo missing
}

restart_count() {
  value=$(inspect_field '{{.RestartCount}}')
  case "$value" in
    ''|*[!0-9]*) echo 0 ;;
    *) echo "$value" ;;
  esac
}

fail() {
  echo "deploy-wait-healthy: $1" >&2
  echo "--- docker compose ps -a server ---" >&2
  docker compose ps -a server >&2 || true
  echo "--- last 100 server log lines ---" >&2
  docker compose logs --tail 100 server >&2 || true
  exit 1
}

deadline=$(( $(date +%s) + timeout_seconds ))
restarts_baseline=$(restart_count)

while :; do
  state=$(inspect_field '{{.State.Status}}')
  health=$(inspect_field '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}')
  restarts=$(restart_count)

  if [ "$health" = "healthy" ]; then
    echo "server is healthy"
    exit 0
  fi
  case "$state" in
    missing|exited|dead)
      fail "server container is $state" ;;
  esac
  if [ $(( restarts - restarts_baseline )) -ge 2 ]; then
    fail "server is crash-looping (restarts: $restarts_baseline -> $restarts, state: $state, health: $health)"
  fi
  if [ "$(date +%s)" -ge "$deadline" ]; then
    fail "server did not become healthy within ${timeout_seconds}s (state: $state, health: $health, restarts: $restarts_baseline -> $restarts); container left running"
  fi
  sleep 5
done
