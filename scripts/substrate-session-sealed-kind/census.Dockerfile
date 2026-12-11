ARG SESSION_BASE
FROM ${SESSION_BASE}
COPY scripts/substrate-session-sealed-kind/fixture-census-trace.mjs /opt/ci-agent/session/
COPY scripts/substrate-session-sealed-kind/install-census-trace.mjs /tmp/
RUN node /tmp/install-census-trace.mjs && rm /tmp/install-census-trace.mjs
