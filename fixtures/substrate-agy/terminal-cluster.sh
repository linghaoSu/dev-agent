#!/usr/bin/env bash
set -euo pipefail
[[ "$GITHUB_ACTIONS" == true && "$KUBECTL_CONTEXT" == kind-substrate-project-tools ]]
[[ "$KUBECONFIG" == "$RUNNER_TEMP/project-tools.kubeconfig" ]]
identity="$RUNNER_TEMP/tool-identity"
kubectl -n ate-system port-forward --address 127.0.0.1 svc/idp 19443:443 > "$identity/idp.log" 2>&1 &
idp=$!
trap 'kill "$idp" || true' EXIT
timeout 40 bash -ec 'until grep -q "^Forwarding from " "$1"; do sleep 1; done' bash "$identity/idp.log"
for document in .well-known/openid-configuration openid/v1/jwks; do
  curl --noproxy '*' --cacert "$identity/ca.pem" --connect-to idp.ate-system.svc:443:127.0.0.1:19443 \
    -fsS --max-time 30 "https://idp.ate-system.svc/$document" -o "$identity/${document##*/}.json"
done

# The only egress route connects to the disposable session intake on the Kind bridge.
kubectl -n ate-project-tools create -f - <<END
apiVersion: v1
kind: Service
metadata: {name: session}
spec:
  ports: [{name: http, protocol: TCP, port: 8067, targetPort: 8067}]
---
apiVersion: discovery.k8s.io/v1
kind: EndpointSlice
metadata:
  name: session-gateway
  labels: {kubernetes.io/service-name: session, endpointslice.kubernetes.io/managed-by: fixture}
addressType: IPv4
ports: [{name: http, protocol: TCP, port: 8067}]
endpoints:
- addresses: ["$AGY_HOST"]
  conditions: {ready: true}
END
pnpm exec tsx fixtures/docker-native-pty/verify-session.mts --agy-native
