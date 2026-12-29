# Review view hover types for Go (docs/design/review-view-design.md §18.8.11):
# ci-agent-goindex is built and tested here; the runner stage takes the Go
# toolchain, the binary, and its source with vendor/ so that the server can
# rebuild it offline with a newer toolchain a repository asks for.
ARG DOCKERHUB_MIRROR=docker.io/
ARG GO_IMAGE=${DOCKERHUB_MIRROR}library/golang:1.27-bookworm
FROM ${GO_IMAGE} AS goindex
ARG GOPROXY=https://proxy.golang.org,direct
ENV GOPROXY=${GOPROXY} GOTOOLCHAIN=local CGO_ENABLED=0 GOFLAGS=-modcacherw
WORKDIR /src
COPY docker/ci-agent-goindex/go.mod docker/ci-agent-goindex/go.sum ./
RUN go mod download
COPY docker/ci-agent-goindex/ ./
RUN go vet ./... \
  && go test ./... \
  && go mod vendor \
  && go build -trimpath -mod=vendor -o /out/ci-agent-goindex . \
  && /out/ci-agent-goindex version
COPY docker/substrate-codex-runner/go.mod /project-tools/go.mod
COPY docker/substrate-codex-runner/internal/toolpath/ /project-tools/internal/toolpath/
COPY docker/substrate-codex-runner/project-run/ /project-tools/project-run/
RUN cd /project-tools && go build -trimpath -o /out/project-run ./project-run

# Build the pinned browser files independently of the daily Debian package refresh.
FROM ${DOCKERHUB_MIRROR}library/node:26-bookworm-slim AS playwright-package
ARG NPM_REGISTRY=https://registry.npmjs.org
COPY docker/playwright-runtime/package.json docker/playwright-runtime/package-lock.json /opt/ci-agent/playwright/
RUN set -eu; \
  cache="$(mktemp -d)"; \
  trap 'rm -rf "$cache"' EXIT; \
  npm_config_registry="$NPM_REGISTRY" npm ci --prefix /opt/ci-agent/playwright --omit=dev --ignore-scripts --no-audit --no-fund --cache "$cache"

FROM playwright-package AS playwright-browser
# Validate host dependencies in the final offline browser smoke. The download
# stage only installs the browser and normalizes extraction timestamps.
RUN PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS=1 PLAYWRIGHT_BROWSERS_PATH=/opt/ci-agent/playwright/browsers \
  node /opt/ci-agent/playwright/node_modules/playwright-core/cli.js install --no-shell --no-progress chromium \
  && find /opt/ci-agent/playwright/browsers -exec touch -h -d @0 {} + \
  && touch -d @0 /opt/ci-agent/playwright

FROM playwright-browser AS runner-base

# Each ARG is declared right before the first step that uses it. An ARG's value
# is part of the cache key of every RUN after its declaration, so declaring the
# floating npm CLI versions up here re-ran every download below whenever an
# agent CLI release was resolved.
ARG DEBIAN_REPOSITORY_HOST=deb.debian.org
ARG NPM_REGISTRY=https://registry.npmjs.org
# GitHub Dev releases refresh the package-install layers each UTC day.
ARG RUNNER_RELEASE_CACHE_DAY=
ARG TARGETARCH

ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
ENV COREPACK_NPM_REGISTRY=${NPM_REGISTRY}
ENV CODEGRAPH_TELEMETRY=0
ENV NODE_ENV=production

