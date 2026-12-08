#!/usr/bin/env bash
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && -n "${RUNNER_TEMP:-}" && $# == 3 ]]
fixture=$(mktemp -d "$RUNNER_TEMP/stock-opencode.XXXXXX")
trap 'rm -rf "$fixture"' EXIT
pnpm exec tsx fixtures/incremental-review-parity/opencode.mts "$3" "$fixture/opencode.json" "$fixture/version"
version=$(cat "$fixture/version")
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
docker build --platform linux/amd64 --build-arg "BASE=$1" --build-arg "OPENCODE_VERSION=$version" -t "$2" -f - "$fixture" <<'DOCKERFILE'
ARG BASE
FROM $BASE
ARG OPENCODE_VERSION
RUN npm install --no-audit --no-fund --prefix /opt/fixture/opencode "opencode-ai@$OPENCODE_VERSION" \
    && test "$(/opt/fixture/opencode/node_modules/.bin/opencode --version)" = "$OPENCODE_VERSION"
COPY opencode.json /opt/fixture/opencode.json
ENV OPENCODE_CONFIG=/opt/fixture/opencode.json OPENCODE_DISABLE_AUTOUPDATE=1 OPENCODE_DISABLE_MODELS_FETCH=1
DOCKERFILE
