#!/usr/bin/env bash
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && -n "${RUNNER_TEMP:-}" && $# == 3 ]]
fixture=$(mktemp -d "$RUNNER_TEMP/stock-opencode.XXXXXX")
trap 'rm -rf "$fixture"' EXIT
pnpm exec tsx fixtures/incremental-review-parity/opencode.mts "$3" "$fixture/opencode.json" "$fixture/version"
version=$(cat "$fixture/version")
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
docker build --network none --platform linux/amd64 --build-arg "BASE=$1" -t "$2" -f - "$fixture" <<'DOCKERFILE'
ARG BASE
FROM $BASE
COPY opencode.json /opt/fixture/opencode.json
ENV OPENCODE_CONFIG=/opt/fixture/opencode.json OPENCODE_DISABLE_AUTOUPDATE=1 OPENCODE_DISABLE_MODELS_FETCH=1
DOCKERFILE
# Even --version initializes the stock CLI's XDG directory. Keep those writes
# in the throwaway container so Docker can link the credential mount at startup.
docker run --pull=never --rm --network none --entrypoint sh "$2" -ec '
  auth_dir="${XDG_DATA_HOME:-$HOME/.local/share}/opencode"
  test ! -e "$auth_dir"
  test "$(opencode --version)" = "$1"
  test -d "$auth_dir"
' sh "$version"
printf 'Verified stock OpenCode %s initializes its XDG data directory in the disposable version probe\n' "$version"
