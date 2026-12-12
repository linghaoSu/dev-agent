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

FROM ${DOCKERHUB_MIRROR}library/node:26-bookworm-slim
COPY --from=build /usr/local/go /usr/local/go
COPY --from=build /out/ci-agent-goindex /usr/local/bin/ci-agent-goindex
COPY --from=build /src /opt/ci-agent-goindex
COPY docker/substrate-go-hover/prewarm.ts /opt/go-hover/prewarm.ts
USER 1000:1000
ENTRYPOINT ["node", "/opt/go-hover/prewarm.ts"]
