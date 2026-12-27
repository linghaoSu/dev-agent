#!/bin/bash -p
# Called only for an already checked-out browser MR with the dedicated Tag.
# This wrapper and Codex run as UID 0 in the task container. Reserve stdin and stdout for Codex.
restore() {
  local store=/run/ci-agent-vue-cache/store
  [[ -d "$store" && ! -L "$store" && -r "$store" && -x "$store" ]] || return 1
  outcome=skipped
  [[ -f package.json && ! -L package.json && -f pnpm-lock.yaml && ! -L pnpm-lock.yaml ]] || return 1
  [[ ! -e node_modules && ! -L node_modules ]] || return 1
  outcome=scratch
  local scratch
  scratch=$(/usr/bin/mktemp -d /tmp/review-store.XXXXXXXX) || return 1
  local result=0
  /usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin HOME="$scratch" CI=1 \
    NPM_CONFIG_USERCONFIG=/dev/null NPM_CONFIG_GLOBALCONFIG=/dev/null \
    /usr/bin/timeout --foreground --kill-after=3s 90s /usr/local/bin/pnpm install \
    --offline --frozen-lockfile --ignore-scripts --ignore-pnpmfile \
    --config.manage-package-manager-versions=false --config.package-manager-strict=false \
    --config.package-manager-strict-version=false --config.engine-strict=false \
    --package-import-method=copy --store-dir "$store" || result=$?
  /usr/bin/rm -rf -- "$scratch"
  outcome="exit:$result"
  return "$result"
}
# Keep the status descriptor away from pnpm, project hooks and Codex.
report_restore() {
  local outcome=unavailable
  if restore </dev/null >/dev/null 2>&1 3>&-; then
    echo "Review package store: offline install completed" >&2
  else
    echo "Review package store: offline install unavailable (exit $?), continuing review" >&2
  fi
  printf '%s\n' "$outcome" 2>/dev/null >&3 || :
}
report_restore
exec 3>&-
exec "$@"
