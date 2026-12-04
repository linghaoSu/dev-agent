# Build this optional image on an authorized operator's own CI infrastructure.
ARG PUBLIC_RUNNER_IMAGE
FROM ${PUBLIC_RUNNER_IMAGE} AS claude

ARG PUBLIC_RUNNER_IMAGE
ARG TARGETARCH
COPY docker/agent-addons/package.json docker/agent-addons/package-lock.json /opt/dev-agent/claude-cli/
RUN set -eu; \
  printf '%s\n' "$PUBLIC_RUNNER_IMAGE" | grep -Eq '^.+@sha256:[0-9a-f]{64}$'; \
  test "$TARGETARCH" = amd64; \
  tmp="$(mktemp -d)"; \
  trap 'rm -rf "$tmp"' EXIT; \
  npm ci --prefix /opt/dev-agent/claude-cli --omit=dev --no-audit --no-fund \
    --cache "$tmp/npm-cache" --registry=https://registry.npmjs.org; \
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
