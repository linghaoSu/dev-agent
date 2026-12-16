#!/bin/bash
set -eu
if [[ ${1:-} == review-store ]]; then
  shift
  /usr/local/bin/node /opt/ci-agent/review-cache-gate.mjs playwright
fi
chown 1000:1000 /run/ci-agent-browser-command /run/ci-agent-browser-artifacts
if [[ -d /run/ci-agent-browser-finalize ]]; then
  chown 0:1000 /run/ci-agent-browser-finalize
  chmod 0750 /run/ci-agent-browser-finalize
fi
exec setpriv --reuid=1000 --regid=1000 --clear-groups /usr/local/bin/node /opt/ci-agent/substrate-playwright-owner.mjs "$@"
