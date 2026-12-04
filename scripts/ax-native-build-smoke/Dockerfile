# Test-only derivative of the exact AX image built by this job. Never pushed.
ARG AX_NATIVE_SMOKE_IMAGE
FROM ${AX_NATIVE_SMOKE_IMAGE}
WORKDIR /opt/ci-agent/native-build-smoke/project
COPY scripts/ax-native-build-smoke/package.json scripts/ax-native-build-smoke/pnpm-lock.yaml scripts/ax-native-build-smoke/pnpm-workspace.yaml ./
# Download the pinned fixture at build time with ordinary lifecycle scripts.
# Runtime is networkless and may only use these dependencies and image caches.
RUN mkdir -m 0700 /tmp/ax-native-fixture-home \
    && touch /tmp/ax-native-fixture-global.npmrc \
    && env HOME=/tmp/ax-native-fixture-home \
       NPM_CONFIG_USERCONFIG=/dev/null NPM_CONFIG_GLOBALCONFIG=/tmp/ax-native-fixture-global.npmrc \
       NPM_CONFIG_REGISTRY=https://registry.npmjs.org COREPACK_NPM_REGISTRY=https://registry.npmjs.org \
       corepack pnpm install --frozen-lockfile --registry=https://registry.npmjs.org \
    && rm -rf /tmp/ax-native-fixture-home /tmp/ax-native-fixture-global.npmrc
COPY packages/runner/src/ax/node-gyp-cache.ts /opt/ci-agent/native-build-smoke/node-gyp-cache.ts
COPY scripts/ax-native-build-smoke/smoke.mjs scripts/ax-native-build-smoke/rebuild.mjs scripts/ax-native-build-smoke/pty.mjs /opt/ci-agent/native-build-smoke/
WORKDIR /workspace
ENTRYPOINT ["node", "/opt/ci-agent/native-build-smoke/smoke.mjs"]
