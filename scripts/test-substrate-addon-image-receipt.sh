#!/usr/bin/env bash
set -euo pipefail
umask 077

[[ "${GITHUB_ACTIONS:-}" == true ]]
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
export PATH="$work:$PATH"
export MOCK_TRACE="$work/trace"
export MOCK_RECIPE=$(printf 'a%.0s' {1..40})
export MOCK_RELEASE=$(printf 'b%.0s' {1..40})
export MOCK_TAG=v0.0.0-fixture
digest=$(printf 'c%.0s' {1..64})
repo=linghaoSu/dev-agent
cat > "$work/gh" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
expected=(attestation verify "oci://$MOCK_IMAGE" --repo linghaoSu/dev-agent
  --signer-workflow linghaoSu/dev-agent/.github/workflows/substrate-addon-image.yml
  --source-ref refs/heads/main --source-digest "$MOCK_RECIPE" --deny-self-hosted-runners)
[[ "$*" == "${expected[*]}" ]]
printf '%s\n' attestation >> "$MOCK_TRACE"
[[ "${MOCK_REJECT_ATTESTATION:-false}" == false ]]
SH
cat > "$work/docker" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == --config ]]; then
  jq -e '. == {"auths":{"ghcr.io":{}}}' "$2/config.json" >/dev/null
  [[ "$3 $4 $5 $6" == "pull --platform linux/amd64 $MOCK_IMAGE" ]]
  printf '%s\n' pull >> "$MOCK_TRACE"
  exit
fi
[[ "$1 $2 $3 $5" == "image inspect --format $MOCK_IMAGE" ]]
case "$4" in
  '{{.Os}}/{{.Architecture}}') printf '%s\n' linux/amd64 ;;
  *org.opencontainers.image.source*) printf '%s\n' https://github.com/linghaoSu/dev-agent ;;
  *org.opencontainers.image.revision*) printf '%s\n' "$MOCK_RECIPE" ;;
  *org.opencontainers.image.version*|*io.dev-agent.codex-cli.version*) printf '%s\n' "$MOCK_VERSION" ;;
  *io.dev-agent.substrate.component*) printf '%s\n' "${MOCK_BAD_COMPONENT:-$MOCK_COMPONENT}" ;;
  *) exit 2 ;;
esac
SH
chmod 700 "$work/gh" "$work/docker"

for role in codex manager checkout; do
  export MOCK_COMPONENT=$role MOCK_VERSION=$MOCK_TAG
  if [[ "$role" == codex ]]; then MOCK_VERSION=0.174.0; fi
  export MOCK_IMAGE="ghcr.io/linghaosu/dev-agent-substrate-$role@sha256:$digest"
  receipt="$work/$role.json"
  jq -n --arg role "$role" --arg repo "$repo" --arg tag "$MOCK_TAG" --arg release "$MOCK_RELEASE" \
    --arg recipe "$MOCK_RECIPE" --arg ver "$MOCK_VERSION" --arg image "$MOCK_IMAGE" '
    { version: 1, platform: "linux/amd64", component: $role, repository: $repo, releaseTag: $tag,
      releaseCommit: $release, recipeCommit: $recipe, imageVersion: $ver, image: $image }
  ' > "$receipt"
  inputs=("$receipt" "$role" "$MOCK_TAG" "$MOCK_RELEASE" "$MOCK_RECIPE" "$MOCK_VERSION" "$MOCK_IMAGE")
  : > "$MOCK_TRACE"
  [[ "$(bash scripts/verify-substrate-addon-image.sh "${inputs[@]}")" == "$MOCK_IMAGE" ]]
  diff -u <(printf '%s\n' attestation pull) "$MOCK_TRACE"

  : > "$MOCK_TRACE"
  if MOCK_REJECT_ATTESTATION=true bash scripts/verify-substrate-addon-image.sh "${inputs[@]}"; then exit 1; fi
  diff -u <(printf '%s\n' attestation) "$MOCK_TRACE"
  if MOCK_BAD_COMPONENT=incorrect bash scripts/verify-substrate-addon-image.sh "${inputs[@]}"; then exit 1; fi

  : > "$MOCK_TRACE"
  jq '.image += "a"' "$receipt" > "$work/incorrect.json"
  if bash scripts/verify-substrate-addon-image.sh "$work/incorrect.json" "${inputs[@]:1}"; then exit 1; fi
  [[ ! -s "$MOCK_TRACE" ]]
done
printf '%s\n' "Verified three receipt shapes and refused missing provenance, mismatched component labels and digest changes."
