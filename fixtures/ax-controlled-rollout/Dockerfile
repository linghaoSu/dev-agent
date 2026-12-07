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
    fi
RUN --mount=type=bind,source=pty-fixture,target=/run/pty-fixture \
    if [ -f /run/pty-fixture/ax-session-pty.mjs ]; then \
      install -m 0644 /run/pty-fixture/ax-session-pty.mjs /opt/ci-agent/ax-session-pty.mjs && \
      node /opt/ci-agent/codex-controlled-image-pins.mjs --backend ax; \
    fi
