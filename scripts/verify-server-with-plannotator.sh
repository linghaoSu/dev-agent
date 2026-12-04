#!/usr/bin/env bash
set -euo pipefail

image=${1:?Supply the derived server image}
cd "$(dirname "$0")/.."
docker run --rm -i --network none --entrypoint node "$image" --input-type=module - < scripts/verify-plannotator-runtime.mjs
