#!/bin/sh
# Prints the tag of the CI job image (docker/ci-tools.Dockerfile).
# Content-addressed by the Dockerfile, like scripts/postgres-image-tag.sh:
# build:ci-tools (.gitlab-ci.yml) checks it against CI_TOOLS_IMAGE_TAG, so the
# tag the jobs run on always matches the file in the same commit.
set -eu
ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
digest=$(sha256sum "$ROOT_DIR/docker/ci-tools.Dockerfile" 2>/dev/null || shasum -a 256 "$ROOT_DIR/docker/ci-tools.Dockerfile")
printf 'node22-%s\n' "$(printf '%s' "$digest" | cut -c1-12)"
