ARG SERVER_BASE_IMAGE
ARG DOCKERHUB_MIRROR=docker.io/
FROM ${DOCKERHUB_MIRROR}library/node:26-alpine AS plannotator-builder

ARG ALPINE_REPOSITORY_HOST=dl-cdn.alpinelinux.org
ARG NPM_REGISTRY=https://registry.npmjs.org
ARG PLANNOTATOR_VERSION=0.29.52
# Pin the musl source-build runtime together with PLANNOTATOR_VERSION.
ARG BUN_VERSION=1.5.0
ARG TARGETARCH

ENV COREPACK_NPM_REGISTRY=${NPM_REGISTRY}
ENV NODE_ENV=production
ENV PLANNOTATOR_HOME=/opt/plannotator
COPY docker/plannotator-ask.patch /tmp/plannotator-ask.patch

RUN sed -i "s|dl-cdn.alpinelinux.org|${ALPINE_REPOSITORY_HOST}|g" /etc/apk/repositories \
  && apk add --no-cache bash build-base ca-certificates curl gcompat git python3 unzip \
  && npm config set registry ${NPM_REGISTRY} \
  && npm install --global --ignore-scripts corepack@0.36.0 \
  && corepack enable

# Plannotator's plannotator-linux-x64 release asset is a non-baseline Bun build
# that needs AVX2; on a CPU without it Bun crashes with "Features: jsc no_avx2
# ... Segmentation fault / Illegal instruction". Use Bun's official musl build
# (the baseline one on x64) instead, so the image runs on any x86-64 build or
# runtime host. The glibc build is no option here: gcompat's loader rejects it
# as "Not a valid dynamic program". Plannotator itself always runs from its
# source commit pinned below.
# The final install reuses built assets without rerunning development-only hooks.
RUN set -eux; \
  case "${TARGETARCH:-$(uname -m)}" in \
    amd64|x86_64) bun_asset="bun-linux-x64-musl-baseline"; bun_sha="a68553da0160d45be95d8eca6d4a34320877edf6e5b81286d69080cd956bfa74" ;; \
    arm64|aarch64) bun_asset="bun-linux-aarch64-musl"; bun_sha="b5f0ded586b0df8b01e6ed6747c7e34fe3deed2f3e2a5600c5c43172b2af2d43" ;; \
    *) echo "Unsupported architecture for Plannotator: ${TARGETARCH:-$(uname -m)}" >&2; exit 1 ;; \
  esac; \
  bun_tmp="$(mktemp -d)"; \
  curl --fail --show-error --silent --location --http1.1 \
    --retry 5 --retry-all-errors --retry-max-time 900 --connect-timeout 15 --max-time 600 \
    --output "$bun_tmp/${bun_asset}.zip" "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/${bun_asset}.zip"; \
  printf '%s  %s\n' "$bun_sha" "$bun_tmp/${bun_asset}.zip" | sha256sum -c -; \
  unzip -q "$bun_tmp/${bun_asset}.zip" "${bun_asset}/bun" -d "$bun_tmp"; \
  install -m 0755 "$bun_tmp/${bun_asset}/bun" /usr/local/bin/bun; \
  rm -rf "$bun_tmp"; \
  test "$(/usr/local/bin/bun --version)" = "${BUN_VERSION}"; \
  plannotator_source_tmp="$(mktemp -d)"; \
  curl --fail --show-error --silent --location --http1.1 \
    --retry 5 --retry-all-errors --retry-max-time 900 --connect-timeout 15 --max-time 600 \
    --output "$plannotator_source_tmp/source.tar.gz" "https://codeload.github.com/backnotprop/plannotator/tar.gz/869433cf17de57d738f75e5a30b4427f5616bbf8"; \
  printf '%s  %s\n' 8be03f9a46b21c95f18999d4b7635955fe11de264801efdef7b6bc9a599015c0 "$plannotator_source_tmp/source.tar.gz" | sha256sum -c -; \
  mkdir -p "$PLANNOTATOR_HOME"; \
  tar -xzf "$plannotator_source_tmp/source.tar.gz" --strip-components=1 -C "$PLANNOTATOR_HOME"; \
  cd "$PLANNOTATOR_HOME"; \
  git apply /tmp/plannotator-ask.patch; \
  plannotator_npm_registry="${NPM_REGISTRY}"; \
  /usr/local/bin/bun install --frozen-lockfile --omit=peer --network-concurrency=8 --registry="$plannotator_npm_registry" || { \
    rm -rf "$PLANNOTATOR_HOME/node_modules"; \
    /usr/local/bin/bun pm cache rm; \
    /usr/local/bin/bun install --frozen-lockfile --omit=peer --network-concurrency=8 --registry="$plannotator_npm_registry"; \
  }; \
  /usr/local/bin/bun run build:review; \
  /usr/local/bin/bun run build:hook; \
  rm -rf "$PLANNOTATOR_HOME/node_modules"; \
  /usr/local/bin/bun install --frozen-lockfile --production --ignore-scripts --omit=peer --network-concurrency=8 --registry="$plannotator_npm_registry" || { \
    rm -rf "$PLANNOTATOR_HOME/node_modules"; \
    /usr/local/bin/bun pm cache rm; \
    /usr/local/bin/bun install --frozen-lockfile --production --ignore-scripts --omit=peer --network-concurrency=8 --registry="$plannotator_npm_registry"; \
  }; \
  rm -rf \
    "$PLANNOTATOR_HOME/apps/amp-plugin" \
    "$PLANNOTATOR_HOME/apps/codex" \
    "$PLANNOTATOR_HOME/apps/copilot" \
    "$PLANNOTATOR_HOME/apps/droid-plugin" \
    "$PLANNOTATOR_HOME/apps/gemini" \
    "$PLANNOTATOR_HOME/apps/kiro-cli" \
    "$PLANNOTATOR_HOME/apps/marketing" \
    "$PLANNOTATOR_HOME/apps/opencode-plugin" \
    "$PLANNOTATOR_HOME/apps/paste-service" \
    "$PLANNOTATOR_HOME/apps/pi-extension" \
    "$PLANNOTATOR_HOME/apps/portal" \
    "$PLANNOTATOR_HOME/apps/review" \
    "$PLANNOTATOR_HOME/apps/skills" \
    "$PLANNOTATOR_HOME/apps/vscode-extension" \
    "$PLANNOTATOR_HOME/apps/waitlist-service" \
    "$PLANNOTATOR_HOME/packages/editor" \
    "$PLANNOTATOR_HOME/packages/review-editor"; \
  find "$PLANNOTATOR_HOME" -type d \( -name .git -o -name .github -o -name tests -o -name __tests__ \) -prune -exec rm -rf {} \;; \
  find "$PLANNOTATOR_HOME" -type f \( -name "*.test.ts" -o -name "*.test.tsx" -o -name "*.spec.ts" -o -name "*.spec.tsx" -o -name "*.map" \) -delete; \
  printf '%s\n' \
    '#!/bin/sh' \
    "PLANNOTATOR_VERSION=${PLANNOTATOR_VERSION}" \
    'if [ "$1" = "--version" ] || [ "$1" = "-v" ]; then' \
    '  printf "plannotator %s\n" "$PLANNOTATOR_VERSION"' \
    '  exit 0' \
    'fi' \
    'exec /usr/local/bin/bun "$PLANNOTATOR_HOME/apps/hook/server/index.ts" "$@"' \
    > /usr/local/bin/plannotator; \
  chmod +x /usr/local/bin/plannotator; \
  rm -rf "$plannotator_source_tmp"

