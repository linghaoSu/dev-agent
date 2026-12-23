ARG GO_IMAGE=docker.io/library/golang:1.27-bookworm
ARG NODE_IMAGE=docker.io/library/node:26-bookworm-slim@sha256:6e51a111eda76beb77c2d4ff863d21727f0a4e11239afd06280c4a00b0b68c3a
FROM ${GO_IMAGE} AS supervisor
WORKDIR /src
COPY docker/substrate-codex-runner/ .
RUN CGO_ENABLED=0 GOTOOLCHAIN=local go build -trimpath -o /out/ci-agent-runner .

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
COPY --chmod=0755 docker/substrate-claude-review.mjs /usr/local/bin/ci-agent-claude-review
RUN git config --system --add safe.directory /workspace
WORKDIR /workspace
ENTRYPOINT ["/usr/local/bin/ci-agent-runner", "claude-review"]
