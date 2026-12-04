#!/bin/sh
set -eu

project=$CI_PROJECT_ID
task=preflight-$CI_JOB_ID
: "${PREVIEW_DISPLAY_FIXTURE_IMAGE:?A local display fixture image is required}"

trap 'sh scripts/test-selenium-preview-display.sh cleanup' EXIT
trap 'exit 1' HUP INT TERM

receipt=$(sh scripts/selenium-preview-display.sh start "$project" "$task")
display=$(printf '%s\n' "$receipt" | sed -n 's/.*"containerId":"\([0-9a-f]*\)".*/\1/p')
docker cp scripts/selenium-preview-relay.mjs "$display:/opt/preview-probe/selenium-preview-relay.mjs"
docker cp tests/fixtures/selenium-preview-display/assert-relay-drain.mjs "$display:/opt/preview-probe/assert-relay-drain.mjs"
docker exec -w /opt/preview-probe "$display" node assert-relay-drain.mjs "$task"
[ "$(docker inspect --format '{{.State.Running}}' "$display")" = true ]
removed=$(sh scripts/selenium-preview-display.sh stop "$project" "$task" "$display")
printf '%s\n' "$removed" | grep -F '"state":"removed"'
