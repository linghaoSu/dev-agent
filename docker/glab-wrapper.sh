#!/bin/sh
# When running under the server-issued glab proxy, clear direct GitLab token
# overrides so glab always authenticates through config.yml with the scoped
# server-issued grant token.
if [ "${CI_AGENT_GLAB_PROXY:-}" = "1" ]; then
  unset GITLAB_TOKEN GITLAB_ACCESS_TOKEN OAUTH_TOKEN GITLAB_API_HOST GITLAB_SUBFOLDER
fi
exec /usr/local/lib/ci-agent/glab "$@"
