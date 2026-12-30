#!/usr/bin/env bash
set -euo pipefail
[[ "$GITHUB_ACTIONS" == true ]]

if [[ "$1" == build ]]; then
  docker build --network none --target supervisor -t agy-fixture:supervisor -f docker/substrate-codex-runner.Dockerfile .
  for target in docker substrate; do
    if [[ "$target" == docker ]]; then
      base=ghcr.io/linghaosu/dev-agent-runner@sha256:27efd85719e24f369c8aed6c76503163f385537caba552f746b98e229c028ba1
    else
      base=ghcr.io/linghaosu/dev-agent-substrate-codex@sha256:c94d45661599a235ef61878bc29148e1ccbf016dc272286aa974a19cf0656042
    fi
    docker build --target "$target" --build-arg RUNNER_IMAGE="$base" -f docker/agy-addon.Dockerfile -t "agy-subject:$target" .
    stage=$target
    if [[ "${AGY_PREVIEW:-}" == true && "$target" == substrate ]]; then stage=substrate-preview; fi
    docker build --network none --target "$stage" --build-arg BASE="agy-subject:$target" \
      -f fixtures/substrate-agy/Dockerfile -t "agy-fixture:$target" .
  done
  exit 0
fi

[[ "$1" == run ]]
source fixtures/substrate-project-tools/cluster.sh
dir=$(mktemp -d "$RUNNER_TEMP/agy-native.XXXXXXXX")
trap 'rm -rf "$dir"' EXIT
mkdir -m 700 "$dir/login" "$dir/tls"
sha=$(docker run --rm --network none --entrypoint git agy-fixture:docker -c safe.directory=/workspace rev-parse HEAD)
[[ "$sha" =~ ^[a-f0-9]{40}$ ]]
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=fixture' \
  -addext 'subjectAltName=DNS:oauth2.googleapis.com,DNS:www.googleapis.com,DNS:daily-cloudcode-pa.googleapis.com' \
  -keyout "$dir/tls/key.pem" -out "$dir/tls/roots.pem"
timeout 150s docker run --rm --network none --read-only --tmpfs /tmp:rw,mode=1777 \
  --add-host oauth2.googleapis.com:127.0.0.1 --add-host www.googleapis.com:127.0.0.1 \
  --add-host daily-cloudcode-pa.googleapis.com:127.0.0.1 -e SSL_CERT_FILE=/fixture-tls/roots.pem \
  -v "$dir/tls:/fixture-tls:ro" -v "$dir/login:/credential" \
  --entrypoint node agy-fixture:docker /fixture/verify-login.mjs cluster > "$dir/docker.json"
jq -e '.type == "result" and .subtype == "success" and .is_error == false' "$dir/docker.json"
echo "Docker AGY login, check and read-only Issue plan passed for $sha with the packaged CLI"
image=$(publish_fixture_image agy-fixture:substrate agy)
with_fixture_cluster pnpm exec tsx fixtures/substrate-agy/native.mts "$dir" "$sha" "$image"
