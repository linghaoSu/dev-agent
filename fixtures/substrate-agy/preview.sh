#!/usr/bin/env bash
set -euo pipefail
[[ "$GITHUB_ACTIONS" == true && "$AGY_PREVIEW" == true ]]
dir=$(mktemp -d "$RUNNER_TEMP/agy-native.XXXXXXXX")
trap 'rm -rf "$dir"' EXIT
docker_input="$RUNNER_TEMP/agy-preview-docker-input.json"
if [[ "$1" == docker ]]; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=fixture' \
    -addext 'subjectAltName=DNS:generativelanguage.googleapis.com' \
    -keyout "$dir/key.pem" -out "$dir/roots.pem"
  timeout 120s docker run --rm --network none --read-only --tmpfs /tmp:rw,mode=1777 --tmpfs /run \
    --add-host generativelanguage.googleapis.com:127.0.0.1 -e GIT_OPTIONAL_LOCKS=0 \
    -v "$dir:/fixture-tls:ro" -v "$dir/roots.pem:/etc/ssl/certs/ca-certificates.crt:ro" \
    --entrypoint node agy-fixture:docker /fixture/preview.mjs docker |
    jq -e --arg source "$GITHUB_SHA" --arg image "$(docker inspect --format '{{.Id}}' agy-fixture:docker)" \
      '. + {$source, $image}' > "$docker_input"
else
  [[ "$1" == substrate ]]
  source fixtures/substrate-project-tools/cluster.sh
  cp "$docker_input" "$dir/docker.json"
  image=$(publish_fixture_image agy-fixture:substrate agy)
  with_fixture_cluster pnpm exec tsx fixtures/substrate-agy/native.mts \
    "$dir" "$(jq -er .sha "$docker_input")" "$image" preview
fi

# Rebuild the fixture's exact base commit in the disposable webhook repository.
export GIT_AUTHOR_DATE=2026-01-01T00:00:00Z GIT_COMMITTER_DATE=2026-01-01T00:00:00Z
AGY_PREVIEW_DIR="$RUNNER_TEMP" pnpm exec vitest run tests/webhook-async-prepare.test.ts \
  -t "automatic MR repair on $1.*binds the first agy_proposal " --reporter=verbose
test -s "$RUNNER_TEMP/agy-preview-$1.json"
if [[ "$1" == substrate ]]; then
  jq -es 'map({source, base, diff, candidateTree, approver, pushes}) | length == 2 and .[0] == .[1]' \
    "$RUNNER_TEMP/agy-preview-docker.json" "$RUNNER_TEMP/agy-preview-substrate.json"
fi
