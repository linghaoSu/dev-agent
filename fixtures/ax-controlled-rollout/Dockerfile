ARG AX_BASE
FROM ${AX_BASE}
COPY fixture-ca.crt /usr/local/share/ca-certificates/ax-rollout-fixture.crt
COPY issue-fixture/ /opt/fixture/
RUN update-ca-certificates
