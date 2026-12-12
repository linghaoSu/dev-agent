ARG DOCKERHUB_MIRROR=docker.io/
FROM ${DOCKERHUB_MIRROR}library/node:26-alpine AS bundle
WORKDIR /source
RUN npm install --no-save --ignore-scripts esbuild@0.28.0 js-yaml@5.4.1
COPY packages/shared/ packages/shared/
RUN mkdir -p node_modules/@ci-agent && ln -s ../../packages/shared node_modules/@ci-agent/shared
COPY apps/server/src/modules/review-view/ apps/server/src/modules/review-view/
COPY apps/server/src/ports/review-view-hover.ts apps/server/src/ports/review-view-hover.ts
COPY apps/server/src/runner-image-paths.ts apps/server/src/runner-image-paths.ts
COPY docker/substrate-view-hover/extract.ts docker/substrate-view-hover/extract.ts
COPY docker/substrate-review/actor-io.mjs docker/substrate-review/actor-io.mjs
RUN ./node_modules/.bin/esbuild docker/substrate-view-hover/extract.ts --bundle --platform=node --format=esm --outfile=/out/extract.mjs

FROM ${DOCKERHUB_MIRROR}library/node:26-alpine
ARG ALPINE_REPOSITORY_HOST=dl-cdn.alpinelinux.org
ARG HOVER_TYPESCRIPT_VERSION=5.9.3
RUN sed -i "s|dl-cdn.alpinelinux.org|${ALPINE_REPOSITORY_HOST}|g" /etc/apk/repositories \
  && apk add --no-cache bash ca-certificates git tar \
  && npm install --prefix /opt/ci-agent-hover --no-audit --no-fund --omit=dev --ignore-scripts typescript@${HOVER_TYPESCRIPT_VERSION}
ENV GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=/bin/false
COPY docker/ci-agent-hover-ts.mjs /usr/local/lib/ci-agent/ci-agent-hover-ts.mjs
COPY --from=bundle /out/extract.mjs /opt/view-hover/extract.mjs
USER 1000:1000
ENTRYPOINT ["node", "/opt/view-hover/extract.mjs"]
