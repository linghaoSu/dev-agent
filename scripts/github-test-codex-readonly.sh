#!/usr/bin/env bash
set -euo pipefail

codex_version="$(bash scripts/resolve-latest-npm-version.sh @openai/codex)"
[[ "$codex_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
fixture="$(mktemp -d "$RUNNER_TEMP/codex-readonly.XXXXXX")"
npm install --prefix "$fixture/cli" --no-save --no-package-lock "@openai/codex@$codex_version"
codex="$fixture/cli/node_modules/.bin/codex"
test "$("$codex" --version)" = "codex-cli $codex_version"
printf '%s\n' "codex-cli $codex_version"
printf 'version=%s\n' "$codex_version" >> "$GITHUB_OUTPUT"

repo="$PWD"
cd "$fixture"
umask 077
export CODEX_HOME="$fixture/.codex"
mkdir "$CODEX_HOME"
printf '%s\n' 'original evidence' > evidence.txt
timeout 15 "$codex" -c 'sandbox_mode="read-only"' sandbox -- /bin/sh -c '
  set -eu
  grep -Fx "original evidence" evidence.txt
  if (printf changed > evidence.txt); then exit 7; fi
  printf "%s\n" "write denied"
'
grep -Fx "original evidence" evidence.txt

# Run the production Codex shell policy where the existing bubblewrap probe
# runs. Nested Docker in the browser contract job cannot launch bubblewrap.
mkdir "$fixture/command"
(cd "$repo/docker/substrate-codex-runner" && go test -c -o "$fixture/command/policy" ./supervisor)
cd "$fixture/command"
node "$repo/tests/substrate-project-environment.mjs" shell "$codex"
node "$repo/tests/substrate-rebase-sandbox.mjs" "$codex"
