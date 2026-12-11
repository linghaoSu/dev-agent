#!/usr/bin/env bash
set -euo pipefail

[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_OS:-}" == Linux ]]
[[ "$(kubectl config current-context)" == kind-ci-agent-smoke ]]
export SMOKE_ATESPACE=ci-agent-smoke SMOKE_ACTOR=jwt-smoke
export SMOKE_NONCE="$(node -p 'require("node:crypto").randomUUID()')"
export SMOKE_CA="$RUNNER_TEMP/substrate-smoke-ca.pem" SMOKE_TOKEN="$RUNNER_TEMP/substrate-smoke.token"
umask 077

kubectl -n ate-system rollout status deployment/ate-api-server --timeout=240s
kubectl -n ate-system rollout status deployment/ate-idp-server --timeout=240s
(cd .substrate-upstream && go build -o "$RUNNER_TEMP/kubectl-ate" ./cmd/kubectl-ate)
kubectl get clustertrustbundle -l 'podcert.ate.dev/canarying=live' \
  -o jsonpath='{range .items[?(@.spec.signerName=="servicedns.podcert.ate.dev/identity")]}{.spec.trustBundle}{"\n"}{end}' > "$SMOKE_CA"
grep -q 'BEGIN CERTIFICATE' "$SMOKE_CA"
kubectl -n ate-system create token ate-client --audience api.ate-system.svc > "$SMOKE_TOKEN"
"$RUNNER_TEMP/kubectl-ate" --token-file "$SMOKE_TOKEN" create atespace "$SMOKE_ATESPACE"
kubectl apply -f - <<'EOF'
apiVersion: ate.dev/v1
kind: WorkerPool
metadata:
  name: ci-agent-smoke
  namespace: ate-system
spec:
  replicas: 1
  workerImage: ghcr.io/agent-substrate/substrate/ateworker-gvisor@sha256:fd0c6a46d6c69d485856171e632906e774594bea9d00011a4d7038be3e084a2a
  sandboxClasses:
    - name: gvisor
EOF
for (( attempt=1; attempt<=60; attempt++ )); do
  workers="$("$RUNNER_TEMP/kubectl-ate" --token-file "$SMOKE_TOKEN" get workers)"
  if grep -qE 'ci-agent-smoke[[:space:]]+WORKER_STATE_ACTIVE' <<< "$workers"; then break; fi
  sleep 2
done
printf '%s\n' "$workers"
grep -qE 'ci-agent-smoke[[:space:]]+WORKER_STATE_ACTIVE' <<< "$workers"

kubectl create namespace sub-smoke
kubectl -n sub-smoke create configmap receipt-code --from-file=scripts/codex-runner-proof/receiver.mjs
kubectl apply -f - <<EOF
apiVersion: apps/v1
kind: Deployment
metadata:
  name: receipt
  namespace: sub-smoke
spec:
  replicas: 1
  selector:
    matchLabels: {app: receipt}
  template:
    metadata:
      labels: {app: receipt}
    spec:
      automountServiceAccountToken: false
      containers:
        - name: receipt
          image: docker.io/library/node@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498
          command: ["node", "/fixture/receiver.mjs"]
          ports:
            - containerPort: 7070
          readinessProbe:
            httpGet: {path: /health, port: 7070}
          env:
            - {name: NODE_EXTRA_CA_CERTS, value: /issuer/trust-bundle.pem}
            - {name: SMOKE_ISSUER, value: "https://idp.ate-system.svc"}
            - {name: SMOKE_NONCE, value: "$SMOKE_NONCE"}
            - {name: SMOKE_ATESPACE, value: "$SMOKE_ATESPACE"}
            - {name: SMOKE_ACTOR, value: "$SMOKE_ACTOR"}
          volumeMounts:
            - {name: fixture, mountPath: /fixture, readOnly: true}
            - {name: issuer, mountPath: /issuer, readOnly: true}
      volumes:
        - name: fixture
          configMap: {name: receipt-code}
        - name: issuer
          projected:
            sources:
              - clusterTrustBundle:
                  signerName: servicedns.podcert.ate.dev/identity
                  labelSelector:
                    matchLabels: {podcert.ate.dev/canarying: live}
                  path: trust-bundle.pem
---
apiVersion: v1
kind: Service
metadata:
  name: receipt
  namespace: sub-smoke
spec:
  selector: {app: receipt}
  ports:
    - {port: 7070, targetPort: 7070}
---
apiVersion: v1
kind: Service
metadata:
  name: receipt-denied
  namespace: sub-smoke
spec:
  selector: {app: receipt}
  ports:
    - {port: 7070, targetPort: 7070}
EOF

kubectl -n sub-smoke rollout status deployment/receipt --timeout=180s
kubectl -n sub-smoke get endpointslice -l kubernetes.io/service-name=receipt-denied -o json |
  jq -e 'any(.items[].endpoints[]; .conditions.ready)' >/dev/null
kubectl -n ate-system port-forward service/api 18443:443 >"$RUNNER_TEMP/substrate-smoke-api.log" 2>&1 &
api_forward=$!
kubectl -n sub-smoke port-forward service/receipt 17070:7070 >"$RUNNER_TEMP/substrate-smoke-receipt.log" 2>&1 &
receipt_forward=$!
trap 'kill "$api_forward" "$receipt_forward" 2>/dev/null || true; rm -f "$SMOKE_TOKEN"' EXIT
curl --fail --silent --show-error --retry 12 --retry-connrefused --retry-delay 1 http://127.0.0.1:17070/health
for (( attempt=1; attempt<=12; attempt++ )); do
  if grep -q 'Forwarding from 127.0.0.1:18443' "$RUNNER_TEMP/substrate-smoke-api.log"; then break; fi
  sleep 1
done
grep -q 'Forwarding from 127.0.0.1:18443' "$RUNNER_TEMP/substrate-smoke-api.log"
docker build -t localhost:5001/ci-agent-codex-probe:smoke -f docker/substrate-codex-runner.Dockerfile .
docker push localhost:5001/ci-agent-codex-probe:smoke
SMOKE_IMAGE="$(docker image inspect --format '{{index .RepoDigests 0}}' localhost:5001/ci-agent-codex-probe:smoke)" \
  pnpm exec tsx scripts/codex-runner-proof/gvisor.mjs
