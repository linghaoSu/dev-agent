ARG GO_IMAGE=docker.io/library/golang:1.27-bookworm
ARG NODE_IMAGE=docker.io/library/node:26-bookworm-slim
FROM ${GO_IMAGE} AS supervisor
WORKDIR /src
COPY docker/substrate-codex-runner/ .
RUN CGO_ENABLED=0 GOTOOLCHAIN=local go build -trimpath -o /out/ci-agent-runner .

FROM ${NODE_IMAGE} AS codex-runtime
ARG NPM_REGISTRY=https://registry.npmjs.org
ARG CODEX_CLI_VERSION=0.174.0
# Codex may only forward allowlisted shell variables. Pin CLI selection at the
# executable boundary so repositories cannot trigger a second pnpm download.
RUN apt-get update \
    && apt-get install -y --no-install-recommends bash ca-certificates git python3 ripgrep \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global --ignore-scripts --no-audit --no-fund \
        --registry "${NPM_REGISTRY}" "@openai/codex@${CODEX_CLI_VERSION}" pnpm@10.33.4 \
    && mv /usr/local/bin/pnpm /usr/local/bin/ci-agent-pnpm \
    && printf '%s\n' '#!/bin/sh' 'export npm_config_manage_package_manager_versions=false' 'exec /usr/local/bin/ci-agent-pnpm "$@"' > /usr/local/bin/pnpm \
    && chmod 0755 /usr/local/bin/pnpm \
    && test "$(pnpm --version)" = 10.33.4 \
    && codex --version \
    && python3 -c 'import pathlib, subprocess' \
    && install -d -o node -g node /workspace
LABEL io.dev-agent.codex-cli.version="${CODEX_CLI_VERSION}"
COPY --from=supervisor /out/ci-agent-runner /usr/local/bin/ci-agent-runner
RUN git config --system --add safe.directory /workspace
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
