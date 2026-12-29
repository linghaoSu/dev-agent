ARG GO_IMAGE=docker.io/library/golang:1.27-bookworm
ARG NODE_IMAGE=docker.io/library/node:26-bookworm-slim@sha256:6e51a111eda76beb77c2d4ff863d21727f0a4e11239afd06280c4a00b0b68c3a
FROM ${GO_IMAGE} AS supervisor
WORKDIR /src
COPY docker/substrate-codex-runner/ .
RUN CGO_ENABLED=0 GOTOOLCHAIN=local go build -trimpath -o /out/ci-agent-runner .
RUN CGO_ENABLED=0 GOTOOLCHAIN=local go build -trimpath -o /out/project-run ./project-run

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

FROM ${NODE_IMAGE}
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git ripgrep \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/ci-agent/claude
COPY docker/agent-addons/package.json docker/agent-addons/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
    && ln -s /opt/ci-agent/claude/node_modules/.bin/claude /usr/local/bin/claude \
    && claude --version | grep -F '2.1.336' \
    && install -d -o node -g node /workspace
LABEL io.dev-agent.claude-cli.version="2.1.336"
COPY --from=supervisor /out/ci-agent-runner /usr/local/bin/ci-agent-runner
COPY --from=supervisor /out/project-run /usr/local/bin/project-run
COPY --from=glab-download /out/glab /usr/local/lib/ci-agent/glab
COPY --chmod=0755 docker/glab-wrapper.sh /usr/local/bin/glab
COPY docker/third-party/glab.LICENSE /usr/share/licenses/dev-agent/glab.LICENSE
COPY --chmod=0755 docker/substrate-claude-review.mjs /usr/local/bin/ci-agent-claude-review
RUN glab --version && git config --system --add safe.directory /workspace
WORKDIR /workspace
ENTRYPOINT ["/usr/local/bin/ci-agent-runner", "claude-review"]
