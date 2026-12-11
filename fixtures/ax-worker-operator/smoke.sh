#!/usr/bin/env bash
set -euo pipefail

image=$1
scratch=$(mktemp -d)
network=ax-worker-operator-${GITHUB_RUN_ID:?}-${GITHUB_RUN_ATTEMPT:?}
fixture=$(cd -- "$(dirname -- "$0")" && pwd)
cleanup() {
  docker rm -f "$network-relay" "$network-source" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
  rm -rf -- "$scratch"
}
trap 'docker logs "$network-relay" >&2 || true; docker logs "$network-source" >&2 || true' ERR
trap cleanup EXIT

openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=synthetic-operator-ca \
  -keyout "$scratch/ca.key" -out "$scratch/ca.pem" >/dev/null 2>&1
for service in api.ate-system.svc relay.test; do
  openssl req -new -newkey rsa:2048 -nodes -subj "/CN=$service" -addext "subjectAltName=DNS:$service" \
    -keyout "$scratch/$service.key" -out "$scratch/$service.csr" >/dev/null 2>&1
  openssl x509 -req -in "$scratch/$service.csr" -days 1 -copy_extensions copy -CA "$scratch/ca.pem" \
    -CAkey "$scratch/ca.key" -CAcreateserial -out "$scratch/$service.pem" >/dev/null 2>&1
done
mkdir -p "$scratch/tls" "$scratch/scope" "$scratch/client" "$scratch/upstream" "$scratch/source" "$scratch/probe"
cat "$scratch/relay.test.pem" "$scratch/relay.test.key" > "$scratch/tls/identity.pem"
cp "$scratch/ca.pem" "$scratch/tls/upstream-ca.pem"
cp "$scratch/ca.pem" "$scratch/probe/ca.pem"
cp "$scratch/api.ate-system.svc.pem" "$scratch/source/cert.pem"
cp "$scratch/api.ate-system.svc.key" "$scratch/source/key.pem"
openssl rand -hex 32 > "$scratch/client/token"
openssl rand -hex 32 > "$scratch/upstream/token"
cp "$scratch/client/token" "$scratch/probe/token"
cp "$scratch/upstream/token" "$scratch/source/token"
echo '{"atespace":"ours","pools":[{"namespace":"scoped","name":"pool"}]}' > "$scratch/scope/config.json"

docker network create "$network" >/dev/null
docker run -d --name "$network-source" --network "$network" --network-alias api.ate-system.svc \
  -v "$scratch/source:/fixtures-source:ro" -v "$fixture:/fixtures:ro" "$image" node /fixtures/protocol.cjs source >/dev/null
docker run -d --name "$network-relay" --network "$network" --network-alias relay.test \
  -v "$scratch/tls:/run/operator-tls:ro" -v "$scratch/scope:/run/operator-scope:ro" \
  -v "$scratch/client:/run/operator-client:ro" -v "$scratch/upstream:/run/operator-upstream:ro" \
  "$image" node /app/scripts/ax-worker-operator-reader.cjs >/dev/null
docker run --rm --network "$network" -v "$scratch/probe:/fixtures-probe:ro" -v "$fixture:/fixtures:ro" \
  "$image" node /fixtures/protocol.cjs probe