# legacy-skill-pack ships stdlib-only Python helpers (design-to-code, i18n-translator)
# invoked as `python3 <script>.py`, so the interpreter is part of the runner
# contract — no pip, venv, or build toolchain. Debian has no `python` alias, so
# a missing interpreter surfaces inside a skill as a bare "not found" that reads
# like a skill bug; the import check below fails the build instead.
RUN set -eux; \
  if [ -f /etc/apt/sources.list.d/debian.sources ]; then \
    sed -i "s|deb.debian.org|${DEBIAN_REPOSITORY_HOST}|g; s|security.debian.org|${DEBIAN_REPOSITORY_HOST}|g" /etc/apt/sources.list.d/debian.sources; \
  fi; \
  apt-get update; \
  apt-get install -y --no-install-recommends bash ca-certificates curl git jq musl openssh-client procps python3 ripgrep util-linux; \
  rm -rf /var/lib/apt/lists/*; \
  update-ca-certificates; \
  python3 -c 'import argparse, json, pathlib, unittest, zipfile'; \
  ps -p "$$" -o stat= -o lstart= > /dev/null; \
  npm config set registry ${NPM_REGISTRY}; \
  npm install --global --ignore-scripts corepack@0.36.0; \
  corepack enable; \
  corepack prepare pnpm@10.33.4 --activate

FROM runner-base AS playwright-dependencies
RUN node /opt/ci-agent/playwright/node_modules/playwright-core/cli.js install-deps chromium \
  && rm -rf /var/lib/apt/lists/*
LABEL io.dev-agent.playwright.version="1.65.2" \
  io.dev-agent.playwright.chromium.version="159.0.8154.6"

FROM playwright-dependencies AS playwright-runtime
COPY docker/playwright-browser-session.mjs docker/playwright-task-supervisor.mjs docker/playwright-task-owner.mjs /opt/ci-agent/
COPY docker/substrate-review/browser-resources.mjs /opt/ci-agent/substrate-review/
COPY --chmod=0755 docker/ci-agent-playwright.mjs /usr/local/bin/ci-agent-playwright
RUN --network=none --mount=type=bind,source=docker/playwright-runtime/smoke.mjs,target=/tmp/playwright-smoke.mjs \
  node /tmp/playwright-smoke.mjs

FROM playwright-runtime AS substrate-playwright
COPY docker/substrate-playwright-ip.mjs docker/substrate-playwright-api.mjs docker/substrate-playwright-owner.mjs docker/substrate-playwright-preview.mjs /opt/ci-agent/
COPY docker/substrate-review/review-cache-gate.mjs docker/substrate-playwright-start.sh /opt/ci-agent/
ENTRYPOINT ["/bin/bash", "/opt/ci-agent/substrate-playwright-start.sh"]

FROM playwright-dependencies AS runner

# Native builds require make and a C++ compiler.
RUN apt-get update \
    && apt-get install -y --no-install-recommends make g++ \
    && rm -rf /var/lib/apt/lists/*
# Preheat both pnpm releases for the controlled task environment.
RUN set -eu; \
    export COREPACK_HOME=/opt/ci-agent/corepack; \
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

# Review view hover types (docs/design/review-view-design.md §18.8): the
# extractor prefers the repository's own `typescript`, the way an IDE uses the
# workspace version; this one is the fallback for repos without it (~23 MB).
ARG HOVER_TYPESCRIPT_VERSION=5.9.3
RUN npm install --prefix /opt/ci-agent-hover --no-audit --no-fund --omit=dev typescript@${HOVER_TYPESCRIPT_VERSION} \
  && node -e "const ts = require('/opt/ci-agent-hover/node_modules/typescript'); if (ts.version !== process.argv[1]) process.exit(1)" "${HOVER_TYPESCRIPT_VERSION}"

# The Go toolchain for ci-agent-goindex (§18.8.11, ~250 MB). It stays off PATH:
# only the hover containers the server starts put /usr/local/go/bin on it, so
# agents see the same environment as before.
COPY --from=goindex /usr/local/go /usr/local/go

# GitLab release downloads may be slow from some runners. An optional
# download proxy (it carries credentials) is mounted as a BuildKit secret and
# exported as ALL_PROXY for these steps only, so it never lands in a build arg,
# the image history, or a cache key. Both archives are checksum/path verified.
ARG GLAB_VERSION=1.105.0
RUN --mount=type=secret,id=download_proxy \
  set -eux; \
  set +x; \
  if [ -s /run/secrets/download_proxy ]; then \
    echo "Downloading through the configured proxy"; \
    export ALL_PROXY="$(cat /run/secrets/download_proxy)"; \
  fi; \
  set -x; \
  case "${TARGETARCH:-$(uname -m)}" in \
    amd64|x86_64) glab_arch="amd64" ;; \
    arm64|aarch64) glab_arch="arm64" ;; \
    *) echo "Unsupported architecture for glab: ${TARGETARCH:-$(uname -m)}" >&2; exit 1 ;; \
  esac; \
  glab_asset="glab_${GLAB_VERSION}_linux_${glab_arch}.tar.gz"; \
  glab_origin_url="https://gitlab.com/gitlab-org/cli/-/releases/v${GLAB_VERSION}/downloads/${glab_asset}"; \
  glab_checksums_origin_url="https://gitlab.com/gitlab-org/cli/-/releases/v${GLAB_VERSION}/downloads/checksums.txt"; \
  glab_url="$glab_origin_url"; \
  glab_checksums_url="$glab_checksums_origin_url"; \
  glab_tmp="$(mktemp -d)"; \
  curl --http1.1 --fail --location --show-error --silent \
    --connect-timeout 20 --max-time 600 --speed-time 120 --speed-limit 1024 \
    --retry 5 --retry-all-errors --retry-delay 5 --retry-max-time 900 \
    --output "$glab_tmp/$glab_asset" "$glab_url"; \
  curl --http1.1 --fail --location --show-error --silent \
    --connect-timeout 20 --max-time 60 \
    --retry 5 --retry-all-errors --retry-delay 5 --retry-max-time 180 \
    --output "$glab_tmp/checksums.txt" "$glab_checksums_url"; \
  (cd "$glab_tmp" && grep "[[:space:]]${glab_asset}\$" checksums.txt | sha256sum -c -); \
  if tar -tzf "$glab_tmp/$glab_asset" | grep -qE '^/|(^|/)\.\.(/|$)'; then \
    echo "glab archive contains unsafe paths" >&2; \
    exit 1; \
  fi; \
  tar -xzf "$glab_tmp/$glab_asset" -C "$glab_tmp" bin/glab; \
  install -d /usr/local/lib/ci-agent; \
  install -m 0755 "$glab_tmp/bin/glab" /usr/local/lib/ci-agent/glab; \
  rm -rf "$glab_tmp"
COPY --chmod=0755 docker/glab-wrapper.sh /usr/local/bin/glab
RUN glab --version

ARG RTK_VERSION=v0.42.4
ARG GITHUB_RELEASE_PROXY_URL=
RUN set -eux; \
  case "${TARGETARCH:-$(uname -m)}" in \
    amd64|x86_64) rtk_asset="rtk-x86_64-unknown-linux-musl.tar.gz" ;; \
    arm64|aarch64) rtk_asset="rtk-aarch64-unknown-linux-gnu.tar.gz" ;; \
    *) echo "Unsupported architecture for RTK: ${TARGETARCH:-$(uname -m)}" >&2; exit 1 ;; \
  esac; \
  rtk_origin_url="https://github.com/rtk-ai/rtk/releases/download/${RTK_VERSION}/${rtk_asset}"; \
  rtk_checksums_origin_url="https://github.com/rtk-ai/rtk/releases/download/${RTK_VERSION}/checksums.txt"; \
  if [ -n "${GITHUB_RELEASE_PROXY_URL}" ]; then \
    rtk_url="${GITHUB_RELEASE_PROXY_URL%/}/${rtk_origin_url}"; \
    rtk_checksums_url="${GITHUB_RELEASE_PROXY_URL%/}/${rtk_checksums_origin_url}"; \
  else \
    rtk_url="$rtk_origin_url"; \
    rtk_checksums_url="$rtk_checksums_origin_url"; \
  fi; \
  rtk_tmp="$(mktemp -d)"; \
  curl --http1.1 --fail --location --show-error --silent \
    --connect-timeout 20 --max-time 600 --speed-time 120 --speed-limit 1024 \
    --retry 5 --retry-all-errors --retry-delay 5 --retry-max-time 900 \
    --output "$rtk_tmp/$rtk_asset" "$rtk_url"; \
  curl --http1.1 --fail --location --show-error --silent \
    --connect-timeout 20 --max-time 60 \
    --retry 5 --retry-all-errors --retry-delay 5 --retry-max-time 180 \
    --output "$rtk_tmp/checksums.txt" "$rtk_checksums_url"; \
  (cd "$rtk_tmp" && grep "[[:space:]]${rtk_asset}\$" checksums.txt | sha256sum -c -); \
  if tar -tzf "$rtk_tmp/$rtk_asset" | grep -qE '^/|(^|/)\.\.(/|$)'; then \
    echo "RTK archive contains unsafe paths" >&2; \
    exit 1; \
  fi; \
  tar -xzf "$rtk_tmp/$rtk_asset" -C "$rtk_tmp"; \
  install -m 0755 "$rtk_tmp/rtk" /usr/local/bin/rtk; \
  rm -rf "$rtk_tmp"; \
  rtk --version

ARG CODEX_CLI_VERSION
ARG OPENCODE_CLI_VERSION=latest
ARG CODEGRAPH_VERSION=1.6.1
RUN test -n "${CODEX_CLI_VERSION}" \
  && pnpm config set registry ${NPM_REGISTRY} \
  # OpenCode ships the CLI as a per-platform optional
  # dependency and link it into place from a postinstall script, which pnpm 10
  # blocks unless the package is allow-listed. The scripts only hardlink/copy
  # a file that pnpm already downloaded.
  && pnpm add -g \
    --allow-build=opencode-ai \
    @openai/codex@${CODEX_CLI_VERSION} \
    opencode-ai@${OPENCODE_CLI_VERSION} \
    @colbymchenry/codegraph@${CODEGRAPH_VERSION} \
  && command -v codex \
  && command -v opencode \
  && command -v codegraph \
  && printf '%s\n' '#!/bin/sh' 'exec /pnpm/codex "$@"' > /usr/local/bin/codex \
  && printf '%s\n' '#!/bin/sh' 'exec /pnpm/opencode "$@"' > /usr/local/bin/opencode \
  && printf '%s\n' '#!/bin/sh' 'exec /pnpm/codegraph "$@"' > /usr/local/bin/codegraph \
  && chmod +x /usr/local/bin/codex /usr/local/bin/opencode /usr/local/bin/codegraph \
  && test "$(/usr/local/bin/codex --version)" = "codex-cli ${CODEX_CLI_VERSION}" \
  && /usr/local/bin/opencode --version \
  && /usr/local/bin/codegraph version \
  && rm -rf /root/.codex /root/.claude /root/.claude.json /root/.config/opencode /root/.local/share/opencode /root/.cache/opencode

# The runner is rebuilt to pick up CLI upgrades; in-container self-update would
# race the pinned version labels below and needs writable global node_modules.
ENV DISABLE_AUTOUPDATER=1
ENV OPENCODE_DISABLE_AUTOUPDATE=1
# The container runs as root, and Claude Code refuses --dangerously-skip-permissions
# under root unless it is told it is inside a sandbox. Every runner invocation is
# a throwaway container, which is exactly that.
ENV IS_SANDBOX=1

WORKDIR /work

COPY docker/third-party/codex.LICENSE docker/third-party/opencode.LICENSE docker/third-party/codegraph.LICENSE docker/third-party/rtk.LICENSE docker/third-party/glab.LICENSE /usr/share/licenses/dev-agent/
COPY docker/runner-entrypoint.sh /usr/local/bin/ci-agent-runner-entrypoint
COPY docker/ax-native-codegraph-config.mjs /opt/ci-agent/
COPY docker/docker-session-pty.py /opt/ci-agent/docker-session-pty.py
RUN npm install --prefix /opt/ci-agent --ignore-scripts --no-audit --no-fund --no-save ws@8.20.1
COPY docker/docker-native-codex-supervisor.mjs docker/docker-native-codex-observation.mjs /opt/ci-agent/
LABEL io.dev-agent.native-codex-peer="2"
LABEL io.dev-agent.terminal-pty="1"
COPY docker/private-evidence-responses.mjs /opt/ci-agent/private-evidence-responses.mjs
COPY docker/codex-responses-loopback.mjs /opt/ci-agent/codex-responses-loopback.mjs
COPY docker/private-question-native.mjs /opt/ci-agent/private-question-native.mjs
LABEL io.dev-agent.private-question.responses="1" io.dev-agent.private-question.reads="1"
COPY --from=playwright-runtime /opt/ci-agent/playwright-browser-session.mjs /opt/ci-agent/playwright-task-supervisor.mjs /opt/ci-agent/playwright-task-owner.mjs /opt/ci-agent/
COPY --from=playwright-runtime /usr/local/bin/ci-agent-playwright /usr/local/bin/ci-agent-playwright
COPY --from=playwright-runtime /opt/ci-agent/substrate-review/browser-resources.mjs /opt/ci-agent/substrate-review/
COPY docker/ci-agent-hover-ts.mjs /usr/local/lib/ci-agent/ci-agent-hover-ts.mjs
# §18.5 code index: imports the hover extractor next to it (same project discovery and Volar wiring).
COPY docker/ci-agent-code-index.mjs /usr/local/lib/ci-agent/ci-agent-code-index.mjs
COPY --from=goindex /out/ci-agent-goindex /usr/local/bin/ci-agent-goindex
COPY --from=goindex /out/project-run /usr/local/bin/project-run
COPY --from=goindex /src /usr/local/lib/ci-agent/goindex-src
RUN chmod +x /usr/local/bin/ci-agent-runner-entrypoint \
  && ci-agent-goindex version \
  && /usr/local/go/bin/go version

# Controlled Codex runtime assets used by the Docker driver.
# Kept after every package/CLI layer so editing these files only redoes the
# last few cheap layers.
COPY docker/codex-controlled-bridge.mjs docker/codex-controlled-quiescence.mjs docker/codex-controlled-environment.mjs docker/ax-execute.mjs docker/codex-controlled-image-pins.mjs /opt/ci-agent/
COPY docker/ax-socks-proxy.mjs docker/ax-session-history.mjs /opt/ci-agent/
# Writes /opt/ci-agent/codex-controlled-image-pins.json: sha256 of the Codex
# native binary (and its code-mode host), node, and the four helper modules
# above, computed from the files actually in this image. Nothing to update by
# hand when a pinned file changes: the manifest is regenerated on every build.
# It fails (`controlled_image_pins_failed: <code>`) only when a file is missing
# or malformed, e.g. a new @openai/codex release moved its native binary.
# By default such a failure warns and leaves the manifest out: the controlled
# runtime refuses an image without one, while ordinary tasks are unaffected.
# Set CONTROLLED_IMAGE_PINS_REQUIRED=1 once the controlled runtime is wired in.
ARG CONTROLLED_IMAGE_PINS_REQUIRED=0
RUN node /opt/ci-agent/codex-controlled-image-pins.mjs --backend docker \
  || { test "${CONTROLLED_IMAGE_PINS_REQUIRED}" != "1" \
    && echo "warning: controlled Codex image pins not generated; the controlled runtime will refuse this image" >&2; }

# Labels go last: they reference every version ARG, and metadata-only steps at
# the end cost nothing to redo.
LABEL io.dev-agent.codex-cli.version="${CODEX_CLI_VERSION}" \
  io.dev-agent.codex-cli.registry="${NPM_REGISTRY}" \
  io.dev-agent.opencode-cli.version="${OPENCODE_CLI_VERSION}" \
  io.dev-agent.codegraph.version="${CODEGRAPH_VERSION}" \
  io.dev-agent.runner.proxy-token-file="1"

ENTRYPOINT ["/usr/local/bin/ci-agent-runner-entrypoint"]
CMD ["sleep", "infinity"]
