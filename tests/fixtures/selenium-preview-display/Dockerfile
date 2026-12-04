FROM docker.io/library/node:22-alpine3.23

ARG ALPINE_REPOSITORY_HOST
ARG NPM_REGISTRY
RUN sed -i "s|dl-cdn.alpinelinux.org|${ALPINE_REPOSITORY_HOST}|g" /etc/apk/repositories \
 && apk add --no-cache curl novnc procps-ng x11vnc xvfb
RUN npm install --prefix /opt/preview-probe --ignore-scripts --no-package-lock --no-audit --no-fund \
    --registry "$NPM_REGISTRY" ws@8.20.1
COPY start-display.sh /usr/local/bin/start-display
ENTRYPOINT ["sh", "/usr/local/bin/start-display"]
