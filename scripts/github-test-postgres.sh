#!/usr/bin/env bash
set -euo pipefail

# The deployment pipeline stays private. This manifest lists every PostgreSQL suite.
mapfile -t integration_files < <(awk '$1 == "run" { print $2 }' tests/postgres-integration-files.txt)
mapfile -t known_skips < <(awk '$1 == "skip" { print $2 }' tests/postgres-integration-files.txt)
(( ${#integration_files[@]} > 0 ))
found=$(grep -l TEST_DATABASE_URL tests/*.ts | sort)
listed=$(printf '%s\n' "${integration_files[@]}" "${known_skips[@]}" | sort)
if [[ "$found" != "$listed" ]]; then
  echo "PostgreSQL integration file lists in tests/postgres-integration-files.txt are out of date" >&2
  diff -u <(printf '%s\n' "$listed") <(printf '%s\n' "$found") >&2 || true
  exit 1
fi
printf 'Known PostgreSQL skips (additional environment required):\n%s\n' "${known_skips[@]}"

if [[ "${1:-}" == --existing-postgres ]]; then
  : "${TEST_DATABASE_URL:?Supply the disposable CI PostgreSQL URL}"
  test "${ALLOW_TEST_DATABASE_RESET:-}" = 1
else
  postgres=$(docker run -d --rm -p 127.0.0.1::5432 \
    -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=integration \
    "$1")
  trap 'docker stop "$postgres" >/dev/null' EXIT
  port=$(docker port "$postgres" 5432/tcp)
  port=${port##*:}
  for attempt in {1..60}; do
    if docker exec "$postgres" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
    if (( attempt == 60 )); then docker logs "$postgres" >&2; exit 1; fi
    sleep 2
  done
  docker exec "$postgres" psql -U postgres -tAc "CREATE EXTENSION IF NOT EXISTS vector; SELECT '[1,2,3]'::vector <=> '[1,2,4]'::vector"

  export TEST_DATABASE_URL="postgresql://postgres:integration@127.0.0.1:$port/ci_agent_test"
  export ALLOW_TEST_DATABASE_RESET=1
fi
pnpm --filter @ci-agent/server prisma:generate
gateway_fixture=$(mktemp -d)
codex_version="${CODEX_CLI_VERSION:-$(bash scripts/resolve-latest-npm-version.sh @openai/codex)}"
[[ "$codex_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
npm install --prefix "$gateway_fixture" --no-save --no-package-lock "@openai/codex@$codex_version"
CODEX_CLI_VERSION="$codex_version" CODEX_GATEWAY_TEST_CLI="$gateway_fixture/node_modules/.bin/codex" \
  pnpm exec vitest run tests/codex-gateway-cli.integration.test.ts
if [[ "${GITHUB_ACTIONS:-}" == true ]]; then
  chrome="$(command -v google-chrome || command -v chromium)"
  executable="$(node --input-type=module -e '
    import { resolveCodexControlledNative } from "./docker/codex-controlled-image-pins.mjs";
    process.stdout.write(resolveCodexControlledNative(process.argv[1], "amd64"));
  ' "$gateway_fixture/node_modules/@openai/codex")"
  test -x "$chrome"
  test "$("$executable" --version)" = "codex-cli $codex_version"
  if [[ "$GITHUB_EVENT_NAME" != pull_request ]]; then
    CODEX_CONTROLLED_BRIDGE_TEST_EXECUTABLE="$executable" pnpm exec vitest run tests/codex-controlled-bridge.test.ts tests/private-native-steer.test.ts -t 'real Codex|pinned Codex'
  fi
  WEBTTY_TEST_CHROMIUM="$chrome" CODEX_CONTROLLED_BRIDGE_TEST_EXECUTABLE="$executable" \
    pnpm exec vitest run tests/prisma-store.integration.test.ts -t 'drives browser image and live steering'
fi
pnpm exec vitest run --no-file-parallelism "${integration_files[@]}"
