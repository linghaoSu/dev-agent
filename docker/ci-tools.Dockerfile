# Job image for the CI jobs that run on node (validate, integration, e2e, pages).
# Those jobs used to `apk add` git / openssh-client / sshpass / rsync / curl at
# the start of every run, against an Alpine mirror that took 1.5 to 5 minutes to
# answer from the CI runner (a prior CI run: 186s for git alone; 2998206: 317s for
# the e2e set). Integration uses nginx for the real Codex gateway fixture.
# Baking packages in here pays for the download once per change of this file.
#
# scripts/ci-tools-image-tag.sh derives the tag from this recipe.
ARG DOCKERHUB_MIRROR=docker.io/
FROM ${DOCKERHUB_MIRROR}library/node:26-alpine

ARG ALPINE_REPOSITORY_HOST=dl-cdn.alpinelinux.org

RUN sed -i "s|dl-cdn.alpinelinux.org|${ALPINE_REPOSITORY_HOST}|g" /etc/apk/repositories \
  && apk add --no-cache git openssh-client sshpass rsync curl nginx \
  && npm install --global --ignore-scripts corepack@0.36.0 \
  && corepack enable
