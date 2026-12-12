ARG DOCKERHUB_MIRROR=docker.io/
FROM ${DOCKERHUB_MIRROR}library/node:26-alpine
ARG ALPINE_REPOSITORY_HOST=dl-cdn.alpinelinux.org
ARG HOVER_TYPESCRIPT_VERSION=5.9.3
RUN sed -i "s|dl-cdn.alpinelinux.org|${ALPINE_REPOSITORY_HOST}|g" /etc/apk/repositories \
  && apk add --no-cache ca-certificates git tar \
  && npm install --prefix /opt/ci-agent-hover --no-audit --no-fund --omit=dev --ignore-scripts typescript@${HOVER_TYPESCRIPT_VERSION}
WORKDIR /opt/review-index
COPY docker/ci-agent-code-index.mjs docker/ci-agent-hover-ts.mjs docker/substrate-review/actor-io.mjs \
  packages/shared/src/substrate-review-index.ts docker/substrate-review-index/*.mjs ./
USER 1000:1000
ENTRYPOINT ["node", "/opt/review-index/run.mjs"]
