ARG DOCKERHUB_MIRROR=docker.io/
FROM ${DOCKERHUB_MIRROR}library/node:26-alpine AS bundle
WORKDIR /source
RUN npm install --no-save --ignore-scripts esbuild@0.28.0 js-yaml@5.4.1
COPY packages/shared/ packages/shared/
RUN mkdir -p node_modules/@ci-agent && ln -s ../../packages/shared node_modules/@ci-agent/shared
COPY apps/server/src/modules/review-view/ apps/server/src/modules/review-view/
COPY apps/server/src/review-view-comparison.ts apps/server/src/review-view-comparison.ts
COPY apps/server/src/runtime/substrate/view-diff-contract.ts apps/server/src/runtime/substrate/view-diff-contract.ts
COPY docker/substrate-view-diff/compare.ts docker/substrate-view-diff/compare.ts
COPY docker/substrate-review/actor-io.mjs docker/substrate-review/actor-io.mjs
RUN ./node_modules/.bin/esbuild docker/substrate-view-diff/compare.ts --bundle --platform=node --format=esm --outfile=/out/compare.mjs

FROM ${DOCKERHUB_MIRROR}library/node:26-alpine
ARG ALPINE_REPOSITORY_HOST=dl-cdn.alpinelinux.org
RUN sed -i "s|dl-cdn.alpinelinux.org|${ALPINE_REPOSITORY_HOST}|g" /etc/apk/repositories \
  && apk add --no-cache ca-certificates git
ENV GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=/bin/false
COPY --from=bundle /out/compare.mjs /opt/view-diff/compare.mjs
USER 1000:1000
ENTRYPOINT ["node", "/opt/view-diff/compare.mjs"]
