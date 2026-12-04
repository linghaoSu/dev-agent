ARG DOCKERHUB_MIRROR=docker.io/
FROM ${DOCKERHUB_MIRROR}library/node:26-alpine AS builder

ARG ALPINE_REPOSITORY_HOST=dl-cdn.alpinelinux.org
ARG NPM_REGISTRY=https://registry.npmjs.org

ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
ENV COREPACK_NPM_REGISTRY=${NPM_REGISTRY}

RUN sed -i "s|dl-cdn.alpinelinux.org|${ALPINE_REPOSITORY_HOST}|g" /etc/apk/repositories \
  && npm config set registry ${NPM_REGISTRY} \
  && npm install --global --ignore-scripts corepack@0.36.0 \
  && corepack enable

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json tsconfig.base.json ./
COPY apps/web/package.json apps/web/package.json
COPY packages/gitlab/package.json packages/gitlab/package.json
COPY packages/runner/package.json packages/runner/package.json
COPY packages/shared/package.json packages/shared/package.json

RUN pnpm config set registry ${NPM_REGISTRY} \
  && pnpm install --frozen-lockfile

COPY apps/web apps/web
COPY packages packages

# Read-only build provenance (系统设置 · 版本信息): vite.config inlines it as __CI_AGENT_BUILD_SHA__.
# Declared just before the build, whose layer reruns on every commit anyway.
ARG BUILD_SHA=
RUN pnpm --filter @ci-agent/web build

# CLI downloads (/cli/): cli/dist from build:cli (CI artifact) or a local
# `sh cli/build.sh`. Copied after the web build so a new CLI build never
# invalidates the cached vite layer. cli/dist/VERSION exists only after a
# complete build (cli/build.sh writes it last); without it the image ships no
# /cli/ files, and an absent /cli/VERSION is the signal for the console not to
# offer an install command. CI passes REQUIRE_CLI=1, so a CI image can never
# silently lose the CLI.
ARG REQUIRE_CLI=0
COPY cli cli
RUN mkdir -p /app/cli-public \
  && if [ -f cli/dist/VERSION ]; then \
       version="$(head -n 1 cli/dist/VERSION)" \
       && test -f "cli/dist/releases/$version/SHA256SUMS" \
       && mkdir -p /app/cli-public/releases \
       && cp cli/dist/VERSION cli/dist/install.sh /app/cli-public/ \
       && cp -R "cli/dist/releases/$version" "/app/cli-public/releases/$version" \
       && chmod -R a+rX /app/cli-public; \
     elif [ "$REQUIRE_CLI" = 1 ]; then \
       echo "cli/dist/VERSION is missing: build:cli artifacts did not reach this build" >&2; exit 1; \
     fi

FROM ${DOCKERHUB_MIRROR}library/nginx:1.27-alpine

COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /app/apps/web/dist /usr/share/nginx/html
COPY --from=builder /app/cli-public /usr/share/nginx/html/cli

EXPOSE 80
