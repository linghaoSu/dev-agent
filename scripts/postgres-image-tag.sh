#!/bin/sh
# Prints the tag of the pgvector-enabled postgres image (docker/postgres.Dockerfile).
# Content-addressed by the Dockerfile, so build:postgres (.gitlab-ci.yml) and
# deploy-vm.sh agree on it without passing anything between jobs, and an MR
# that edits the Dockerfile never overwrites the tag main deploys.
set -eu
ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
digest=$(sha256sum "$ROOT_DIR/docker/postgres.Dockerfile" 2>/dev/null || shasum -a 256 "$ROOT_DIR/docker/postgres.Dockerfile")
printf '16-pgvector-%s\n' "$(printf '%s' "$digest" | cut -c1-12)"
