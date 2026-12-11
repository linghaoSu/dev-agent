FROM docker.io/library/node@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498 AS runner
COPY --chmod=0755 docker/ci-agent-playwright.mjs /usr/local/bin/ci-agent-playwright
USER 1000:1000
LABEL ci-agent.fixture="browser-command-client"

FROM docker.io/library/node@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498 AS manager
USER 0:1000
LABEL ci-agent.fixture="browser-artifact-reader"

FROM docker.io/library/node@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498 AS checkout
LABEL ci-agent.fixture="browser-idle-checkout"