# Isolated Actor role. Only the pinned musl runtime and application cross
# from the builder. This target never contains the product server.
FROM ${DOCKERHUB_MIRROR}library/node:26-alpine AS substrate-plannotator
COPY --from=plannotator-builder /usr/local/bin/bun /usr/local/bin/bun
COPY --from=plannotator-builder /usr/local/bin/plannotator /usr/local/bin/plannotator
COPY --from=plannotator-builder /opt/plannotator /opt/plannotator
COPY docker/third-party/plannotator.LICENSE /usr/share/licenses/dev-agent/plannotator.LICENSE
COPY docker/substrate-plannotator.mjs /opt/ci-agent/plannotator.mjs
RUN PLANNOTATOR_HOME=/opt/plannotator /usr/local/bin/plannotator --help | grep -F "plannotator annotate "
ENTRYPOINT ["node", "/opt/ci-agent/plannotator.mjs"]

FROM ${SERVER_BASE_IMAGE}

ARG PLANNOTATOR_VERSION=0.29.52
ENV PLANNOTATOR_HOME=/opt/plannotator

COPY --from=plannotator-builder /usr/local/bin/bun /usr/local/bin/bun
COPY --from=plannotator-builder /usr/local/bin/plannotator /usr/local/bin/plannotator
COPY docker/third-party/plannotator.LICENSE /usr/share/licenses/dev-agent/plannotator.LICENSE
COPY --from=plannotator-builder /opt/plannotator /opt/plannotator

RUN set -eux; \
  plannotator_version_output="$(/usr/local/bin/plannotator --version)"; \
  test "$plannotator_version_output" = "plannotator ${PLANNOTATOR_VERSION}"; \
  /usr/local/bin/plannotator --help | grep -F "plannotator annotate "; \
  /usr/local/bin/plannotator annotate 2>&1 | grep -F "Usage: plannotator annotate "
