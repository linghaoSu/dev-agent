#!/usr/bin/env bash
# Shared only by the two hosted rollback restores. Never print the comparison rows.
[[ $GITHUB_ACTIONS == true && $RUNNER_ENVIRONMENT == github-hosted ]]
export LC_ALL=C
umask 077

records() {
  compose exec -T postgres psql -XAt -v ON_ERROR_STOP=1 -U ci_agent -d ci_agent <<'SQL' | sort
SELECT 'task', jsonb_build_array(id, "projectId", "projectPath", "trigger", status, "headSha", "mergeRequestIid",
  "substrateReviewRunId", "payloadJson"->'runnerRoute', "payloadJson"->'fixPreview',
  "payloadJson"->'fixPreviewRetry', "payloadJson"->'substrateApprovedMrPublication') FROM "Task"
UNION ALL SELECT 'approval', jsonb_build_array(id, "taskId", "projectId", "mergeRequestIid", "headSha", generation,
  "planHash", "approvalStatus", "approvalNoteId", "implementationTaskId") FROM "MergeRequestPlanArtifact"
UNION ALL SELECT 'binding', jsonb_build_array(b.id, c.id, c.agent, c.method, c."ownerGitlabUserId", c."disabledReason",
  b."runnerAgent", b."targetKind", b."targetRef", b."boundByUserId", b."projectFallback", b."fallbackIds", b."suspendedFor")
  FROM "CredentialBinding" b JOIN "AgentCredential" c ON c.id = b."credentialId"
UNION ALL SELECT 'run', jsonb_build_array("runId", "taskId", state, revision, atespace, "actorName", "templateName",
  "targetSha", "planHash") FROM "SubstrateActorRun";
SQL
}

check_original() {
  check_baseline
  records | cmp - "$RUNNER_TEMP/baseline.rows"
  test "$(git -C "$fixture/work" show-ref)" = "$original_refs"
  test -z "$(git -C "$fixture/work" status --porcelain)"
}

check_token() {
  compose run --rm --no-deps --pull never -T -w /app/apps/server server node --import tsx --input-type=module - "$1" \
    < "$root/fixtures/compose-rollback/recovery-token.mjs"
}

snapshot() {
  records > "$RUNNER_TEMP/$1.rows"
  compose exec -T postgres pg_dump -Fc -U ci_agent ci_agent > "$RUNNER_TEMP/$1.dump"
  records | cmp - "$RUNNER_TEMP/$1.rows"
}

expect_two_reviews() {
  # Preserve every prior row. The only additions must be the two new tasks.
  test "$(comm -23 "$1" "$2" | wc -l)" = 0
  comm -13 "$1" "$2" | awk -F'|' '$1!="task"{bad=1} END{exit (bad || NR!=2)}'
}

report_restore() {
  local status=$1 verdict=passed
  if [[ $status != 0 ]]; then verdict="STOP at $phase"; fi
  printf '| %s | %s | %s | %s | %s | %s | %s | %s | %s |\n' "$point" "$missing" "$extra" "$later" \
    "$db_ms" "$health_ms" "$docker_ms" "$substrate_ms" "$verdict" >> "$GITHUB_STEP_SUMMARY"
}

compare_restore() {
  local expected=$RUNNER_TEMP/$point.rows actual=$restore/restored.rows
  records > "$actual"
  missing=$(comm -23 "$expected" "$actual" | wc -l)
  extra=$(comm -13 "$expected" "$actual" | wc -l)
  # Count real evidence absent since the backup separately from lost backup rows.
  later=$(comm -13 "$expected" "$RUNNER_TEMP/candidate.rows" | awk -F'|' '$1=="task"{n++} END{print n+0}')
  test "$missing" = 0
  test "$extra" = 0
  if [[ $point == baseline ]]; then test "$later" = 2; else test "$later" = 0; fi
}
