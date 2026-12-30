#!/usr/bin/env bash
set -euo pipefail
[[ "$RUNNER_ENVIRONMENT" == github-hosted && "$GITHUB_ACTIONS" == true ]]
[[ "$DATABASE_URL" =~ ^postgresql://postgres:fixture@127\.0\.0\.1:[0-9]+/capacity_fixture$ ]]
[[ "$REDIS_URL" =~ ^redis://127\.0\.0\.1:[0-9]+$ ]]
export TEST_DATABASE_URL="${DATABASE_URL%/*}/ci_agent_test_questions_$1" ALLOW_TEST_DATABASE_RESET=1
export WEBTTY_TEST_CHROMIUM="$(command -v google-chrome || command -v chromium)"
if [[ "$1" == docker ]]; then
  npm ci --prefix docker/playwright-runtime --ignore-scripts --no-audit --no-fund
  version=$(bash scripts/resolve-latest-npm-version.sh @openai/codex)
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
  docker build --platform linux/amd64 --provenance=false -t private-recovery:check --build-arg "CODEX_VERSION=$version" -f - . <<'IMAGE'
FROM node:26-bookworm-slim
ARG CODEX_VERSION
RUN apt-get update && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/* \
 && npm install -g "@openai/codex@$CODEX_VERSION" && test "$(codex --version)" = "codex-cli $CODEX_VERSION"
COPY docker/private-evidence-responses.mjs /opt/ci-agent/
COPY --chmod=0555 packages/runner/src/agents/codex-evidence.mjs docker/substrate-private-question/*.mjs /opt/ci-agent/private-question/
COPY docker/substrate-private-question/model-catalog.json /opt/ci-agent/private-question/
COPY fixtures/docker-private-evidence/paired-guest.mjs /guest.mjs
LABEL io.dev-agent.private-question.responses="1" io.dev-agent.codex-cli.version="${CODEX_VERSION}"
CMD ["/usr/local/bin/node", "/guest.mjs"]
IMAGE
  image=$(docker image inspect --format '{{.Id}}' private-recovery:check)
  pnpm exec tsx fixtures/docker-private-evidence/first-call.mts docker "$image"
  test -z "$(docker ps -aq --filter name=dev-agent-private-evidence-)"
  exit 0
fi

[[ "$1" == substrate ]]
source fixtures/substrate-project-tools/cluster.sh
image=$(publish_fixture_image private-recovery:check private-recovery)
with_fixture_cluster pnpm exec tsx fixtures/docker-private-evidence/first-call.mts substrate "$image"
diff -u <(jq '.cases' "$RUNNER_TEMP/capacity/docker.json") <(jq '.cases' "$RUNNER_TEMP/capacity/substrate.json")
