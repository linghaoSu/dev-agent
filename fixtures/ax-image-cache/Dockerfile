FROM docker.io/library/busybox:1.37
ARG FIXTURE_RUN
RUN printf '%s\n' "$FIXTURE_RUN" > /cache-fixture-id
CMD ["/bin/sleep", "3600"]
