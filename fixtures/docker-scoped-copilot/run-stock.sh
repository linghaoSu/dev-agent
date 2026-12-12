#!/usr/bin/env bash
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && $# == 2 ]]
SCOPED_COPILOT_FIXTURE_IMAGE=$(docker image inspect --format '{{.Id}}' "$2")
export SCOPED_COPILOT_FIXTURE_IMAGE
export SCOPED_COPILOT_STOCK_NETWORK="scoped-copilot-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"
docker network create --driver bridge --internal "$SCOPED_COPILOT_STOCK_NETWORK"
trap 'docker network rm "$SCOPED_COPILOT_STOCK_NETWORK"' EXIT
SCOPED_COPILOT_STOCK_GATEWAY=$(docker network inspect --format '{{ (index .IPAM.Config 0).Gateway }}' "$SCOPED_COPILOT_STOCK_NETWORK")
export SCOPED_COPILOT_STOCK_GATEWAY
pnpm exec tsx fixtures/docker-scoped-copilot/verify.mts "--$1"
