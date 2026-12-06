# Build separately from the Compose runner. The final stage extends its CLI
# image; guest-smoke deliberately contains only Node and the real AX guest.
ARG DOCKERHUB_MIRROR=docker.io/
ARG AX_AGENT_IMAGE=ci-agent-runner:latest

FROM --platform=$BUILDPLATFORM ${DOCKERHUB_MIRROR}library/golang:1.27.1-bookworm AS ax-build
ARG TARGETOS
ARG TARGETARCH
ARG GOPROXY=https://proxy.golang.org,direct
WORKDIR /build
COPY docker/ax-guest-image-read.patch docker/ax-guest-image-read_linux.go docker/ax-guest-image-read_linux_test.go /guest-patch/
# Share strict Task decoding with the control plane, without its controller patches.
COPY scripts/ax-patches/0003-strict-backend-stop.patch scripts/ax-patches/0005-task-worker-opt-in.patch /api-patch/
RUN go mod init ci-agent.local/ax-runner \
    && go get github.com/google/ax/cmd/ax-task-runner@ac2332829f22360ff97b0ba34d94dd0dd782f17e \
    && cp -a "$(go list -m -f '{{.Dir}}' github.com/google/ax)" /build/ax-source \
    && chmod -R u+w /build/ax-source \
    && git -C /build/ax-source apply --whitespace=error --include='pkg/apis/v1alpha1/*' --check /api-patch/0003-strict-backend-stop.patch \
    && git -C /build/ax-source apply --whitespace=error --include='pkg/apis/v1alpha1/*' /api-patch/0003-strict-backend-stop.patch \
    && git -C /build/ax-source apply --whitespace=error --include='pkg/apis/v1alpha1/*' --check /api-patch/0005-task-worker-opt-in.patch \
    && git -C /build/ax-source apply --whitespace=error --include='pkg/apis/v1alpha1/*' /api-patch/0005-task-worker-opt-in.patch \
    && go mod edit -replace=github.com/google/ax=/build/ax-source \
    && go mod edit -require=github.com/google/uuid@v1.6.0 \
    && go mod download github.com/google/uuid \
    && test -f /build/ax-source/pkg/apis/v1alpha1/task_worker_opt_in_test.go \
    && go test github.com/google/ax/pkg/apis/v1alpha1 -count=1 \
    && test "$(go list -m -f '{{.Version}}' github.com/agent-substrate/env)" = v0.0.11-0.20260912052224-4468a200b170 \
    && cp -a "$(go list -m -f '{{.Dir}}' github.com/agent-substrate/env)" /build/guest-env \
    && chmod -R u+w /build/guest-env \
    && printf '%s  %s\n' 14886390c8a16ac150fc7233d95150d0d31d87b8ccede5b5c8bbbcaf1ec2a0a7 /build/guest-env/guest/filesystem/service.go | sha256sum -c - \
    && git -C /build/guest-env apply --check /guest-patch/ax-guest-image-read.patch \
    && git -C /build/guest-env apply /guest-patch/ax-guest-image-read.patch \
    && cp /guest-patch/ax-guest-image-read_linux*.go /build/guest-env/guest/filesystem/ \
    && go mod edit -replace=github.com/agent-substrate/env=/build/guest-env \
    && (cd /build/guest-env && go test ./guest/filesystem) \
    && CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} go build -trimpath -ldflags="-s -w" \
       -o /out/ax-task-runner github.com/google/ax/cmd/ax-task-runner

FROM ${DOCKERHUB_MIRROR}library/node:26-bookworm-slim AS node26

FROM --platform=$BUILDPLATFORM ${DOCKERHUB_MIRROR}library/node:26-bookworm-slim AS workspace-build
WORKDIR /build
COPY apps/server/src ./apps/server/src
# Same esbuild version as tsx in pnpm-lock.yaml; compiler stays out of the final image.
RUN npm install --prefix /build-tools --no-audit --no-fund esbuild@0.28.0 \
    && /build-tools/node_modules/.bin/esbuild apps/server/src/runtime/ax/workspace/ax-workspace-command.ts \
       --bundle --platform=node --target=node26 --format=esm --outfile=/out/ax-workspace.mjs

FROM node26 AS guest-smoke
COPY --from=ax-build /out/ax-task-runner /usr/local/bin/ax-task-runner
COPY docker/ax-execute.mjs docker/ax-socks-proxy.mjs docker/ax-session-history.mjs docker/ax-browser-screenshot.mjs /opt/ci-agent/
COPY docker/codex-controlled-bridge.mjs docker/codex-controlled-quiescence.mjs docker/codex-controlled-environment.mjs /opt/ci-agent/
WORKDIR /workspace
ENTRYPOINT ["/usr/local/bin/ax-task-runner"]
CMD []

