#!/usr/bin/env bash
set -euo pipefail

tag=private-evidence-substrate:ci
if [[ $# == 1 ]]; then
  [[ "$1" =~ ^ghcr.io/linghaosu/dev-agent-substrate-codex@sha256:[a-f0-9]{64}$ ]]
  tag=$1
else
  [[ $# == 0 ]]
  docker build --target substrate-codex -f docker/substrate-codex-runner.Dockerfile -t "$tag" .
fi
test "$(docker image inspect --format '{{ index .Config.Labels "io.dev-agent.substrate.private-question" }}' "$tag")" = v1
test "$(docker image inspect --format '{{ json .Config.Entrypoint }}' "$tag")" = '["/usr/local/bin/ci-agent-runner"]'

fixture=$(mktemp -d)
network=$(docker network create --internal private-evidence-native)
gateway=""
cleanup() {
  if [[ -n "$gateway" ]]; then docker rm -f "$gateway" >/dev/null 2>&1 || true; fi
  docker network rm "$network" >/dev/null
  rm -rf -- "$fixture"
}
trap cleanup EXIT
mkdir "$fixture/workspace"
chmod 755 "$fixture" "$fixture/workspace"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=evidence.test \
  -addext subjectAltName=DNS:evidence.test -keyout "$fixture/key.pem" -out "$fixture/cert.pem" 2>/dev/null

pnpm exec tsx fixtures/docker-private-evidence/normalize-private-question.mts "$fixture/normalized-sse"
for mode in oauth apikey oauth-incomplete oauth-tool-call apikey-oversized oauth-delayed-input oauth-normalized oauth-steer oauth-revoked; do
  gateway=$(docker run -d --network "$network" --network-alias evidence.test \
    --mount "type=bind,src=$PWD,dst=/repo,readonly" --mount "type=bind,src=$fixture,dst=/fixtures,readonly" \
    --entrypoint /usr/local/bin/node "$tag" /repo/fixtures/docker-private-evidence/native-actor-gateway.mjs "$mode")
  check() {
    docker exec -e NODE_EXTRA_CA_CERTS=/fixtures/cert.pem "$gateway" node -e \
      'fetch("https://evidence.test:8443/" + process.argv[1]).then(r => { if (r.status !== 204) process.exitCode = 1; }).catch(() => { process.exitCode = 1; });' "$1"
  }
  for attempt in {1..20}; do
    if check ready; then break; fi
    test "$attempt" -lt 20
    sleep 0.2
  done
  clock_args=()
  if [[ "$mode" == oauth-delayed-input ]]; then
    clock_args=(--mount "type=bind,src=$PWD/fixtures/docker-private-evidence/native-actor-clock.mjs,dst=/fixture-clock.mjs,readonly"
      -e NODE_OPTIONS=--import=/fixture-clock.mjs)
  fi
  if ! docker run --rm --network "$network" --cap-drop ALL --cap-add SETUID --cap-add SETGID --read-only "${clock_args[@]}" \
    --tmpfs /tmp:rw,nosuid,nodev,noexec,size=64m,mode=1777 \
    --mount "type=bind,src=$fixture/workspace,dst=/workspace,readonly" \
    --mount "type=bind,src=$fixture/cert.pem,dst=/run/ci-agent-trust/roots.pem,readonly" \
    -e CI_AGENT_REVIEW_ORIGIN=https://evidence.test:8443 \
    -e NODE_EXTRA_CA_CERTS=/run/ci-agent-trust/roots.pem \
    --entrypoint /usr/bin/setpriv "$tag" --reuid=65534 --regid=65534 --clear-groups --no-new-privs -- \
    /opt/ci-agent/private-question/entrypoint.mjs >"$fixture/actor.log" 2>&1; then
    echo "Private evidence launcher failed in $mode"
    exit 1
  fi
  test ! -s "$fixture/actor.log"
  check verified
  echo "Private evidence mode $mode verified without container output"
  docker rm -f "$gateway" >/dev/null
  gateway=""
done
