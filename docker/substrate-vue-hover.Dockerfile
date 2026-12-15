ARG DOCKERHUB_MIRROR=docker.io/
FROM ${DOCKERHUB_MIRROR}library/node:26-alpine AS bundle
WORKDIR /source
RUN npm install --no-save --ignore-scripts esbuild@0.28.0 js-yaml@5.4.1
COPY packages/shared/ packages/shared/
RUN mkdir -p node_modules/@ci-agent && ln -s ../../packages/shared node_modules/@ci-agent/shared
COPY apps/server/src/modules/review-view/ apps/server/src/modules/review-view/
COPY apps/server/src/ports/review-view-hover.ts apps/server/src/ports/review-view-hover.ts
COPY apps/server/src/runner-image-paths.ts apps/server/src/runner-image-paths.ts
COPY docker/substrate-vue-hover/ docker/substrate-vue-hover/
COPY docker/substrate-review/actor-io.mjs docker/substrate-review/hover-snapshots.ts docker/substrate-review/hover-prewarm.ts docker/substrate-review/
RUN ./node_modules/.bin/esbuild docker/substrate-vue-hover/actor.ts --bundle --platform=node --format=esm --outfile=/out/vue-hover-actor.mjs

FROM ${DOCKERHUB_MIRROR}library/node:26-bookworm-slim AS workload
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git && rm -rf /var/lib/apt/lists/* \
  && npm install --prefix /opt/ci-agent-hover --no-audit --no-fund --omit=dev --ignore-scripts typescript@5.9.3 vue-tsc@2.1.10 pnpm@10.33.4
COPY docker/ci-agent-hover-ts.mjs /usr/local/lib/ci-agent/ci-agent-hover-ts.mjs
COPY --from=bundle /out/vue-hover-actor.mjs /opt/vue-hover/actor.mjs
FROM workload AS durable
COPY docker/substrate-vue-hover/review-transfer.cjs /opt/vue-hover/review-transfer.cjs
COPY docker/substrate-review/hover-cache-entry.mjs /opt/vue-hover/hover-cache-entry.mjs
COPY docker/substrate-vue-hover/cache-entry.mjs /opt/vue-hover/cache-entry.mjs
COPY docker/substrate-review/review-cache-gate.mjs /opt/vue-hover/review-cache-gate.mjs
ENTRYPOINT ["node", "/opt/vue-hover/cache-entry.mjs"]

FROM workload AS default-runner
USER 1000:1000
ENTRYPOINT ["node", "/opt/vue-hover/actor.mjs"]
