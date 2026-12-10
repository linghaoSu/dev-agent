ARG AX_BASE
FROM ${AX_BASE}
COPY fixture-ca.crt /usr/local/share/ca-certificates/ax-rollout-fixture.crt
COPY issue-fixture/ /opt/fixture/
RUN update-ca-certificates
RUN --mount=type=bind,source=issue-fixture,target=/run/question-fixture \
    if [ -f /run/question-fixture/private-evidence-responses.mjs ]; then \
      install -m 0644 /run/question-fixture/private-evidence-responses.mjs /opt/ci-agent/private-evidence-responses.mjs; \
    fi && \
    if [ -f /run/question-fixture/ax-workspace.mjs ]; then \
      install -m 0644 /run/question-fixture/ax-workspace.mjs /opt/ci-agent/ax-workspace.mjs; \
    fi && \
    if [ -f /run/question-fixture/subagent-config.toml ]; then \
      test ! -e /etc/codex/config.toml && \
      install -D -m 0644 /run/question-fixture/subagent-config.toml /etc/codex/config.toml; \
    fi && \
    if [ -f /run/question-fixture/codex-controlled-environment.mjs ]; then \
      install -m 0644 /run/question-fixture/codex-controlled-environment.mjs /opt/ci-agent/ && \
      node /opt/ci-agent/codex-controlled-image-pins.mjs --backend ax; \
    fi
RUN --mount=type=bind,source=pty-fixture,target=/run/pty-fixture \
    if [ -f /run/pty-fixture/ax-session-pty.mjs ]; then \
      install -m 0644 /run/pty-fixture/ax-session-pty.mjs /opt/ci-agent/ax-session-pty.mjs && \
      if [ -f /run/pty-fixture/ax-codex-session-server.mjs ]; then \
        install -m 0755 /run/pty-fixture/ax-task-runner /usr/local/bin/ax-task-runner && \
        install -m 0644 /run/pty-fixture/ax-codex-session-server.mjs /run/pty-fixture/codex-controlled-image-pins.mjs /opt/ci-agent/; \
      fi && \
      install -m 0644 /run/pty-fixture/ax-codex-session-relay.mjs /run/pty-fixture/ax-execute.mjs /run/pty-fixture/ax-workspace.mjs /opt/ci-agent/ && \
      mv /pnpm/codegraph /pnpm/codegraph-fixture-original && \
      install -m 0755 /run/pty-fixture/slow-codegraph.sh /pnpm/codegraph && \
      node /opt/ci-agent/codex-controlled-image-pins.mjs --backend ax; \
    fi
