ARG DOCKERHUB_MIRROR=docker.io/
ARG GO_IMAGE=${DOCKERHUB_MIRROR}library/golang:1.27-bookworm
FROM ${GO_IMAGE} AS build
ARG GOPROXY=https://proxy.golang.org,direct
ENV GOPROXY=${GOPROXY} GOTOOLCHAIN=local CGO_ENABLED=0
WORKDIR /src
COPY docker/ci-agent-goindex/go.mod docker/ci-agent-goindex/go.sum ./
RUN go mod download
COPY docker/ci-agent-goindex/ ./
RUN go mod vendor && go build -trimpath -mod=vendor -o /out/ci-agent-goindex .

FROM ${DOCKERHUB_MIRROR}library/node:26-alpine AS bundle
WORKDIR /source
RUN npm install --no-save --ignore-scripts esbuild@0.28.0 js-yaml@5.4.1
COPY packages/shared/ packages/shared/
RUN mkdir -p node_modules/@ci-agent && ln -s ../../packages/shared node_modules/@ci-agent/shared
COPY apps/server/src/modules/review-view/ apps/server/src/modules/review-view/
COPY apps/server/src/ports/review-view-hover.ts apps/server/src/ports/review-view-hover.ts
COPY apps/server/src/runner-image-paths.ts apps/server/src/runner-image-paths.ts
COPY docker/substrate-go-hover/ docker/substrate-go-hover/
COPY docker/substrate-review/actor-io.mjs docker/substrate-review/hover-snapshots.ts docker/substrate-review/hover-prewarm.ts docker/substrate-review/
RUN ./node_modules/.bin/esbuild docker/substrate-go-hover/actor.ts --bundle --platform=node --format=esm --outfile=/out/go-hover-actor.mjs

FROM ${DOCKERHUB_MIRROR}library/node:26-bookworm-slim AS workload
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git && rm -rf /var/lib/apt/lists/*
COPY --from=build /usr/local/go /usr/local/go
COPY --from=build /out/ci-agent-goindex /usr/local/bin/ci-agent-goindex
COPY --from=build /src /opt/ci-agent-goindex
COPY docker/substrate-go-hover/ /opt/go-hover/
COPY apps/server/src/modules/review-view/hover-workload-limits.ts /apps/server/src/modules/review-view/
RUN --network=none --mount=type=bind,source=tests/substrate-go-hover-smoke.mjs,target=/opt/go-hover/smoke.mjs node /opt/go-hover/smoke.mjs
COPY --from=bundle /out/go-hover-actor.mjs /opt/go-hover/actor.mjs
FROM workload AS durable
COPY docker/substrate-review/hover-cache-entry.mjs /opt/go-hover/hover-cache-entry.mjs
ENTRYPOINT ["node", "/opt/go-hover/cache-entry.mjs"]

FROM workload AS default-runner
USER 1000:1000
ENTRYPOINT ["node", "/opt/go-hover/actor.mjs"]
