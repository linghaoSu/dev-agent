#!/usr/bin/env bash
set -euo pipefail

base=${1:?Supply the verified server base image by digest}
image=${2:?Supply a tag in your own registry or on your deployment host}
if [[ ! "$base" =~ ^[A-Za-z0-9._:/-]+@sha256:[a-f0-9]{64}$ ]]; then
  echo 'The server base must be an immutable registry image reference.' >&2
  exit 2
fi
if [[ "$image" == *@* ]]; then
  echo 'Supply a writable tag, not a digest, for the derived image.' >&2
  exit 2
fi

cd "$(dirname "$0")/.."
platform=$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$base" 2>/dev/null || true)
if [[ -z "$platform" ]]; then
  docker pull "$base"
  platform=$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$base")
fi
docker run --rm --entrypoint sh "$base" -ec 'test ! -e /opt/plannotator; test ! -e /usr/local/bin/bun; test ! -e /usr/local/bin/plannotator'
docker build --pull --platform "$platform" --build-arg "SERVER_BASE_IMAGE=$base" \
  --file docker/server-with-plannotator.Dockerfile --tag "$image" .
docker run --rm --entrypoint sh "$image" -ec 'plannotator --version; plannotator --help | grep -F "plannotator annotate "'
