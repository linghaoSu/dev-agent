ARG DOCKERHUB_MIRROR=docker.io/
ARG GO_IMAGE=${DOCKERHUB_MIRROR}library/golang:1.27-bookworm
FROM ${GO_IMAGE} AS goindex
ARG GOPROXY=https://proxy.golang.org,direct
ENV GOPROXY=${GOPROXY} GOTOOLCHAIN=local CGO_ENABLED=0
WORKDIR /src
COPY docker/ci-agent-goindex/go.mod docker/ci-agent-goindex/go.sum ./
RUN go mod download
COPY docker/ci-agent-goindex/ ./
RUN go build -trimpath -mod=readonly -o /out/ci-agent-goindex .

FROM ${DOCKERHUB_MIRROR}library/node:26-alpine AS scan-base
ARG ALPINE_REPOSITORY_HOST=dl-cdn.alpinelinux.org
RUN sed -i "s|dl-cdn.alpinelinux.org|${ALPINE_REPOSITORY_HOST}|g" /etc/apk/repositories \
  && apk add --no-cache ca-certificates git
WORKDIR /opt/scan
COPY --from=goindex /out/ci-agent-goindex /usr/local/bin/ci-agent-goindex
COPY docker/substrate-dependency-scan/scan.mjs packages/shared/src/dependency-go-refs.ts ./
FROM scan-base AS index-symbols
ARG HOVER_TYPESCRIPT_VERSION=5.9.3
RUN npm install --prefix /opt/ci-agent-hover --ignore-scripts --no-audit --no-fund --omit=dev typescript@${HOVER_TYPESCRIPT_VERSION}
COPY docker/ci-agent-code-index.mjs docker/ci-agent-hover-ts.mjs docker/substrate-dependency-scan/scan-index.mjs docker/substrate-dependency-scan/extract-index.mjs ./
USER 1000:1000
ENTRYPOINT ["node", "/opt/scan/scan-index.mjs"]

FROM scan-base AS go-symbols
USER 1000:1000
ENTRYPOINT ["node", "/opt/scan/scan.mjs"]
