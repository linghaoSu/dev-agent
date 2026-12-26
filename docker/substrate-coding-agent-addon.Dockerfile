# Supply digest-pinned images. The adapter must be self-contained on the Substrate base.
ARG ADDON_IMAGE
ARG SUBSTRATE_RUNNER_IMAGE
FROM ${ADDON_IMAGE} AS addon
FROM ${SUBSTRATE_RUNNER_IMAGE}
COPY --from=addon --chmod=0755 /usr/local/bin/dev-agent-addon /usr/local/bin/dev-agent-addon
COPY docker/substrate-claude-review.mjs /opt/ci-agent/anthropic-review.mjs
RUN printf '%s\n' '#!/bin/sh' 'exec node /opt/ci-agent/anthropic-review.mjs "$@" --addon' > /usr/local/bin/ci-agent-claude-review \
    && chmod 0755 /usr/local/bin/ci-agent-claude-review
ENTRYPOINT ["/usr/local/bin/ci-agent-runner", "claude-review"]
