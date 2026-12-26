#!/bin/bash
set -eu
if [[ ${1:-} == review-store ]]; then
  shift
  /usr/local/bin/node /opt/ci-agent/review-cache-gate.mjs playwright
fi
# A private Substrate overlay can mount / as root:root 0700. Give the
# browser group search permission only, so the unprivileged loader can
# resolve Node's shared libraries. Never traverse or change child paths.
if [[ $(stat -c '%u:%g:%a' /) == 0:0:700 ]]; then
  chgrp 1000 /
  chmod g+x /
fi
chown 1000:1000 /run/ci-agent-browser-command /run/ci-agent-browser-artifacts
if [[ -d /run/ci-agent-browser-finalize ]]; then
  chown 0:1000 /run/ci-agent-browser-finalize
  chmod 0750 /run/ci-agent-browser-finalize
fi
exec setpriv --reuid=1000 --regid=1000 --clear-groups /usr/local/bin/node /opt/ci-agent/substrate-playwright-owner.mjs "$@"
