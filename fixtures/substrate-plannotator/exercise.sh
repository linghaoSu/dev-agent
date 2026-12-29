#!/usr/bin/env bash
# All endpoints, identity material and registry contents belong to this hosted job.
set -euo pipefail
[[ "$GITHUB_ACTIONS" == true && "$KUBECTL_CONTEXT" == kind-substrate-project-tools ]]
[[ "$KUBECONFIG" == "$RUNNER_TEMP/project-tools.kubeconfig" ]]
[[ "$(kubectl config current-context)" == "$KUBECTL_CONTEXT" ]]
k=(kubectl --context "$KUBECTL_CONTEXT")
identity="$RUNNER_TEMP/tool-identity"
dir=$(mktemp -d "$RUNNER_TEMP/plan-editor.XXXXXXXX")
cleanup() {
  if [[ -n "${router:-}" ]]; then kill "$router" 2>/dev/null || true; fi
  if [[ -n "${api:-}" ]]; then kill "$api" 2>/dev/null || true; fi
  rm -rf "$identity" "$dir"
}
trap cleanup EXIT

# Push only to Kind's loopback registry. Pin the Linux manifest seen by its worker.
image=localhost:5001/fixture/plannotator
docker tag ci-agent-plannotator:check "$image:current"
docker push --platform linux/amd64 "$image:current"
digest=$(curl -fsSI -H 'Accept: application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.manifest.v1+json' \
  http://127.0.0.1:5001/v2/fixture/plannotator/manifests/current |
  tr -d '\r' | awk 'tolower($1)=="docker-content-digest:"{print $2}')
[[ "$digest" =~ ^sha256:[a-f0-9]{64}$ ]]
export PLAN_ACTOR_IMAGE="$image@$digest"

# Use the same restricted SPIFFE signer and API audience as the native project tools.
umask 077
mkdir -m 700 "$identity"
"${k[@]}" create namespace ate-project-tools
"${k[@]}" -n ate-system create token ate-client --duration=30m --audience=api.ate-system.svc > "$identity/token"
"${k[@]}" get clustertrustbundles.certificates.k8s.io -l podcert.ate.dev/canarying=live -o json |
  jq -er '.items[] | select(.spec.signerName=="servicedns.podcert.ate.dev/identity") | .spec.trustBundle' > "$identity/ca.pem"
mkdir -p substrate/cmd/tool-fixture
cp fixtures/substrate-project-tools/certificate.go substrate/cmd/tool-fixture/main.go
(cd substrate && go run ./cmd/tool-fixture)
"${k[@]}" -n ate-system port-forward --address 127.0.0.1 svc/api 17443:443 >"$identity/api.log" 2>&1 &
api=$!
"${k[@]}" -n ate-system port-forward --address 127.0.0.1 svc/atenet-router 18443:443 >"$identity/router.log" 2>&1 &
router=$!
for component in api router; do
  timeout 40 bash -ec 'until grep -q "^Forwarding from " "$1"; do sleep 1; done' bash "$identity/$component.log"
done

chrome=$(command -v google-chrome || command -v chromium)
pnpm exec tsx scripts/verify-plannotator-proxy.mts "$dir" 127.0.0.1 "$chrome" native
