# Optional validation control plane, independent of the Compose agent runner.
ARG DOCKERHUB_MIRROR=docker.io/
ARG DISTROLESS_REGISTRY=gcr.io/
FROM --platform=$BUILDPLATFORM ${DOCKERHUB_MIRROR}library/golang:1.27.1-bookworm AS build
ARG TARGETOS
ARG TARGETARCH
ARG GOPROXY=https://proxy.golang.org,direct
ARG DEBIAN_REPOSITORY_HOST=deb.debian.org
WORKDIR /build
COPY scripts/ax-patches/0001-configured-actor-egress.patch /build/actor-egress.patch
COPY scripts/ax-patches/0002-configured-snapshot-scope.patch /build/snapshot-scope.patch
COPY scripts/ax-patches/0003-strict-backend-stop.patch /build/strict-backend-stop.patch
COPY scripts/ax-patches/0004-native-auth-worker-opt-in.patch /build/native-auth-worker-opt-in.patch
COPY scripts/ax-patches/0005-task-worker-opt-in.patch /build/task-worker-opt-in.patch
COPY scripts/ax-patches/0006-confirm-cancelled-resume.patch /build/confirm-cancelled-resume.patch
COPY scripts/ax-patches/0007-pinned-actor-template.patch /build/pinned-actor-template.patch
COPY scripts/ax-patches/0008-retain-task-on-template-cleanup-failure.patch /build/template-cleanup.patch
COPY scripts/ax-patches/0009-observe-task-backend.patch /build/task-backend-observation.patch
COPY scripts/ax-patches/0010-observe-generated-workspace-template.patch /build/workspace-template-observation.patch
COPY scripts/ax-patches/0011-observe-pinned-stop-coordinates.patch /build/pinned-stop-coordinates.patch
COPY scripts/ax-patches/0012-retire-stopped-borrowed-template-task.patch /build/borrowed-template-retirement.patch
COPY scripts/ax-patches/0013-record-original-task-actor.patch /build/original-task-actor.patch
COPY scripts/ax-patches/0014-stop-original-ordinary-task-backend.patch /build/ordinary-backend-stop.patch
COPY scripts/ax-patches/0015-resume-borrowed-session-on-strict-worker.patch /build/borrowed-session-strict-worker.patch
COPY scripts/ax-patches/0016-retire-pristine-borrowed-session-task.patch /build/borrowed-session-pristine-retirement.patch
COPY scripts/ax-patches/0017-confirm-original-startup-failure.patch /build/confirmed-startup-failure.patch
COPY scripts/substrate-patches/0001-terminate-never-started-actor.patch /build/substrate-cleanup.patch
COPY scripts/substrate-patches/0004-strict-backend-stop.patch /build/substrate-strict.patch
COPY scripts/substrate-patches/0007-data-tag-borrow-fence.patch /build/substrate-borrow-fence.patch
COPY scripts/substrate-patches/0010-stop-golden-prewarm-on-delete.patch /build/substrate-prewarm-delete.patch
COPY scripts/substrate-patches/0008-volume-mount-read-only.patch /build/substrate-read-only.patch
COPY scripts/substrate-patches/0009-pin-actor-template-uid.patch /build/substrate-template-uid.patch
COPY scripts/substrate-patches/0013-strict-stop-worker-capability.patch /build/substrate-worker-capability.patch
COPY scripts/substrate-patches/0014-require-strict-stop-worker-placement.patch /build/substrate-strict-placement.patch
COPY scripts/substrate-patches/0015-fence-paired-worker-bind.patch /build/substrate-paired-worker-bind.patch
COPY scripts/substrate-patches/0016-retire-pristine-pinned-actor.patch /build/substrate-pristine-retirement.patch
COPY substrate-build/substrate-source.tar.gz /build/substrate-source.tar.gz
RUN printf '%s  %s\n' e00705eb7276df62d883524421c7c22e2efc387e87c4748718a4c167afb8be33 /build/substrate-source.tar.gz | sha256sum -c - \
    && mkdir /build/substrate-source \
    && tar -xzf /build/substrate-source.tar.gz --strip-components=1 -C /build/substrate-source \
    && git -C /build/substrate-source apply --check /build/substrate-cleanup.patch \
    && git -C /build/substrate-source apply /build/substrate-cleanup.patch \
    && git -C /build/substrate-source apply --check /build/substrate-strict.patch \
    && git -C /build/substrate-source apply /build/substrate-strict.patch \
    && git -C /build/substrate-source apply /build/substrate-borrow-fence.patch \
    && git -C /build/substrate-source apply /build/substrate-prewarm-delete.patch \
    && git -C /build/substrate-source apply /build/substrate-read-only.patch \
    && git -C /build/substrate-source apply /build/substrate-template-uid.patch \
    && git -C /build/substrate-source apply /build/substrate-worker-capability.patch \
    && git -C /build/substrate-source apply /build/substrate-strict-placement.patch \
    && git -C /build/substrate-source apply /build/substrate-paired-worker-bind.patch \
    && git -C /build/substrate-source apply /build/substrate-pristine-retirement.patch \
    && if [ -f /etc/apt/sources.list.d/debian.sources ]; then \
         sed -i "s|deb.debian.org|${DEBIAN_REPOSITORY_HOST}|g; s|security.debian.org|${DEBIAN_REPOSITORY_HOST}|g" /etc/apt/sources.list.d/debian.sources; \
       fi \
    && timeout --kill-after=15s 300s sh -c 'apt-get update && apt-get install -y --no-install-recommends redis-server' \
    && rm -rf /var/lib/apt/lists/*
RUN go mod init ci-agent.local/ax-control \
    && go get github.com/google/ax/cmd/ax-server@ac2332829f22360ff97b0ba34d94dd0dd782f17e \
              github.com/google/ax/cmd/ax@ac2332829f22360ff97b0ba34d94dd0dd782f17e \
    && cp -a "$(go list -m -f '{{.Dir}}' github.com/google/ax)" /build/ax-source \
    && chmod -R u+w /build/ax-source \
    && git -C /build/ax-source apply --check /build/actor-egress.patch \
    && git -C /build/ax-source apply /build/actor-egress.patch \
    && git -C /build/ax-source apply --check /build/snapshot-scope.patch \
    && git -C /build/ax-source apply /build/snapshot-scope.patch \
    && git -C /build/ax-source apply --check /build/strict-backend-stop.patch \
    && git -C /build/ax-source apply /build/strict-backend-stop.patch \
    && git -C /build/ax-source apply --check /build/native-auth-worker-opt-in.patch \
    && git -C /build/ax-source apply /build/native-auth-worker-opt-in.patch \
    && git -C /build/ax-source apply --check /build/task-worker-opt-in.patch \
    && git -C /build/ax-source apply /build/task-worker-opt-in.patch \
    && git -C /build/ax-source apply --check /build/confirm-cancelled-resume.patch \
    && git -C /build/ax-source apply /build/confirm-cancelled-resume.patch \
    && git -C /build/ax-source apply /build/pinned-actor-template.patch \
    && git -C /build/ax-source apply /build/template-cleanup.patch \
    && git -C /build/ax-source apply /build/task-backend-observation.patch \
    && git -C /build/ax-source apply /build/workspace-template-observation.patch \
    && git -C /build/ax-source apply /build/pinned-stop-coordinates.patch \
    && git -C /build/ax-source apply /build/borrowed-template-retirement.patch \
    && git -C /build/ax-source apply --check /build/original-task-actor.patch \
    && git -C /build/ax-source apply /build/original-task-actor.patch \
    && git -C /build/ax-source apply --check /build/ordinary-backend-stop.patch \
    && git -C /build/ax-source apply /build/ordinary-backend-stop.patch \
    && git -C /build/ax-source apply /build/borrowed-session-strict-worker.patch \
    && git -C /build/ax-source apply /build/borrowed-session-pristine-retirement.patch \
    && git -C /build/ax-source apply /build/confirmed-startup-failure.patch \
    && go mod edit -replace=github.com/google/ax=./ax-source \
    && go mod edit -replace=github.com/agent-substrate/substrate=./substrate-source \
    && go mod download github.com/google/uuid \
    && AX_REQUIRE_STRICT_REDIS_TESTS=1 CGO_ENABLED=1 go test -race github.com/google/ax/pkg/apis/v1alpha1 github.com/google/ax/internal/substrate \
       github.com/google/ax/internal/controller github.com/google/ax/internal/store/memory \
       github.com/google/ax/internal/store/redis github.com/google/ax/internal/server -count=1 \
    && CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} go build -trimpath -ldflags="-s -w" \
       -o /out/ax-server github.com/google/ax/cmd/ax-server \
    && CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} go build -trimpath -ldflags="-s -w" \
       -o /out/ax github.com/google/ax/cmd/ax

FROM ${DISTROLESS_REGISTRY}distroless/static-debian13:latest@sha256:f2ea2709ac8db56323cbd7d014277f32cb572d9ea124b0076f7aafe5980678fe
COPY --from=build /out/ax-server /usr/local/bin/ax-server
COPY --from=build /out/ax /usr/local/bin/ax
USER 65532:65532
ENTRYPOINT ["/usr/local/bin/ax-server"]
