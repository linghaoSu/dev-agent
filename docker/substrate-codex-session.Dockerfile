ARG CODEX_BASE
FROM ${CODEX_BASE}
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 \
    && rm -rf /var/lib/apt/lists/*
RUN npm install --prefix /opt/ci-agent/session --ignore-scripts --no-audit --no-fund --no-save ws@8.20.1
COPY docker/substrate-session/bootstrap.mjs docker/substrate-session/codex-native-peer.mjs docker/substrate-session/actor-runner.mjs \
     docker/substrate-session/turn-channel.mjs docker/substrate-session/pty.mjs docker/substrate-session/codex-commands.mjs docker/docker-session-pty.py /opt/ci-agent/session/
COPY docker/substrate-session/session-ingress.mjs /opt/ci-agent/session/
COPY packages/runner/src/substrate/codex-session-census.ts \
     packages/runner/src/substrate/codex-session-observer.ts /opt/ci-agent/session/
COPY packages/runner/src/agents/codex-completed-turn.ts /opt/ci-agent/agents/
# Verify the observer loads in the same plain Node runtime as the terminal peer.
RUN ["/usr/local/bin/node", "--input-type=module", "-e", "await import('/opt/ci-agent/session/codex-session-observer.ts')"]
RUN ["/usr/local/bin/node", "--input-type=module", "-e", "await import('/opt/ci-agent/session/session-ingress.mjs'); await import('/opt/ci-agent/session/turn-channel.mjs')"]
LABEL io.dev-agent.substrate.session-turn=v1
ENTRYPOINT ["/usr/local/bin/node", "/opt/ci-agent/session/actor-runner.mjs"]
