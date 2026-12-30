#!/usr/bin/env bash
set -euo pipefail
source fixtures/substrate-project-tools/cluster.sh
dir=$(mktemp -d "$RUNNER_TEMP/plan-editor.XXXXXXXX")
trap 'rm -rf "$dir"' EXIT
PLAN_ACTOR_IMAGE=$(publish_fixture_image ci-agent-plannotator:check plannotator)
export PLAN_ACTOR_IMAGE
chrome=$(command -v google-chrome || command -v chromium)
with_fixture_cluster pnpm exec tsx scripts/verify-plannotator-proxy.mts "$dir" 127.0.0.1 "$chrome" native
