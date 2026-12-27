# Optional Linux amd64 image for an operator's own runners.
ARG RUNNER_IMAGE=scratch
FROM docker.io/library/node:26-bookworm-slim@sha256:6e51a111eda76beb77c2d4ff863d21727f0a4e11239afd06280c4a00b0b68c3a AS cli
ARG TARGETARCH
# URL and SHA-512 from Google's linux_amd64 release manifest, pinned as a pair.
ADD https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.4-4620199824064512/linux-x64/cli_linux_x64.tar.gz /tmp/agy.tar.gz
RUN --network=none set -eu; \
    test "$TARGETARCH" = amd64; \
    echo 'ec5844c3130cd78b9ccdb10ec9bf6f6ec960933b4cc3efe7c23c6a80b4635591d2a4b3cc9d8e25c5afe0b60adddca3452cbea67112bade42f09240ad5e1d3272  /tmp/agy.tar.gz' | sha512sum -c -; \
    tar -C /tmp -xzf /tmp/agy.tar.gz antigravity; \
    install -p -m 0755 /tmp/antigravity /usr/local/bin/agy

FROM ${RUNNER_IMAGE} AS adapter
ARG RUNNER_IMAGE
COPY --link --from=cli /usr/local/bin/agy /usr/local/bin/agy
COPY --link --chmod=0755 docker/agy-addon.mjs /usr/local/bin/dev-agent-addon
RUN --network=none set -eu; \
    printf '%s\n' "$RUNNER_IMAGE" | grep -Eq '^.+@sha256:[0-9a-f]{64}$'; \
    test "$(agy --version)" = 1.6.4
LABEL io.dev-agent.agy-cli.version="1.6.4"

FROM adapter AS docker
LABEL io.dev-agent.agy-review-gateway="1"

FROM adapter AS substrate-session
RUN --network=none test -x /usr/bin/python3 && test -x /usr/bin/git
COPY docker/substrate-session/bootstrap.mjs docker/substrate-session/session-ingress.mjs \
     docker/substrate-session/actor-runner.mjs docker/substrate-session/turn-channel.mjs \
     docker/substrate-session/pty.mjs docker/substrate-session/codex-commands.mjs docker/docker-session-pty.py /opt/ci-agent/session/
ENV CI_AGENT_AGY_SESSION=1
LABEL io.dev-agent.agy-session=v1
ENTRYPOINT ["/usr/local/bin/node", "/opt/ci-agent/session/actor-runner.mjs"]

FROM adapter AS substrate
COPY docker/substrate-claude-review.mjs /opt/ci-agent/anthropic-review.mjs
RUN printf '%s\n' '#!/bin/sh' 'exec node /opt/ci-agent/anthropic-review.mjs "$@" --addon' > /usr/local/bin/ci-agent-claude-review \
    && chmod 0755 /usr/local/bin/ci-agent-claude-review
ENTRYPOINT ["/usr/local/bin/ci-agent-runner", "claude-review"]
