#!/bin/sh
# Disposable, network-isolated Selenium display for preflight on a Docker runner.
set -eu

fail() { printf '%s\n' "$*" >&2; exit 1; }
valid_project() { case "$1" in ''|*[!0-9]*) return 1;; esac; }
valid_task() { case "$1" in ''|*[!A-Za-z0-9_-]*) return 1;; esac; [ "${#1}" -le 128 ]; }
valid_container() { case "$1" in ''|*[!0-9a-f]*) return 1;; esac; [ "${#1}" -eq 64 ]; }

[ "$#" -ge 3 ] || fail 'Usage: selenium-preview-display.sh start PROJECT TASK | stop PROJECT TASK CONTAINER'
action=$1
project=$2
task=$3
valid_project "$project" && valid_task "$task" || fail 'Invalid project or task identity'

display_exists() {
  matches=$(docker ps --all --quiet --no-trunc --filter "id=$container") || fail 'Cannot confirm display inventory'
  if [ -z "$matches" ]; then return 1; fi
  [ "$matches" = "$container" ] || fail 'Unexpected display identity'
}

case "$action" in
  start)
    [ "$#" -eq 3 ] || fail 'Start accepts only PROJECT and TASK'
    image=docker.io/selenium/standalone-chrome:4.27.0
    fixture_image=${PREVIEW_DISPLAY_FIXTURE_IMAGE:-}
    if [ -n "$fixture_image" ]; then
      case "$fixture_image" in
        sha256:*) valid_container "${fixture_image#sha256:}" || fail 'Invalid fixture image digest' ;;
        *) fail 'Fixture must be a local image digest' ;;
      esac
      image=$fixture_image
    fi
    container=$(docker create --network none --shm-size 1g \
      --label io.dev-agent.preview-display=preflight \
      --label "io.dev-agent.preview-project=$project" \
      --label "io.dev-agent.preview-task=$task" \
      -e SE_VNC_VIEW_ONLY=true -e SE_VNC_NO_PASSWORD=1 -e SE_NODE_MAX_SESSIONS=1 \
      "$image")
    valid_container "$container" || fail 'Docker did not return a full display identity'
    trap 'docker rm -f "$container" >/dev/null || printf "%s\n" "Display cleanup failed: $container" >&2' EXIT
    trap 'exit 1' HUP INT TERM PIPE
    docker start "$container" >/dev/null
    attempt=0
    until { [ -n "$fixture_image" ] ||
            docker exec "$container" curl -fsS http://127.0.0.1:4444/status 2>/dev/null |
              grep -Eq '"ready"[[:space:]]*:[[:space:]]*true'; } &&
          docker exec "$container" curl -fsS -o /dev/null http://127.0.0.1:7900/vnc.html 2>/dev/null &&
          docker exec "$container" curl -sN --max-time 2 telnet://127.0.0.1:5900 2>/dev/null |
            grep -Eq '^RFB [0-9]{3}\.[0-9]{3}$' &&
          docker exec "$container" sh -c 'ps -eo comm,args | awk '\''$1=="x11vnc" && $0 ~ /(^|[[:space:]])-viewonly([[:space:]]|$)/ {found=1} END {exit !found}'\'''; do
      attempt=$((attempt + 1))
      [ "$attempt" -lt 60 ] || fail 'Read-only Selenium display did not become ready'
      sleep 1
    done
    printf '{"projectId":"%s","taskId":"%s","containerId":"%s","state":"ready","viewOnly":true}\n' "$project" "$task" "$container" ||
      fail 'Cannot write ready display receipt'
    trap - EXIT HUP INT TERM PIPE
    ;;
  stop)
    [ "$#" -eq 4 ] || fail 'Stop requires PROJECT, TASK and its full CONTAINER ID'
    container=$4
    valid_container "$container" || fail 'Invalid display identity'
    if display_exists; then
      binding=$(docker inspect --format '{{index .Config.Labels "io.dev-agent.preview-display"}}|{{index .Config.Labels "io.dev-agent.preview-project"}}|{{index .Config.Labels "io.dev-agent.preview-task"}}' "$container")
      [ "$binding" = "preflight|$project|$task" ] || fail 'Display does not belong to this project and task'
      docker rm -f "$container" >/dev/null
      if display_exists; then fail 'Display was not removed'; fi
    fi
    printf '{"projectId":"%s","taskId":"%s","containerId":"%s","state":"removed"}\n' "$project" "$task" "$container"
    ;;
  *) fail 'Expected start or stop' ;;
esac
