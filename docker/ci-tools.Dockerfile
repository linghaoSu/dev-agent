# Job image for the CI jobs that run on node (validate, integration, e2e, pages).
# Those jobs used to `apk add` git / openssh-client / sshpass / rsync / curl at
# the start of every run, against an Alpine mirror that took 1.5 to 5 minutes to
# answer from the CI runner (a prior CI run: 186s for git alone; 2998206: 317s for
# the e2e set). Integration uses nginx for the real Codex gateway fixture.
# Baking packages in here pays for the download once per change of this file.
#
# The tag is a digest of this file (scripts/ci-tools-image-tag.sh) and is
# pinned in .gitlab-ci.yml as CI_TOOLS_IMAGE_TAG. build:ci-tools publishes it
# when missing and fails when the two disagree, so editing this file means
# updating that variable in the same commit; an MR never overwrites the tag
# main uses.
ARG DOCKERHUB_MIRROR=docker.io/
FROM ${DOCKERHUB_MIRROR}library/node:22-alpine

ARG ALPINE_REPOSITORY_HOST=dl-cdn.alpinelinux.org

RUN sed -i "s|dl-cdn.alpinelinux.org|${ALPINE_REPOSITORY_HOST}|g" /etc/apk/repositories \
  && apk add --no-cache git openssh-client sshpass rsync curl nginx
