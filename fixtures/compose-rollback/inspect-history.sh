#!/usr/bin/env bash
# Sourced only in the rollback job after the baseline Server stops.
set -euo pipefail
[[ $GITHUB_ACTIONS == true && $RUNNER_ENVIRONMENT == github-hosted ]]
manifest=$RUNNER_TEMP/deployment-manifest.json
jq -e --arg sha "$(git rev-parse HEAD)" --arg pg "$(sed -n 's/^POSTGRES_IMAGE=//p' deploy/.env)" \
  --arg server "$(sed -n 's/^SERVER_IMAGE=//p' deploy/.env)" \
  '.commit == $sha and .images.postgres == $pg and .images.server == $server' "$manifest" >/dev/null
digest=sha256:$(sha256sum < "$manifest" | cut -d' ' -f1)

git clone -q --no-local "$fixture/work" "$fixture/changes"
git -C "$fixture/changes" branch -M main
git -C "$fixture/changes" switch -qc feature/inspect
echo 'export const sum = (a, b) => a + b;' > "$fixture/changes/sum.js"
git -C "$fixture/changes" -c user.name=Fixture -c user.email=fixture@example.test commit -qam fix
mirror=$fixture/snapshot.git
git clone -q --bare --no-local "$fixture/changes" "$mirror"
published=$(git -C "$mirror" rev-parse HEAD)
tree=$(git -C "$mirror" rev-parse 'HEAD^{tree}')
refs=$(git -C "$mirror" show-ref)

compose exec -T postgres createdb -U ci_agent -T ci_agent inspect_history
history() { compose exec -T postgres psql -XAt -v ON_ERROR_STOP=1 -U ci_agent -d inspect_history "$@"; }
history -v base="$revision" -v published="$published" -v tree="$tree" < "$root/fixtures/compose-rollback/inspect-history.sql"
dump=$RUNNER_TEMP/history.dump
compose exec -T postgres pg_dump -Fc -U ci_agent inspect_history > "$dump"
archive_digest="sha256:$(sha256sum < "$dump" | cut -d' ' -f1)"
# Access was removed after the backup. Even a matching receipt cannot bring it back.
history <<'SQL'
DELETE FROM "GitLabUserCredential";
DELETE FROM "CredentialBinding";
DELETE FROM "AgentCredential";
DELETE FROM "ProxyTaskToken";
SQL
check=(bash deploy/release.sh inspect-restore "$manifest" --expect-manifest)
inspect() {
  local report
  report=$("${check[@]}" "$digest" "$dump" 7 "${3:-synthetic/rollback}" "$1" "${2:-feature/inspect}" main "$mirror") || return 1
  [[ $report != *archive-only* ]] || return 1
  jq -e '.replay == false and .restoreExecuted == false and .scope == "approved_mr_implementations" and
    .currentAuthorization == "verify_project_access" and (.results | length == 1)' \
    <<< "$report" >/dev/null || return 1
  printf '%s\n' "$report"
}
for pair in 21:fixPreviewRetry 22:substrateApprovedMrPublication 31:fixPreview; do
  iid=${pair%:*}
  report=$(inspect "$iid")
  case "$iid" in 21) route=unknown ;; 22) route=substrate ;; 31) route=docker ;; esac
  jq -e --arg sha "$published" --arg evidence "${pair#*:}" --arg digest "$archive_digest" --arg route "$route" \
    '.mirrorHead == $sha and .results[0].status == "history_matches" and .results[0].evidence == $evidence and
     .archiveDigest == $digest and .results[0].recordedRoute == $route and (.results[0].createdAt | endswith("Z")) and
     ([.bindingCandidates[].scope] | sort) == ["group","project","system"] and
     all(.bindingCandidates[]; .runner == "codex" and .count == 1)' \
    <<< "$report" >/dev/null
  test "$(inspect "$iid")" = "$report"
done
for pair in 23:approval_unverified 24:task_missing 25:receipt_missing 26:scope_mismatch 27:tree_mismatch \
            28:approval_unverified 29:approval_unverified 30:receipt_missing 32:head_mismatch; do
  inspect "${pair%:*}" | jq -e --arg reason "${pair#*:}" \
    '.results[0].status == "manual_review" and .results[0].reason == $reason' >/dev/null
done
inspect 21 missing | jq -e '.mirrorHead == null and .results[0].reason == "snapshot_incomplete"' >/dev/null
inspect 24 | jq -e '.results[0].approvalNoteId == "24"' >/dev/null
inspect 24 feature/inspect other/project | jq -e '.results == [{"status":"manual_review","reason":"task_missing"}] and .bindingCandidates == null' >/dev/null
"${check[@]}" "$digest" "$dump" 7 synthetic/rollback 33 feature/inspect main "$mirror" |
  jq -e '(.results | length) == 2 and .results[0].createdAt > .results[1].createdAt and
    all(.results[]; .status == "manual_review" and .recordedRoute == "unknown")' >/dev/null
# A later recovery point has no bindings. Do not carry the old counts or authorization forward.
dump=$RUNNER_TEMP/history-after-revocation.dump
compose exec -T postgres pg_dump -Fc -U ci_agent inspect_history > "$dump"
inspect 21 | jq -e --arg before "$archive_digest" '.archiveDigest != $before and .bindingCandidates == []' >/dev/null
if "${check[@]}" "sha256:$(printf '%064d' 0)" "$dump" 7 synthetic/rollback 21 feature/inspect main "$mirror" 2>/dev/null; then exit 1; fi
test "$(git -C "$mirror" show-ref)" = "$refs"
test "$(history -c 'SELECT (SELECT count(*) FROM "CredentialBinding") + (SELECT count(*) FROM "AgentCredential") +
  (SELECT count(*) FROM "GitLabUserCredential") + (SELECT count(*) FROM "ProxyTaskToken")')" = 0
test "$(history -c 'SELECT status FROM "WebhookInbox" WHERE "mergeRequestIid" = 21')" = PENDING
compose exec -T postgres dropdb -U ci_agent inspect_history
echo "Inspected synthetic Docker and Substrate MR receipts without replaying tasks or restoring access."
