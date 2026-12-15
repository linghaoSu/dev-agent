#!/bin/bash -p
# Called only for an already checked-out browser MR with the dedicated Tag.
# The caller has dropped to uid 1000. Keep stdin and stdout for Codex alone.
restore() {
  [[ -f package.json && ! -L package.json && -f pnpm-lock.yaml && ! -L pnpm-lock.yaml ]] || return 1
  [[ ! -e node_modules && ! -L node_modules ]] || return 1
  local scratch
  scratch=$(/usr/bin/mktemp -d /tmp/review-store.XXXXXXXX) || return 1
  local result=0
  /usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin HOME="$scratch" CI=1 \
    NPM_CONFIG_USERCONFIG=/dev/null NPM_CONFIG_GLOBALCONFIG=/dev/null \
    /usr/bin/timeout --foreground --kill-after=3s 90s /usr/local/bin/pnpm install \
    --offline --frozen-lockfile --ignore-scripts --ignore-pnpmfile \
    --config.manage-package-manager-versions=false --config.package-manager-strict=false \
    --config.package-manager-strict-version=false --config.engine-strict=false \
    --package-import-method=copy --store-dir /run/ci-agent-vue-cache/store || result=$?
  /usr/bin/rm -rf -- "$scratch"
  return "$result"
}
if restore </dev/null >/dev/null 2>&1; then
  echo "Review package store: offline install completed" >&2
else
  echo "Review package store: offline install unavailable (exit $?), continuing review" >&2
fi
exec "$@"
