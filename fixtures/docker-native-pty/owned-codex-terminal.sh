#!/bin/sh
exec /usr/local/bin/node /opt/ci-agent/codex-responses-loopback.mjs --oauth-connect /bin/sh -c '
  exec 3>/run/ci-agent-selected-item-fixture/produced.jsonl
  export CI_AGENT_DOCKER_PEER_CONTROL_FD=3
  exec /usr/local/bin/node /opt/ci-agent/docker-native-codex-supervisor.mjs /usr/local/bin/codex "$@"
' fixture-owned-codex "$@"
