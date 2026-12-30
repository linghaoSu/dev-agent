ARG BASE
FROM ${BASE} AS fixture
USER root
WORKDIR /workspace
COPY fixtures/agy-addon/google.mjs /fixture/
COPY fixtures/substrate-agy/preview.mjs /fixture/
COPY fixtures/agy-addon/verify.mjs fixtures/agy-addon/proposal.json /fixtures/agy-addon/
COPY fixtures/docker-coding-agent-addon/verify-substrate.mjs /fixtures/docker-coding-agent-addon/
# Identical small repository on both backends. No credentials in any image.
RUN chown 0:0 /workspace && git init -q -b main --template= --object-format=sha1 && \
    printf '%s' 'export const sum = (a, b) => a - b;' > sum.js && git add sum.js && \
    GIT_AUTHOR_DATE=2026-01-01T00:00:00Z GIT_COMMITTER_DATE=2026-01-01T00:00:00Z \
      git -c user.name=Fixture -c user.email=fixture@example.test commit -qm fixture && \
    chown -R 1000:1000 /workspace && cp sum.js /fixture/sum.js

FROM fixture AS docker
COPY fixtures/agy-addon/verify-login.mjs /fixture/
ENTRYPOINT ["/usr/local/bin/dev-agent-addon"]

FROM fixture AS substrate
COPY docker/substrate-review/review-activity.mjs /fixture/
COPY --from=agy-fixture:supervisor /out/ci-agent-runner /usr/local/bin/ci-agent-runner
COPY fixtures/docker-coding-agent-addon/verify-substrate.mjs fixtures/substrate-agy/guest.mjs /fixture/
RUN command -v openssl && test -x /usr/local/bin/ci-agent-claude-review
ENTRYPOINT ["/usr/local/bin/node", "/fixture/guest.mjs"]

FROM substrate AS substrate-preview
ENTRYPOINT ["/usr/local/bin/node", "/fixture/preview.mjs", "substrate"]
