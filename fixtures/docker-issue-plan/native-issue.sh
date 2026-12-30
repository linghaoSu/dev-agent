#!/usr/bin/env bash
set -euo pipefail
[[ "$RUNNER_ENVIRONMENT" == github-hosted ]]
source fixtures/substrate-project-tools/cluster.sh

docker build --network none --platform linux/amd64 --provenance=false -f docker/substrate-review-manager.Dockerfile -t issue-manager:check .
docker build --network none --platform linux/amd64 --provenance=false -t issue-guest:check -f - . <<'GUEST'
FROM golang:1.27-bookworm AS supervisor
WORKDIR /src
COPY docker/substrate-codex-runner/ ./
RUN CGO_ENABLED=0 GOTOOLCHAIN=local go build -trimpath -o /ci-agent-runner .
FROM node:26-bookworm
RUN install -d -o node -g node /workspace && touch /usr/local/bin/codex && git config --system --add safe.directory /workspace
COPY --from=supervisor /ci-agent-runner /usr/local/bin/ci-agent-runner
COPY --from=issue-manager:check /opt/review /opt/review
COPY tests/substrate-implementation-final-answer.mjs /final-answer.mjs
COPY tests/e2e/fixtures/fake-agent/scenarios.mjs /scenarios.mjs
COPY fixtures/docker-issue-plan/issue-guest.mjs /guest.mjs
WORKDIR /workspace
GUEST

image=$(publish_fixture_image issue-guest:check issue)
with_fixture_cluster pnpm exec tsx fixtures/docker-issue-plan/native-issue.mts "$image"
