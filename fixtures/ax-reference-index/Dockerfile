ARG RUNNER_IMAGE
ARG AX_GUEST_IMAGE
FROM ${AX_GUEST_IMAGE} AS ax-guest
FROM ${RUNNER_IMAGE}
WORKDIR /workspace
COPY --from=ax-guest /usr/local/bin/ax-task-runner /opt/reference-index/ax-task-runner
COPY . /opt/reference-index/
