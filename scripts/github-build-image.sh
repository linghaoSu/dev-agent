#!/usr/bin/env bash
set -euo pipefail

component=${1:?Specify an image component}
image=${2:?Specify an image reference}
args=(--platform linux/amd64 --build-arg DOCKERHUB_MIRROR=docker.io/
      --label "org.opencontainers.image.source=https://github.com/${GITHUB_REPOSITORY:?}"
      --label "org.opencontainers.image.revision=${GITHUB_SHA:?}")
case "$component" in
  server|web|postgres)
    args+=(--build-arg ALPINE_REPOSITORY_HOST=dl-cdn.alpinelinux.org)
    ;;
  runner)
    args+=(--build-arg DEBIAN_REPOSITORY_HOST=deb.debian.org
           --build-arg "GOPROXY=${GOPROXY:-https://proxy.golang.org,direct}")
    ;;
  *) printf 'Unknown image component: %s\n' "$component" >&2; exit 2 ;;
esac

case "$component" in
  server)
    args+=(--build-arg NPM_REGISTRY=https://registry.npmjs.org
           --build-arg PRISMA_ENGINES_MIRROR=https://binaries.prisma.sh
           --build-arg "BUILD_SHA=$GITHUB_SHA"
           --build-arg "BUILD_TIME=$(git show -s --format=%cI HEAD)")
    ;;
  web)
    args+=(--build-arg NPM_REGISTRY=https://registry.npmjs.org
           --build-arg REQUIRE_CLI=1 --build-arg "BUILD_SHA=${GITHUB_SHA:?}")
    ;;
  runner)
    npm_registry="${NPM_REGISTRY:-https://registry.npmjs.org}"
    # Private review questions and native terminal peers require the exact
    # Codex protocol exercised by the Docker and Substrate fixtures.
    codex_version="$(sed -n 's/^ARG CODEX_CLI_VERSION=//p' docker/runner.Dockerfile)"
    if [[ ! "$codex_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ || "${CODEX_CLI_VERSION:-$codex_version}" != "$codex_version" ]]; then
      echo 'Runner requires the tested CODEX_CLI_VERSION from docker/runner.Dockerfile' >&2
      exit 2
    fi
    opencode_version="${OPENCODE_CLI_VERSION:-$(bash scripts/resolve-latest-npm-version.sh opencode-ai "$npm_registry")}"
    printf 'Resolved runner CLI versions: codex=%s opencode=%s\n' "$codex_version" "$opencode_version"
    args+=(--build-arg "NPM_REGISTRY=$npm_registry"
           --build-arg "CODEX_CLI_VERSION=$codex_version"
           --build-arg "OPENCODE_CLI_VERSION=$opencode_version")
    if [[ -n "${RUNNER_RELEASE_CACHE_DAY:-}" ]]; then
      args+=(--build-arg "RUNNER_RELEASE_CACHE_DAY=$RUNNER_RELEASE_CACHE_DAY")
    fi
    ;;
esac

if [[ "${GITHUB_EVENT_NAME:-}" == push && ( "$component" == runner || "$component" == server ) ]]; then
  args+=(--build-arg BUILDKIT_INLINE_CACHE=1)
  if [[ -n "${RELEASE_IMAGE_CACHE_FROM:-}" ]]; then
    args+=(--cache-from "type=registry,ref=$RELEASE_IMAGE_CACHE_FROM")
  fi
fi

docker build "${args[@]}" -f "docker/$component.Dockerfile" -t "$image" .

case "$component" in
  server)
    docker run --rm "$image" sh -ec 'git --version; test ! -e /opt/plannotator; test ! -e /usr/local/bin/bun; test ! -e /usr/local/bin/plannotator; test -s /app/build-info.json'
    ;;
  web)
    docker run --rm --add-host server:127.0.0.1 "$image" nginx -t
    ;;
  runner)
    codex_labels='{{ index .Config.Labels "io.dev-agent.private-question.responses" }} {{ index .Config.Labels "io.dev-agent.native-codex-peer" }} {{ index .Config.Labels "io.dev-agent.codex-cli.version" }} {{ index .Config.Labels "io.dev-agent.private-question.reads" }}'
    [[ "$(docker image inspect --format "$codex_labels" "$image")" == "1 2 $codex_version 1" ]]
    [[ "$(docker run --rm --entrypoint /usr/local/bin/codex "$image" --version)" == "codex-cli $codex_version" ]]
    [[ "$(docker image inspect --format '{{ index .Config.Labels "io.dev-agent.opencode-cli.version" }}' "$image")" == "$opencode_version" ]]
    docker run --rm -e CI_AGENT_RUNNER_AGENT=codex "$image" sh -ec 'command -v script; rtk --version; codex --version; opencode --version; command -v ci-agent-playwright; if command -v claude || command -v ci-agent-selenium; then exit 1; fi; codegraph version; git --version; glab --version; python3 --version; ci-agent-goindex version; /usr/local/go/bin/go version'
    ;;
esac
