#!/usr/bin/env bash
set -euo pipefail
[[ "$GITHUB_ACTIONS" == true && "$KUBECTL_CONTEXT" == kind-substrate-project-tools ]]
dir="$RUNNER_TEMP/vue-definition"
fixture=fixtures/vue-definition
if [[ "$1" == docker ]]; then
  mkdir -p "$dir/guest" "$RUNNER_TEMP/tool-receipt"
  node "$fixture/prepare.mjs" "$dir"
  docker build --target bundle -f docker/substrate-vue-hover.Dockerfile -t vue-definition:builder .
  docker build --target workload -f docker/substrate-vue-hover.Dockerfile -t vue-definition:workload .
  cp "$fixture/guest.mjs" "$dir/guest/"
  docker build --network none --provenance=false -t vue-definition:current -f - "$dir/guest" <<'DOCKERFILE'
FROM vue-definition:builder AS bundle
COPY guest.mjs fixtures/vue-definition/guest.mjs
RUN ./node_modules/.bin/esbuild fixtures/vue-definition/guest.mjs --bundle --platform=node --format=esm --outfile=/out/guest.mjs
FROM vue-definition:workload
COPY --from=bundle /out/guest.mjs /fixture/guest.mjs
COPY *.tar /fixture/
COPY packages/ /fixture/packages/
ENTRYPOINT ["node", "/fixture/guest.mjs"]
DOCKERFILE
  docker build --network none --provenance=false -t vue-definition:variant -f - "$dir/guest" <<'DOCKERFILE'
FROM vue-definition:current
COPY guest.mjs /fixture/image-revision.mjs
DOCKERFILE
  pnpm exec tsx "$fixture/verify.mts" docker vue-definition:current vue-definition:variant
else
  [[ "$1" == substrate ]]
  source fixtures/substrate-project-tools/cluster.sh
  image=$(publish_fixture_image vue-definition:current dev-agent-substrate-vue-hover-durable)
  variant=$(publish_fixture_image vue-definition:variant dev-agent-substrate-vue-hover-durable)
  with_fixture_cluster pnpm exec tsx "$fixture/verify.mts" substrate "$image" "$variant"
fi
