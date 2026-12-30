#!/usr/bin/env bash
# Route the disposable Actor's model requests to the same test server as Docker.
set -euo pipefail
[[ "$GITHUB_ACTIONS" == true && "$KUBECTL_CONTEXT" == kind-substrate-project-tools ]]
[[ "$KUBECONFIG" == "$RUNNER_TEMP/project-tools.kubeconfig" ]]
k=(kubectl --context "$KUBECTL_CONTEXT")
identity="$RUNNER_TEMP/tool-identity"
usage_host=$(docker network inspect kind | jq -er '.[0].IPAM.Config | map(.Gateway|select(type=="string" and test("^[0-9.]+$"))) | first')
export USAGE_HOST="$usage_host"
"${k[@]}" -n ate-system port-forward --address 127.0.0.1 svc/idp 19443:443 > "$identity/idp.log" 2>&1 &
idp=$!
trap 'kill "$idp" 2>/dev/null || true' EXIT
timeout 40 bash -ec 'until grep -q "^Forwarding from " "$1"; do sleep 1; done' bash "$identity/idp.log"
for document in .well-known/openid-configuration openid/v1/jwks; do
  curl --noproxy '*' --cacert "$identity/ca.pem" --connect-to idp.ate-system.svc:443:127.0.0.1:19443 \
    -fsS --max-time 30 "https://idp.ate-system.svc/$document" -o "$identity/${document##*/}.json"
done
jq -e '.issuer | startswith("https://")' "$identity/openid-configuration.json"
jq -e '.keys | length > 0' "$identity/jwks.json"
"${k[@]}" -n ate-project-tools create -f - <<END
apiVersion: v1
kind: Service
metadata:
  name: usage
spec:
  ports:
  - name: http
    protocol: TCP
    port: 8067
    targetPort: 8067
---
apiVersion: discovery.k8s.io/v1
kind: EndpointSlice
metadata:
  name: usage-gateway
  labels:
    kubernetes.io/service-name: usage
    endpointslice.kubernetes.io/managed-by: fixture
addressType: IPv4
ports:
- name: http
  protocol: TCP
  port: 8067
endpoints:
- addresses: ["$usage_host"]
  conditions:
    ready: true
END
if [[ "${METER_WORKER:-}" == substrate ]]; then
  pnpm exec vitest run --reporter=verbose tests/worker-metering.integration.test.ts
else
  pnpm exec vitest run --reporter=verbose tests/native-credential-reservation.integration.test.ts -t 'cancellation and failed attempts'
fi