FROM ${AX_AGENT_IMAGE} AS ax-runner
# Refresh Dev system package installs once per UTC day.
ARG AX_RUNNER_RELEASE_CACHE_DAY=
# Coding tasks need development dependencies and React test support.
ENV NODE_ENV=development
COPY --from=node26 /usr/local/bin/node /usr/local/bin/node
COPY --from=node26 /usr/local/include/node/ /opt/ci-agent/node-gyp-headers/include/node/
RUN apt-get update \
    && apt-get install -y --no-install-recommends make g++ \
    && rm -rf /var/lib/apt/lists/*
# Native executions use private HOME directories; keep package-manager downloads
# in a non-credential image cache and retain the Compose runner's default version.
ENV COREPACK_HOME=/opt/ci-agent/corepack
RUN set -eu; \
    corepack prepare pnpm@10.33.2; \
    corepack prepare pnpm@10.33.4 --activate; \
    smoke_dir="$(mktemp -d)"; \
    trap 'rm -rf "$smoke_dir"' EXIT; \
    mkdir -p "$smoke_dir/home" "$smoke_dir/project"; \
    printf '{"packageManager":"pnpm@10.33.2"}\n' > "$smoke_dir/project/package.json"; \
    cd "$smoke_dir/project"; \
    test "$(env HOME="$smoke_dir/home" COREPACK_ENABLE_NETWORK=0 corepack pnpm --version)" = 10.33.2; \
    cd "$smoke_dir"; \
    test "$(env HOME="$smoke_dir/home" COREPACK_ENABLE_NETWORK=0 corepack pnpm --version)" = 10.33.4
# Cache format is supplied by the two actual preheated pnpm distributions. Keep
# headers paired with the same Node stage; never mask custom headers with ENV.
RUN node -e 'const fs=require("node:fs"),path=require("node:path"); \
    const root="/opt/ci-agent/node-gyp-headers",include=path.join(root,"include/node"); \
    for(const file of ["node.h","node_version.h","config.gypi","common.gypi","v8.h","uv.h"]) if(!fs.statSync(path.join(include,file)).isFile()) throw Error("Missing Node header: "+file); \
    const h=fs.readFileSync(path.join(include,"node_version.h"),"utf8"); \
    const version=["MAJOR","MINOR","PATCH"].map(part=>{const m=h.match(new RegExp("^#define NODE_"+part+"_VERSION\\s+(\\d+)","m"));if(!m)throw Error("Invalid Node header version");return m[1];}).join("."); \
    if(version!==process.versions.node)throw Error("Node binary/header version mismatch"); \
    for(const version of ["10.33.2","10.33.4"]){const gyp=JSON.parse(fs.readFileSync(path.join(process.env.COREPACK_HOME,"v1/pnpm",version,"dist/node_modules/node-gyp/package.json"),"utf8"));if(gyp.version!=="11.5.0"||gyp.installVersion!==11)throw Error("Unsupported pnpm node-gyp cache format: "+version);} \
    fs.writeFileSync(path.join(root,"installVersion"),"11\n");' \
    && command -v python3 && command -v make && command -v g++
COPY --from=ax-build /out/ax-task-runner /usr/local/bin/ax-task-runner
COPY docker/ax-execute.mjs docker/ax-socks-proxy.mjs docker/ax-session-history.mjs docker/ax-browser-screenshot.mjs /opt/ci-agent/
COPY docker/codex-controlled-bridge.mjs docker/codex-controlled-quiescence.mjs docker/codex-controlled-environment.mjs docker/codex-controlled-image-pins.mjs /opt/ci-agent/
COPY docker/ax-session-pty.mjs /opt/ci-agent/
COPY docker/runner-entrypoint.sh /opt/ci-agent/ax-native-codegraph-install
COPY docker/ax-native-codegraph-config.mjs /opt/ci-agent/ax-native-codegraph-config.mjs
COPY --from=workspace-build /out/ax-workspace.mjs /opt/ci-agent/ax-workspace.mjs
RUN node --version && command -v codex && command -v opencode
# Recompute after the AX image replaces Node and installs the actual Guest;
# never inherit the Compose runner's content identity as an AX baseline.
RUN node /opt/ci-agent/codex-controlled-image-pins.mjs --backend ax
WORKDIR /workspace
ENTRYPOINT ["/usr/local/bin/ax-task-runner"]
CMD []
