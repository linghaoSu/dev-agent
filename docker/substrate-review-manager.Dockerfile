ARG DOCKERHUB_MIRROR=docker.io/
FROM ${DOCKERHUB_MIRROR}library/node:26-alpine

WORKDIR /opt/review
COPY docker/substrate-review/actor-io.mjs docker/substrate-review/manager.mjs docker/substrate-review/manager-result.mjs docker/substrate-review/browser-artifacts.mjs docker/substrate-review/browser-screenshot.mjs docker/substrate-review/browser-resources.mjs docker/substrate-review/profile-input.mjs docker/substrate-review/review-activity.mjs ./
COPY docker/substrate-review/manager-preview.mjs docker/substrate-review/manager-test-api.mjs ./
COPY packages/shared/src/review-payload.ts packages/shared/src/review-model-failure.ts ./
COPY docker/substrate-review/manager-browser-seal.mjs ./
USER 0:1000
COPY docker/substrate-review/review-cache-gate.mjs /opt/review/review-cache-gate.mjs
COPY docker/substrate-review/project-tool-socket.ts /opt/review/
ENTRYPOINT ["node", "/opt/review/manager.mjs"]
