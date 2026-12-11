#!/usr/bin/env bash
set -euo pipefail

[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_OS:-}" == Linux ]]
[[ "$(kubectl config current-context)" == kind-ci-agent-smoke ]]
fixture_file="$RUNNER_TEMP/substrate-session-proof-nginx.conf"

# Preserve the application's normal ingress paths. Accelerate only the test proxy timeout.
# Its 40-second boundary falls after one genuine 30-second server control ping.
python3 - "$fixture_file" <<'PY'
from pathlib import Path
import sys

config = Path('apps/web/nginx.conf').read_text()
assert config.count('  listen 80;') == 1
config = config.replace('  listen 80;', '''  listen 443 ssl;
  ssl_certificate /run/session-proof-tls/tls.crt;
  ssl_certificate_key /run/session-proof-tls/tls.key;''', 1)
start = config.index('  location /api/ {')
end = config.index('\n  }', start)
route = config[start:end]
assert route.count('proxy_read_timeout 15m;') == 1
route = route.replace('proxy_read_timeout 15m;', 'proxy_read_timeout 40s;', 1)
Path(sys.argv[1]).write_text(config[:start] + route + config[end:])
PY
kubectl --context kind-ci-agent-smoke -n sub-smoke create configmap session-proof-nginx \
  --from-file "default.conf=$fixture_file"
