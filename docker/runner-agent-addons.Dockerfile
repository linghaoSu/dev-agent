# Build this optional image on an authorized operator's own CI infrastructure.
ARG PUBLIC_RUNNER_IMAGE
# Keep the frozen npm install independent of the Docker and AX release bases.
FROM docker.io/library/node:26-bookworm-slim@sha256:6e51a111eda76beb77c2d4ff863d21727f0a4e11239afd06280c4a00b0b68c3a AS claude-package
ARG TARGETARCH
COPY docker/agent-addons/package.json docker/agent-addons/package-lock.json /out/opt/dev-agent/claude-cli/
RUN set -eu; \
  test "$TARGETARCH" = amd64; \
  cache="$(mktemp -d)"; \
  trap 'rm -rf "$cache"' EXIT; \
  npm ci --prefix /out/opt/dev-agent/claude-cli --omit=dev --no-audit --no-fund \
    --cache "$cache" --registry=https://registry.npmjs.org; \
  find /out -exec touch -h -d @0 {} +

FROM ${PUBLIC_RUNNER_IMAGE} AS claude
ARG PUBLIC_RUNNER_IMAGE
COPY --link --from=claude-package /out/ /
RUN --network=none set -eu; \
  printf '%s\n' "$PUBLIC_RUNNER_IMAGE" | grep -Eq '^.+@sha256:[0-9a-f]{64}$'; \
  tmp="$(mktemp -d)"; \
  trap 'rm -rf "$tmp"' EXIT; \
  ln -s /opt/dev-agent/claude-cli/node_modules/.bin/claude /usr/local/bin/claude; \
  mkdir -m 0700 "$tmp/home"; \
  export HOME="$tmp/home" XDG_CONFIG_HOME="$tmp/home/config" XDG_CACHE_HOME="$tmp/home/cache" XDG_DATA_HOME="$tmp/home/data"; \
  node -e 'const p=require("/opt/dev-agent/claude-cli/node_modules/@anthropic-ai/claude-code/package.json");if(p.version!=="2.1.336") process.exit(1)'; \
  claude --version

LABEL io.dev-agent.claude-cli.version="2.1.336"

FROM claude AS full
RUN set -eu; \
  tmp="$(mktemp -d)"; \
  trap 'rm -rf "$tmp"' EXIT; \
  curl --fail --location --silent --show-error --retry 2 --max-time 600 \
    https://downloads.cursor.com/lab/2026.09.18-9a7762b/linux/x64/agent-cli-package.tar.gz \
    -o "$tmp/cursor.tar.gz"; \
  printf '%s  %s\n' b1308f5a2fc05458b9d8966752986bb23a971bbcc67c842c1df94c4b8132bad9 "$tmp/cursor.tar.gz" | sha256sum -c -; \
  if tar -tzf "$tmp/cursor.tar.gz" | grep -qE '^/|(^|/)\.\.(/|$)'; then \
    echo 'Cursor archive contains unsafe paths' >&2; exit 1; \
  fi; \
  mkdir /opt/cursor-agent; \
  tar -xzf "$tmp/cursor.tar.gz" --strip-components=1 -C /opt/cursor-agent; \
  ln -s /opt/cursor-agent/cursor-agent /usr/local/bin/agent; \
  ln -s /opt/cursor-agent/cursor-agent /usr/local/bin/cursor-agent; \
  mkdir -m 0700 "$tmp/home"; \
  export HOME="$tmp/home" XDG_CONFIG_HOME="$tmp/home/config" XDG_CACHE_HOME="$tmp/home/cache" XDG_DATA_HOME="$tmp/home/data"; \
  agent --version

LABEL io.dev-agent.cursor-cli.version="2026.09.18-9a7762b"
