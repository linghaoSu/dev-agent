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
      if [ -f /run/pty-fixture/ax-codex-session-server.mjs ]; then \
        install -m 0755 /run/pty-fixture/ax-task-runner /usr/local/bin/ax-task-runner && \
        install -m 0644 /run/pty-fixture/ax-codex-session-server.mjs /run/pty-fixture/codex-controlled-image-pins.mjs /opt/ci-agent/; \
      fi && \
      install -m 0644 /run/pty-fixture/ax-codex-session-relay.mjs /run/pty-fixture/ax-execute.mjs /run/pty-fixture/ax-workspace.mjs /opt/ci-agent/ && \
      node /opt/ci-agent/codex-controlled-image-pins.mjs --backend ax && \
      node -e 'const fs = require("node:fs"), crypto = require("node:crypto"); \
        const filename = "/opt/ci-agent/codex-controlled-image-pins.json"; \
        const pins = JSON.parse(fs.readFileSync(filename)); \
        pins.sessionExecutorRelay = crypto.createHash("sha256").update(fs.readFileSync("/opt/ci-agent/ax-codex-session-relay.mjs")).digest("hex"); \
        fs.writeFileSync(filename, JSON.stringify(pins));'; \
    fi
