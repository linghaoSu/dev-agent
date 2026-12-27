#!/usr/bin/env bash
# Hosted rehearsal only. The caller has already verified and pulled the signed Codex supervisor.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted && -n ${RUNNER_TEMP:-} ]]
unset DOCKER_CONTEXT
export DOCKER_HOST=unix:///var/run/docker.sock
tag=$1 commit=$2 expected=$3 supervisor=$4 revision=$5
[[ $commit =~ ^[0-9a-f]{40}$ && $revision =~ ^[0-9a-f]{40}$ ]]
[[ $tag == "v0.0.0-dev.$commit" || ( $tag =~ ^v0\.0\.0-nightly\.[0-9]{8}$ && $expected =~ ^sha256:[0-9a-f]{64}$ ) ]]
if [[ ! -s $supervisor ]]; then echo "Missing verified Substrate supervisor." >&2; exit 1; fi
addon=$(cat "$supervisor")
[[ $addon =~ @sha256:[0-9a-f]{64}$ ]]
[[ $(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}} {{index .Config.Labels "io.dev-agent.substrate.component"}}' "$addon") == "$commit codex" ]]
root=$(cd "$(dirname "$0")/../.." && pwd -P)
repo=linghaoSu/dev-agent
work=$(mktemp -d)
cleanup() {
  if [[ -n ${postgres:-} ]]; then docker rm -f "$postgres" >/dev/null || true; fi
  if [[ -n ${network:-} ]]; then docker network rm "$network" >/dev/null || true; fi
  rm -rf "$work"
}
trap cleanup EXIT
manifest=$work/manifest
curl -qfsSL --proto '=https' --max-time 60 "https://github.com/$repo/releases/download/$tag/deployment-manifest.json" -o "$manifest"
digest="sha256:$(sha256sum < "$manifest" | cut -d' ' -f1)"
[[ $digest == "$expected" || $tag == "v0.0.0-dev.$commit" ]]
GITHUB_REPOSITORY=$repo GITHUB_SHA=$commit RELEASE_TAG=$tag bash "$root/scripts/github-release-manifest.sh" "$manifest" --published
echo '{}' > "$work/settings"
bash "$root/deploy/pull-release.sh" "$manifest" "$work/settings"
server=$(jq -er .images.server "$manifest")
runner=$(jq -er .images.runner "$manifest")
network=$(docker network create --internal "candidate-review-${work##*/}")
postgres=$(docker run --pull never -d --rm --network "$network" --network-alias postgres \
  --tmpfs /var/lib/postgresql/data -e POSTGRES_USER=ci_agent -e POSTGRES_PASSWORD=fixture -e POSTGRES_DB=ci_agent \
  "$(jq -er .images.postgres "$manifest")")
for attempt in {1..60}; do
  if docker exec "$postgres" pg_isready -q -h 127.0.0.1 -U ci_agent; then break; fi
  sleep 1
done
docker exec "$postgres" pg_isready -q -h 127.0.0.1 -U ci_agent
run=(docker run --rm --pull never --network "$network" -e DATABASE_URL=postgresql://ci_agent:fixture@postgres:5432/ci_agent)
"${run[@]}" "$server" pnpm --filter @ci-agent/server exec prisma migrate deploy
if ! "${run[@]}" -i -w /app/apps/server -v /var/run/docker.sock:/var/run/docker.sock \
    -e "FIXTURE_ROOT=$RUNNER_TEMP/review-fixture" -e "FIXTURE_REVISION=$revision" \
    -e "FIXTURE_SUBSTRATE_IMAGE=$addon" -e "RUNNER_IMAGE=$runner" \
    "$server" node --import tsx --input-type=module - < "$root/fixtures/compose-rollback/review.mjs"; then
  echo "Candidate first review failed." >&2
  exit 1
fi
results=$(docker exec "$postgres" psql -XAt -v ON_ERROR_STOP=1 -U ci_agent -d ci_agent -c \
  "SELECT jsonb_object_agg(\"payloadJson\"->>'runnerRoute', status) FROM \"Task\" WHERE \"headSha\" = '$revision'")
jq -e --arg digest "$digest" --arg addon "$addon" --arg fixture "$revision" --argjson results "$results" '
  select($results == {docker:"COMPLETED",substrate:"COMPLETED"}) |
  {tag, commit, manifestDigest:$digest, images, substrate:$addon, fixtureCommit:$fixture, status:$results}
' "$manifest" > "$RUNNER_TEMP/candidate-review.json"
