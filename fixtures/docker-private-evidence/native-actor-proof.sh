#!/usr/bin/env bash
set -euo pipefail

tag=private-evidence-substrate:ci
docker build --target substrate-codex -f docker/substrate-codex-runner.Dockerfile -t "$tag" .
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

for mode in oauth apikey oauth-incomplete apikey-oversized; do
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
  actor=(docker run --rm --network "$network" --cap-drop ALL --cap-add SETUID --cap-add SETGID --read-only \
    --tmpfs /tmp:rw,nosuid,nodev,noexec,size=64m,mode=1777 \
    --mount "type=bind,src=$fixture/workspace,dst=/workspace,readonly" \
    --mount "type=bind,src=$fixture/cert.pem,dst=/run/ci-agent-trust/roots.pem,readonly" \
    -e CI_AGENT_REVIEW_ORIGIN=https://evidence.test:8443 \
    -e NODE_EXTRA_CA_CERTS=/run/ci-agent-trust/roots.pem \
    --mount "type=bind,src=$PWD/fixtures/docker-private-evidence/native-actor-diagnostic.mjs,dst=/diagnose.mjs,readonly")
  privilege=(--reuid=65534 --regid=65534 --clear-groups --no-new-privs --)
  if ! "${actor[@]}" --entrypoint /usr/bin/setpriv "$tag" "${privilege[@]}" \
    /opt/ci-agent/private-question/entrypoint.mjs >"$fixture/actor.log" 2>&1; then
    echo "Private evidence launcher failed in $mode"
    if grep -q '^setpriv:' "$fixture/actor.log"; then echo 'setpriv rejected launcher'; fi
    docker rm -f "$gateway" >/dev/null
    gateway=$(docker run -d --network "$network" --network-alias evidence.test \
      --mount "type=bind,src=$PWD,dst=/repo,readonly" --mount "type=bind,src=$fixture,dst=/fixtures,readonly" \
      --entrypoint /usr/local/bin/node "$tag" /repo/fixtures/docker-private-evidence/native-actor-gateway.mjs "$mode")
    for attempt in {1..20}; do
      if check ready; then break; fi
      test "$attempt" -lt 20
      sleep 0.2
    done
    "${actor[@]}" --entrypoint /usr/bin/setpriv "$tag" "${privilege[@]}" \
      /usr/local/bin/node --import /diagnose.mjs /opt/ci-agent/private-question/entrypoint.mjs \
      2>&1 | grep '^synthetic launcher:' || true
    exit 1
  fi
  test ! -s "$fixture/actor.log"
  check verified
  echo "Private evidence mode $mode verified without container output"
  docker rm -f "$gateway" >/dev/null
  gateway=""
done
