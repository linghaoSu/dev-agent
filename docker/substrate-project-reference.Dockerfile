ARG DOCKERHUB_MIRROR=docker.io/
FROM ${DOCKERHUB_MIRROR}library/node:26-alpine

ARG ALPINE_REPOSITORY_HOST=dl-cdn.alpinelinux.org
RUN sed -i "s|dl-cdn.alpinelinux.org|${ALPINE_REPOSITORY_HOST}|g" /etc/apk/repositories \
  && apk add --no-cache ca-certificates git
WORKDIR /opt/project-reference
COPY docker/substrate-review/actor-io.mjs docker/substrate-project-reference/checkout.mjs ./
ENTRYPOINT ["node", "/opt/project-reference/checkout.mjs"]
