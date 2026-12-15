ARG DOCKERHUB_MIRROR=docker.io/
FROM ${DOCKERHUB_MIRROR}library/node:26-alpine

ARG ALPINE_REPOSITORY_HOST=dl-cdn.alpinelinux.org
RUN sed -i "s|dl-cdn.alpinelinux.org|${ALPINE_REPOSITORY_HOST}|g" /etc/apk/repositories \
  && apk add --no-cache ca-certificates git
WORKDIR /opt/review
COPY docker/substrate-review/actor-io.mjs docker/substrate-review/checkout-discovery.mjs docker/substrate-review/skill-store.mjs docker/substrate-review/checkout-pack.mjs docker/substrate-review/checkout.mjs ./
COPY docker/substrate-review/review-cache-gate.mjs /opt/review/review-cache-gate.mjs
ENTRYPOINT ["node", "/opt/review/checkout.mjs"]
