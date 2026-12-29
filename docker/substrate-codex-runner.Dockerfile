ARG GO_IMAGE=docker.io/library/golang:1.27-bookworm
ARG NODE_IMAGE=docker.io/library/node:26-bookworm-slim
FROM ${GO_IMAGE} AS supervisor
WORKDIR /src
COPY docker/substrate-codex-runner/ .
RUN CGO_ENABLED=0 GOTOOLCHAIN=local go build -trimpath -o /out/ci-agent-runner .
RUN CGO_ENABLED=0 GOTOOLCHAIN=local go build -trimpath -o /out/project-run ./project-run
RUN CGO_ENABLED=0 GOTOOLCHAIN=local go build -trimpath -o /out/project-tool-host ./project-tool-host

FROM ${GO_IMAGE} AS glab-download
ARG TARGETARCH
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
  glab_url="https://gitlab.com/gitlab-org/cli/-/releases/v${GLAB_VERSION}/downloads/${glab_asset}"; \
  glab_checksums_url="https://gitlab.com/gitlab-org/cli/-/releases/v${GLAB_VERSION}/downloads/checksums.txt"; \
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
  install -d /out; \
  install -m 0755 "$glab_tmp/bin/glab" /out/glab; \
  rm -rf "$glab_tmp"

FROM ${NODE_IMAGE} AS codex-runtime
ARG NPM_REGISTRY=https://registry.npmjs.org
ARG CODEX_CLI_VERSION
# Codex may only forward allowlisted shell variables. Pin CLI selection at the
# executable boundary so repositories cannot trigger a second pnpm download.
RUN test -n "${CODEX_CLI_VERSION}" \
    && apt-get update \
    && apt-get install -y --no-install-recommends bash ca-certificates git python3 ripgrep \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global --ignore-scripts --no-audit --no-fund \
        --registry "${NPM_REGISTRY}" "@openai/codex@${CODEX_CLI_VERSION}" pnpm@10.33.4 \
    && mv /usr/local/bin/pnpm /usr/local/bin/ci-agent-pnpm \
    && printf '%s\n' '#!/bin/sh' 'export npm_config_manage_package_manager_versions=false' 'exec /usr/local/bin/ci-agent-pnpm "$@"' > /usr/local/bin/pnpm \
    && chmod 0755 /usr/local/bin/pnpm \
    && test "$(pnpm --version)" = 10.33.4 \
    && test "$(codex --version)" = "codex-cli ${CODEX_CLI_VERSION}" \
    && python3 -c 'import pathlib, subprocess' \
    && install -d -o node -g node /workspace
LABEL io.dev-agent.codex-cli.version="${CODEX_CLI_VERSION}"
COPY --from=supervisor /out/ci-agent-runner /usr/local/bin/ci-agent-runner
COPY --from=supervisor /out/project-run /usr/local/bin/project-run
COPY --from=supervisor /out/project-tool-host /usr/local/bin/project-tool-host
COPY --from=glab-download /out/glab /usr/local/lib/ci-agent/glab
COPY --chmod=0755 docker/glab-wrapper.sh /usr/local/bin/glab
COPY docker/third-party/glab.LICENSE /usr/share/licenses/dev-agent/glab.LICENSE
RUN glab --version && git config --system --add safe.directory /workspace
WORKDIR /workspace
ENTRYPOINT ["/usr/local/bin/ci-agent-runner"]

FROM codex-runtime AS substrate-codex-playwright-client
COPY --chmod=0555 docker/substrate-codex-runner/restore-review-store.sh /opt/ci-agent/restore-review-store.sh
COPY --chmod=0755 docker/ci-agent-playwright.mjs /usr/local/bin/ci-agent-playwright

FROM codex-runtime AS substrate-codex
LABEL io.dev-agent.substrate.private-question="v1"
COPY --chmod=0555 packages/runner/src/agents/codex-evidence.mjs docker/substrate-private-question/*.mjs /opt/ci-agent/private-question/
COPY --chmod=0444 docker/substrate-private-question/model-catalog.json /opt/ci-agent/private-question/
RUN test -x /usr/bin/setpriv && test -x /opt/ci-agent/private-question/entrypoint.mjs
