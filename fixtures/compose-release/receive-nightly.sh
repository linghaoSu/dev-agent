#!/usr/bin/env bash
# A fresh, local Compose installation on a hosted runner. No deployment credentials.
set -euo pipefail
read -r commit digest < "$RUNNER_TEMP/selection"
source fixtures/compose-rollback/stack.sh baseline
test -z "$(tasks)"
baseline_state=$(active_stack)
previous=$(sed -nE 's/^(SERVER|WEB|POSTGRES|RUNNER)_IMAGE=(ghcr\.io\/linghaosu\/dev-agent-[a-z]+@sha256:[a-f0-9]{64})$/\1 \2/p' deploy/.env |
  jq -Ren '[inputs | split(" ") | {key:(.[0] | ascii_downcase),value:.[1]}] | select(length == 4) | from_entries')

clock=
if [[ "$GITHUB_EVENT_NAME" == workflow_dispatch ]]; then
  # A labelled rehearsal can replay a published tag outside its release day.
  mkdir "$RUNNER_TEMP/replay"
  cat > "$RUNNER_TEMP/replay/date" <<'EOF'
#!/usr/bin/env bash
if [[ ${TZ:-} == Asia/Shanghai && $1 == +%Y%m%d ]]; then echo "${NIGHTLY_TAG##*.}"
else exec /usr/bin/date "$@"; fi
EOF
  chmod 755 "$RUNNER_TEMP/replay/date"
  clock="$RUNNER_TEMP/replay:"
else
  [[ "$GITHUB_EVENT_NAME" == schedule && "$NIGHTLY_TAG" == "v0.0.0-nightly.$(TZ=Asia/Shanghai date +%Y%m%d)" ]]
fi

if ! bash "$root/fixtures/compose-release/candidate-review.sh" "$NIGHTLY_TAG" "$commit" "$digest" "$RUNNER_TEMP/nightly.image" "$revision"; then
  check_baseline
  exit 1
fi
check_baseline
PATH="$clock$PATH" bash deploy/release.sh nightly --expect-manifest "$digest"
activated=$(date -u +%FT%TZ)
cmp deploy/.nightly/current <(printf '%s\n%s\n%s\n' "$NIGHTLY_TAG" "$commit" "$digest")
verify_images
containers=$(compose ps -q | sort)
before=$(sha256sum deploy/.env deploy/.nightly/current)
# A same-day retry must return before fetching any data or invoking Docker.
mkdir "$RUNNER_TEMP/retry"
ln -s /bin/false "$RUNNER_TEMP/retry/curl"
ln -s /bin/false "$RUNNER_TEMP/retry/docker"
PATH="${clock}$RUNNER_TEMP/retry:$PATH" bash deploy/release.sh nightly --expect-manifest "$digest" | grep -Fx "Already deployed $NIGHTLY_TAG."
test "$containers" = "$(compose ps -q | sort)"
test "$before" = "$(sha256sum deploy/.env deploy/.nightly/current)"
test ! -e deploy/.nightly/pending

review nightly | awk -v timings="$RUNNER_TEMP/nightly-task-ms" \
  '/^synthetic-task-ms (docker|substrate) [0-9]+$/ { print $2, $3 > timings } { print }'
task_ms=$(jq -Ren '[inputs | split(" ") | {key:.[0],value:(.[1] | tonumber)}] |
  select((map(.key) | sort) == ["docker","substrate"]) | from_entries' < "$RUNNER_TEMP/nightly-task-ms")
test "$(tasks | wc -l)" = 2
results=$(sql "SELECT jsonb_object_agg(\"payloadJson\"->>'runnerRoute', status) FROM \"Task\"
  WHERE \"headSha\" = '$revision' AND \"payloadJson\"->>'runnerRoute' IN ('docker', 'substrate')")
# Export only public pins and synthetic results. Never copy the environment, DB or logs.
jq -n --arg event "$GITHUB_EVENT_NAME" --arg run "$GITHUB_RUN_ID" --arg activated "$activated" --argjson results "$results" \
  --argjson previous "$previous" --slurpfile candidate "$RUNNER_TEMP/candidate-review.json" \
  --arg tag "$NIGHTLY_TAG" --arg commit "$commit" --arg manifest "$digest" --arg fixture "$revision" \
  --arg docker "$(sed -n 's/^RUNNER_IMAGE=//p' deploy/.env)" --arg substrate "$(cat "$RUNNER_TEMP/nightly.image")" --argjson ms "$task_ms" \
  '{event:$event, runId:$run, activatedAt:$activated, tag:$tag, commit:$commit, manifestDigest:$manifest,
    previousImages:$previous, candidate:$candidate[0], sameDayRetry:"skipped",
    firstTasks:{fixtureCommit:$fixture, docker:$docker, substrate:$substrate, syntheticDurationMs:$ms,
    status:$results, finding:"sum.js:1 Sum subtracts"}}' > "$RUNNER_TEMP/nightly-receipt.json"
