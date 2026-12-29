ARG DOCKERHUB_MIRROR=docker.io/
FROM ${DOCKERHUB_MIRROR}library/node:26-alpine

ARG ALPINE_REPOSITORY_HOST=dl-cdn.alpinelinux.org
RUN sed -i "s|dl-cdn.alpinelinux.org|${ALPINE_REPOSITORY_HOST}|g" /etc/apk/repositories \
  && apk add --no-cache ca-certificates git

WORKDIR /opt/review
COPY docker/substrate-review/actor-io.mjs docker/substrate-review/manager.mjs docker/substrate-review/manager-result.mjs docker/substrate-review/profile-input.mjs docker/substrate-review/review-activity.mjs docker/substrate-review/trusted-rebase.mjs docker/substrate-review/trusted-commits.mjs docker/substrate-review/rebase-resolution.mjs ./
COPY packages/shared/src/review-payload.ts packages/shared/src/review-model-failure.ts ./
ENV CI_AGENT_TRUSTED_REBASE_ROLE=1
USER 0:1000
COPY docker/substrate-review/project-tool-socket.ts /opt/review/
ENTRYPOINT ["node", "/opt/review/manager.mjs"]
