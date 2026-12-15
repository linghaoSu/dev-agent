#!/usr/bin/env bash
set -euo pipefail
umask 077
dir=$(mktemp -d "${RUNNER_TEMP:?}/plan-proxy.XXXXXXXX")
net="plan-proxy-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
cleanup() {
  docker rm -f "$net" >/dev/null 2>&1 || true
  docker network rm "$net" >/dev/null 2>&1 || true
  rm -rf "$dir"
}
trap cleanup EXIT
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost \
  -addext subjectAltName=IP:127.0.0.1 -keyout "$dir/key" -out "$dir/cert" 2>/dev/null
cat /proc/sys/kernel/random/uuid > "$dir/uid"
docker network create --internal "$net" >/dev/null
docker run -d --name "$net" --network "$net" --cap-drop ALL --cap-add NET_BIND_SERVICE \
  --cap-add SETUID --cap-add SETGID --security-opt no-new-privileges --memory 512m --cpus .5 \
  --mount "type=bind,src=$dir/uid,dst=/run/ci-agent-trust/actor-uid,readonly" ci-agent-plannotator:check >/dev/null
test "$(docker network inspect -f '{{.Internal}}' "$net")" = true
actor_ip=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$net")
chrome=$(command -v google-chrome || command -v chromium)
pnpm exec tsx scripts/verify-plannotator-proxy.mts "$dir" "$actor_ip" "$chrome"
