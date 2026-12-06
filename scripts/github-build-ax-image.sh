#!/usr/bin/env bash
set -euo pipefail

component=${1:?Specify ax-control or ax-runner}
image=${2:?Specify the destination image}
source_sha=${3:?Specify the full source commit}
args=(--platform linux/amd64 --build-arg DOCKERHUB_MIRROR=docker.io/
      --build-arg GOPROXY=https://proxy.golang.org,direct
      --label "org.opencontainers.image.source=https://github.com/${GITHUB_REPOSITORY:?}"
      --label "org.opencontainers.image.revision=$source_sha")

case "$component" in
  ax-control)
    readonly revision=944abe3278b895ccbf5d45555a49dd0f2f6ceae7
    readonly checksum=e00705eb7276df62d883524421c7c22e2efc387e87c4748718a4c167afb8be33
    archive=substrate-build/substrate-source.tar.gz
    mkdir -p substrate-build
    curl --fail --location --show-error --silent --retry 3 --max-time 180 \
      "https://codeload.github.com/agent-substrate/substrate/tar.gz/$revision" -o "$archive"
    printf '%s  %s\n' "$checksum" "$archive" | sha256sum -c -
    args+=(--build-arg DISTROLESS_REGISTRY=gcr.io/
           --build-arg DEBIAN_REPOSITORY_HOST=deb.debian.org)
    ;;
  ax-runner)
    runner=${4:?Specify the immutable core runner reference}
    [[ "$runner" =~ ^ghcr\.io/linghaosu/dev-agent-runner@sha256:[0-9a-f]{64}$ ]]
    docker pull --platform linux/amd64 "$runner"
    test "$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "$runner")" = "$source_sha"
    test "$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.source" }}' "$runner")" = "https://github.com/$GITHUB_REPOSITORY"
    test "$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$runner")" = linux/amd64
    args+=(--build-arg "AX_AGENT_IMAGE=$runner" --label "io.dev-agent.core-runner=$runner")
    if [[ -n "${AX_RUNNER_RELEASE_CACHE_DAY:-}" ]]; then
      args+=(--build-arg "AX_RUNNER_RELEASE_CACHE_DAY=$AX_RUNNER_RELEASE_CACHE_DAY" --build-arg BUILDKIT_INLINE_CACHE=1)
      if [[ -n "${AX_RUNNER_RELEASE_CACHE_FROM:-}" ]]; then
        [[ "$AX_RUNNER_RELEASE_CACHE_FROM" =~ ^ghcr\.io/linghaosu/dev-agent-ax-runner@sha256:[0-9a-f]{64}$ ]]
        args+=(--cache-from "type=registry,ref=$AX_RUNNER_RELEASE_CACHE_FROM")
      fi
    fi
    ;;
  *) printf 'Unknown AX image component: %s\n' "$component" >&2; exit 2 ;;
esac
docker build "${args[@]}" -f "docker/$component.Dockerfile" -t "$image" .

case "$component" in
  ax-control)
    docker run --rm "$image" --help
    docker run --rm --entrypoint /usr/local/bin/ax "$image" version
    docker run --rm --entrypoint /usr/local/bin/ax "$image" help
    ;;
  ax-runner)
    sh scripts/verify-ax-runner-image.sh "$image" "${GITHUB_RUN_ID:?}-${GITHUB_RUN_ATTEMPT:?}"
    ;;
esac
