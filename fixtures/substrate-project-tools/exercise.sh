#!/usr/bin/env bash
# Only disposable CI resources. Nothing from KUBECONFIG or the identities is uploaded.
set -euo pipefail
[[ "$GITHUB_ACTIONS" == true && "$KUBECTL_CONTEXT" == kind-substrate-project-tools ]]
[[ "$KUBECONFIG" == "$RUNNER_TEMP/project-tools.kubeconfig" ]]
[[ "$(kubectl config current-context)" == "$KUBECTL_CONTEXT" ]]
k=(kubectl --context "$KUBECTL_CONTEXT")
registry=localhost:5001
work="$RUNNER_TEMP/tool-images"
identity="$RUNNER_TEMP/tool-identity"
mkdir -p "$work"/{feed,helm,host/usr/local/bin}
mkdir -m 700 "$identity"
cleanup() {
  if [[ -n "${router:-}" ]]; then kill "$router" 2>/dev/null || true; fi
  if [[ -n "${api:-}" ]]; then kill "$api" 2>/dev/null || true; fi
  rm -rf "$identity"
}
trap cleanup EXIT

# Stage isolated tool and host images. All bytes remain on this runner.
docker run --rm --network none -w /src -e GOTOOLCHAIN=local -e CGO_ENABLED=0 \
  --mount "type=bind,src=$PWD/docker/substrate-codex-runner,dst=/src,readonly" \
  --mount "type=bind,src=$work/host/usr/local/bin,dst=/out" golang:1.27-bookworm \
  go build -trimpath -o /out/ ./project-tool-host ./project-run
mv "$work/host/usr/local/bin/project-run" "$work/project-run"
docker tag golang:1.27-bookworm "$registry/fixture/go:current"
docker push --platform linux/amd64 "$registry/fixture/go:current"
install -m 755 "$(command -v helm)" "$work/helm/helm"
bash fixtures/project-tools/package.sh "$work/feed/lint.deb"
docker build --network none --provenance=false -t "$registry/fixture/feed:current" -f - "$work/feed" <<'DOCKERFILE'
FROM busybox:1.37
COPY lint.deb /packages/lint.deb
USER 1000:1000
ENTRYPOINT ["httpd","-f","-p","8080","-h","/packages"]
DOCKERFILE
docker build --network none --provenance=false -t "$registry/fixture/helm:current" -f - "$work/helm" <<'DOCKERFILE'
FROM debian:bookworm-slim
COPY helm /usr/local/bin/helm
ENTRYPOINT ["/bin/false"]
DOCKERFILE
docker build --network none --provenance=false -t "$registry/fixture/host:current" -f - "$work/host" <<'DOCKERFILE'
FROM scratch
COPY usr /usr
DOCKERFILE
for image in helm feed host; do
  docker push --platform linux/amd64 "$registry/fixture/$image:current"
done
host_digest="$(curl -fsSI -H 'Accept: application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.manifest.v1+json' \
  "http://$registry/v2/fixture/host/manifests/current" | tr -d '\r' | awk 'tolower($1)=="docker-content-digest:"{print $2}')"
[[ "$host_digest" =~ ^sha256:[a-f0-9]{64}$ ]]
"${k[@]}" create namespace ate-project-tools
"${k[@]}" -n ate-project-tools run tool-feed --image="$registry/fixture/feed:current" --restart=Never --expose --port=8080
"${k[@]}" -n ate-project-tools wait --for=condition=Ready pod/tool-feed --timeout=90s

# Mint one short-lived API token and an independent, signed router identity.
umask 077
"${k[@]}" -n ate-system create token ate-client --duration=30m --audience=api.ate-system.svc > "$identity/token"
"${k[@]}" get clustertrustbundles.certificates.k8s.io -l podcert.ate.dev/canarying=live -o json |
  jq -er '.items[] | select(.spec.signerName=="servicedns.podcert.ate.dev/identity") | .spec.trustBundle' > "$identity/ca.pem"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=127.0.0.1' \
  -addext 'subjectAltName=IP:127.0.0.1' -keyout "$identity/registry.key" -out "$identity/registry.pem" 2>/dev/null
mkdir -p substrate/cmd/tool-fixture
cp fixtures/substrate-project-tools/certificate.go substrate/cmd/tool-fixture/main.go
(cd substrate && go run ./cmd/tool-fixture)
"${k[@]}" -n ate-system port-forward svc/api 17443:443 >"$identity/api.log" 2>&1 &
api=$!
"${k[@]}" -n ate-system port-forward svc/atenet-router 18443:443 >"$identity/router.log" 2>&1 &
router=$!
for component in api router; do
  timeout 40 bash -ec 'until grep -q "^Forwarding from " "$1"; do sleep 1; done' bash "$identity/$component.log"
done
pnpm exec tsx fixtures/substrate-project-tools/verify.mts "$registry/fixture/host@$host_digest" "$work/project-run" |
  tee "$RUNNER_TEMP/tool-receipt/events.jsonl"
