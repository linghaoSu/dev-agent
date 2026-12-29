ARG DOCKERHUB_MIRROR=docker.io/
FROM ${DOCKERHUB_MIRROR}library/golang:1.27-bookworm AS project-tool-host
WORKDIR /src
COPY docker/substrate-codex-runner/go.mod ./
COPY docker/substrate-codex-runner/internal/toolpath/ ./internal/toolpath/
COPY docker/substrate-codex-runner/project-tool-host/ ./project-tool-host/
RUN CGO_ENABLED=0 GOTOOLCHAIN=local go build -trimpath -o /out/project-tool-host ./project-tool-host

FROM ${DOCKERHUB_MIRROR}library/node:26-alpine

ARG ALPINE_REPOSITORY_HOST=dl-cdn.alpinelinux.org
ARG NPM_REGISTRY=https://registry.npmjs.org
# Prisma engines otherwise come from binaries.prisma.sh, the one unmirrored
# egress in this build; keep it on the same npmmirror host as everything else.
ARG PRISMA_ENGINES_MIRROR=https://binaries.prisma.sh

ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
ENV COREPACK_NPM_REGISTRY=${NPM_REGISTRY}
ENV PRISMA_ENGINES_MIRROR=${PRISMA_ENGINES_MIRROR}
ENV CHECKPOINT_DISABLE=1
ENV NODE_ENV=production

RUN sed -i "s|dl-cdn.alpinelinux.org|${ALPINE_REPOSITORY_HOST}|g" /etc/apk/repositories \
  && apk add --no-cache bash ca-certificates curl docker-cli gcompat git libgcc libstdc++ openssh-client \
  && npm config set registry ${NPM_REGISTRY} \
  && npm install --global --ignore-scripts corepack@0.36.0 \
  && corepack enable

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json tsconfig.base.json ./
COPY apps/server/package.json apps/server/package.json
COPY packages/gitlab/package.json packages/gitlab/package.json
COPY packages/runner/package.json packages/runner/package.json
COPY packages/shared/package.json packages/shared/package.json
COPY scripts/with-network-timeout.sh scripts/with-network-timeout.sh

# The engine download happens in @prisma/engines' postinstall, here — not in the
# `prisma:generate` below, which is where the log stops and where the obvious
# fix would go. build:server's `retry: max: 2` does not cover this: it is
# `when: script_failure`, and a job killed by its own timeout is a separate
# GitLab failure reason, so an unbounded stall is never retried at all.
RUN pnpm config set registry ${NPM_REGISTRY} \
  && sh scripts/with-network-timeout.sh 300 pnpm install --frozen-lockfile --prod

COPY apps/server apps/server
COPY packages packages
COPY --from=project-tool-host /out/project-tool-host /usr/local/bin/project-tool-host
COPY docker/codex-controlled-environment.mjs docker/codex-controlled-environment.d.mts docker/codex-controlled-quiescence.mjs docker/codex-controlled-quiescence.d.mts /app/docker/
COPY docker/substrate-review/browser-screenshot.mjs docker/substrate-review/browser-screenshot.d.mts docker/substrate-review/browser-resources.mjs docker/substrate-review/browser-resources.d.mts /app/docker/substrate-review/
COPY docker/substrate-review/project-tool-socket.ts /app/docker/substrate-review/

RUN pnpm --filter @ci-agent/server prisma:generate

# Read-only build provenance for 系统设置 · 版本信息 (consolidation-plan-2026-11 exception, 内核 · 设置).
# The last layer, so a new commit invalidates nothing above it; a file rather than ENV, so
# nothing can override it at runtime. Absent outside CI builds: the console then shows no row.
ARG BUILD_SHA=
ARG BUILD_TIME=
RUN if [ -n "$BUILD_SHA" ]; then \
      printf '{"sha":"%s","builtAt":"%s"}\n' "$BUILD_SHA" "$BUILD_TIME" > /app/build-info.json; \
    fi

EXPOSE 8787

# Keep /app for operator commands. Run the server itself as PID 1 so TERM reaches its lease drain.
CMD ["sh", "-c", "cd /app/apps/server && export PATH=/app/apps/server/node_modules/.bin:/app/node_modules/.bin:$PATH && exec node --import tsx src/index.ts"]
