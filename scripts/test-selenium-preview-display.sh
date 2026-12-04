#!/bin/sh
set -eu

display=scripts/selenium-preview-display.sh
project=$CI_PROJECT_ID
other_project=${project}0
task=preflight-$CI_JOB_ID
receipt_dir=.selenium-preview-display
mkdir -p "$receipt_dir"

container_id() {
  sed -n 's/.*"containerId":"\([0-9a-f]*\)".*/\1/p' "$1"
}

owned_containers() {
  docker ps -aq --no-trunc \
    --filter label=io.dev-agent.preview-display=preflight \
    --filter "label=io.dev-agent.preview-project=$1" \
    --filter "label=io.dev-agent.preview-task=$2"
}

cleanup() {
  cleanup_status=0
  set -- "$task"
  if [ "${cleanup_all:-}" = 1 ]; then
    set -- "$@" "$task-other"
  fi
  for owned_task in "$@"; do
    if containers=$(owned_containers "$project" "$owned_task"); then
      for id in $containers; do
        sh "$display" stop "$project" "$owned_task" "$id" || cleanup_status=1
      done
    else
      cleanup_status=1
    fi
  done
  return "$cleanup_status"
}

case "${1:-}" in
  cleanup) cleanup_all=1; cleanup; exit ;;
  cleanup-current) cleanup; exit ;;
esac

cleanup_all=1
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
sh "$display" start "$project" "$task" >"$receipt_dir/first"
first=$(container_id "$receipt_dir/first")
image=$(docker inspect --format "{{.Image}}" "$first")
grep -Fq '"state":"ready","viewOnly":true' "$receipt_dir/first"
[ "$(docker inspect --format '{{.HostConfig.NetworkMode}}|{{len .HostConfig.PortBindings}}' "$first")" = 'none|0' ]
docker exec -i "$first" python3 - <tests/fixtures/selenium-preview-display/assert-readonly-input.py

if sh "$display" stop "$other_project" "$task" "$first" ||
   sh "$display" stop "$project" "$task-other" "$first"; then
  echo 'An unrelated identity removed the first display' >&2
  exit 1
fi
[ "$(docker inspect --format '{{.State.Running}}' "$first")" = true ]
sh "$display" stop "$project" "$task" "$first" | grep -F '"state":"removed"'

sh "$display" start "$project" "$task" >"$receipt_dir/second"
second=$(container_id "$receipt_dir/second")
grep -Fq '"state":"ready","viewOnly":true' "$receipt_dir/second"
[ "$first" != "$second" ]
[ "$(docker inspect --format '{{.HostConfig.NetworkMode}}|{{len .HostConfig.PortBindings}}' "$second")" = 'none|0' ]
sh "$display" stop "$project" "$task" "$first" | grep -F '"state":"removed"'
[ "$(docker inspect --format '{{.State.Running}}' "$second")" = true ]
sh "$display" stop "$project" "$task" "$second" | grep -F '"state":"removed"'

# A failed output write must clean up a ready display even outside the CI trap.
if sh "$display" start "$project" "$task" >/dev/full 2>"$receipt_dir/write-error"; then
  echo 'Start unexpectedly succeeded without a writable receipt' >&2
  exit 1
fi
grep -Fq 'Cannot write ready display receipt' "$receipt_dir/write-error"
remaining=$(owned_containers "$project" "$task")
[ -z "$remaining" ]

create_unreported() {
  docker create --network none \
    --label io.dev-agent.preview-display=preflight \
    --label "io.dev-agent.preview-project=$project" \
    --label "io.dev-agent.preview-task=$1" "$image"
}

unreported=$(create_unreported "$task")
unrelated=$(create_unreported "$task-other")
# Use the cancellation cleanup for the current job only; the fixture trap also
# owns and removes the unrelated fixture once the scope assertion has run.
sh "$0" cleanup-current
remaining=$(docker ps -aq --no-trunc --filter "id=$unreported")
[ -z "$remaining" ]
[ "$(docker inspect --format "{{.Id}}" "$unrelated")" = "$unrelated" ]
