#!/usr/bin/env bash
# Keep the built Web container running while Compose's server name moves to a different IP.
set -euo pipefail
image=${1:?Specify the built Web image}
network=web-proxy-$$
dir=$(mktemp -d)
cleanup() {
  docker rm -f "$network-web" "$network-server" "$network-vacant" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
  rm -rf "$dir"
}
trap cleanup EXIT

docker network create --internal --subnet 192.0.2.0/24 "$network" >/dev/null
cat >"$dir/server.conf" <<'NGINX'
server {
  listen 8787;
  set $probe "$server_addr|$request_method|$request_uri|$http_host|$http_x_forwarded_host";
  add_header X-Probe $probe;
  location = /healthz { return 200 "$server_addr|$http_host"; }
  location / { return 200 $probe; }
}
NGINX

start_server() {
  docker run -d --pull never --name "$network-server" --network "$network" --network-alias server --ip "$1" \
    -v "$dir/server.conf:/etc/nginx/conf.d/default.conf:ro" "$image" >/dev/null
}

host=console.example.test:8080
base=http://192.0.2.30
request() {
  curl --noproxy '*' --max-time 2 -s -H "Host: $host" "$@"
}

verify_proxy() {
  local ip=$1 path url deadline=$((SECONDS + 25))
  for path in '/api/groups/org%2Fteam/review-view?probe=1' '/web/plannotator/fixture/api/plan?probe=2'; do
    url="$base$path"
    # Allow initial DNS resolution and expiry of the old address after replacement.
    until [[ "$(request -f "$url")" == "$ip|GET|$path|$host|$host" ]]; do
      if (( SECONDS >= deadline )); then
        echo "Web did not reach $ip with the original path and host: $path" >&2
        docker logs --tail 15 "$network-web" >&2
        return 1
      fi
      sleep 0.5
    done
    request -fSI "$url" | tr -d '\r' | grep -Fx "X-Probe: $ip|HEAD|$path|$host|$host"
  done
  [[ "$(request -fS "$base/healthz")" == "$ip|$host" ]]
  echo "Web forwarded GET and HEAD to $ip with the encoded group, editor path and host intact"
}

start_server 192.0.2.10
docker run -d --pull never --name "$network-web" --network "$network" --ip 192.0.2.30 "$image" >/dev/null
verify_proxy 192.0.2.10
docker rm -f "$network-server" >/dev/null
# Leave no listener on the old IP. A stale connection gets a prompt refusal
# instead of waiting for the bridge's neighbor cache to expire.
docker run -d --pull never --name "$network-vacant" --network "$network" --ip 192.0.2.10 \
  --entrypoint /bin/sleep "$image" 90 >/dev/null
# The SPA index must not make a stopped API look healthy.
status=$(request -S --max-time 10 -o /dev/null -w '%{http_code}' "$base/healthz")
echo "Web health with no upstream: $status"
[[ "$status" == 5?? ]]
start_server 192.0.2.20
verify_proxy 192.0.2.20
