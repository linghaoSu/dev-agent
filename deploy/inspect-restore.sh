#!/usr/bin/env bash
# Inspect an operator-owned custom-format dump without running Compose, PostgreSQL or a worker.
set -euo pipefail
umask 077
fail() { echo "$*" >&2; exit 1; }
[[ $# == 10 && $2 == --expect-manifest && $3 =~ ^sha256:[0-9a-f]{64}$ ]] ||
  fail "Supply the manifest digest from a verified release receipt."
[[ -f $1 && -f $4 && -d ${10} ]] || fail "Expected local manifest, backup and bare repository."
mirror=$(realpath -e -- "${10}")
[[ $mirror != / && $mirror != *','* && $mirror != *'"'* ]] || fail "Invalid mirror directory."
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
cp -- "$1" "$tmp/manifest"
[[ "sha256:$(sha256sum < "$tmp/manifest" | cut -d' ' -f1)" == "$3" ]] || fail "Release manifest digest mismatch."
image() {
  jq -er --arg role "$1" '
    select(.version == 1 and .repository == "linghaoSu/dev-agent") |
    .images[$role] | select(test("^ghcr\\.io/linghaosu/dev-agent-" + $role + "@sha256:[0-9a-f]{64}\\z"))
  ' "$tmp/manifest"
}
postgres=$(image postgres) || fail "Missing pinned PostgreSQL image."
server=$(image server) || fail "Missing pinned Server image."

# Do not load host registry credentials, Docker contexts, proxies or any restored configuration.
unset DOCKER_CONTEXT DOCKER_HOST DOCKER_TLS_VERIFY DOCKER_CERT_PATH DOCKER_AUTH_CONFIG
run=(docker --config "$tmp" --host unix:///var/run/docker.sock run --rm -i --pull never
  --network none --read-only --cap-drop ALL --security-opt no-new-privileges
  --log-driver none --pids-limit 64 --memory 512m)
reader=$(cat "$(dirname "$0")/inspect-restore.mjs")
# Identify the exact offline copy for a separate check against the operator's backup inventory.
# A release manifest digest authenticates the reader images, never the archive.
archive_state() { stat -Lc '%d:%i:%s:%y:%z' -- "$1"; }
before=$(archive_state "$4")
archive_digest="sha256:$(sha256sum < "$4" | cut -d' ' -f1)"
# Never send this stream to psql or write it to disk. Suppress diagnostics containing archive data.
if ! report=$(
  "${run[@]}" --user postgres --entrypoint pg_restore "$postgres" --format=custom --file=- \
    --data-only --schema=public --table=Task --table=MergeRequestPlanArtifact --table=CredentialBinding \
    --no-owner --no-privileges < "$4" 2>/dev/null |
  "${run[@]}" --user "$(id -u):$(id -g)" --workdir /app/apps/server --env TSX_DISABLE_CACHE=1 \
    --tmpfs /tmp:rw,nosuid,nodev,noexec,size=32m \
    --mount "type=bind,source=$mirror,target=/mirror,readonly,bind-recursive=disabled" \
    --entrypoint node "$server" --import tsx --input-type=module -e "$reader" -- "$5" "$6" "$7" "$8" "$9" "$archive_digest" 2>/dev/null
); then
  fail "Inspection incomplete. Check the local release images, backup and bare mirror. Review the MR manually without replaying tasks."
fi
[[ $(archive_state "$4") == "$before" ]] || fail "Backup changed during inspection. Use an immutable offline copy."
printf '%s\n' "$report"
