ARG AX_BASE
FROM ${AX_BASE}
COPY --chmod=0555 fixture-selenium-codex /opt/ci-agent/fixture-selenium-codex
COPY --chmod=0444 fixture-grid-direct /opt/ci-agent/fixture-grid-direct
COPY --chmod=0555 selenium-cdp-cli /usr/local/bin/ci-agent-selenium
COPY --chmod=0444 selenium-mp4.mjs /usr/local/bin/selenium-mp4.mjs
