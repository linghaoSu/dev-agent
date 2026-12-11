ARG SESSION_BASE
FROM ${SESSION_BASE}
RUN git init --initial-branch=main /opt/fixture/repo \
    && echo 'Hosted Session test' > /opt/fixture/repo/README.md \
    && git -C /opt/fixture/repo add README.md \
    && git -C /opt/fixture/repo -c user.name=Fixture -c user.email=fixture@example.invalid commit -m 'Synthetic review source'
COPY scripts/substrate-session-kind/bootstrap.mjs /opt/fixture/bootstrap.mjs
ENTRYPOINT ["/usr/local/bin/node", "/opt/fixture/bootstrap.mjs"]
