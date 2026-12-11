#!/usr/bin/env bash
set -euo pipefail

[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_OS:-}" == Linux ]]
[[ "$(kubectl config current-context)" == kind-ci-agent-smoke ]]
export SMOKE_NONCE="$(node -p 'require("node:crypto").randomUUID()')"
export SMOKE_CA="$RUNNER_TEMP/substrate-manager-proof-ca.pem" SMOKE_TOKEN="$RUNNER_TEMP/substrate-manager-proof.token"
umask 077

kubectl -n ate-system rollout status deployment/ate-api-server --timeout=240s
kubectl -n ate-system rollout status deployment/ate-idp-server --timeout=240s
(cd .substrate-upstream && KIND_CLUSTER_NAME=ci-agent-smoke bash hack/setup-e2e-egress-tls-kind.sh)
(cd .substrate-upstream && go build -o "$RUNNER_TEMP/kubectl-ate" ./cmd/kubectl-ate)
kubectl get clustertrustbundle -l 'podcert.ate.dev/canarying=live' \
  -o jsonpath='{range .items[?(@.spec.signerName=="servicedns.podcert.ate.dev/identity")]}{.spec.trustBundle}{"\n"}{end}' > "$SMOKE_CA"
grep -q 'BEGIN CERTIFICATE' "$SMOKE_CA"
kubectl -n ate-system create token ate-client --audience api.ate-system.svc > "$SMOKE_TOKEN"
export SMOKE_ATE="$RUNNER_TEMP/kubectl-ate"
ate="$SMOKE_ATE"
"$ate" --token-file "$SMOKE_TOKEN" create atespace ci-agent-smoke
kubectl apply -f - <<'YAML'
apiVersion: ate.dev/v1
kind: WorkerPool
metadata:
  name: ci-agent-smoke
  namespace: ate-system
  labels: {proof.ci-agent.dev/role: review-manager}
spec:
  replicas: 1
  workerImage: ghcr.io/agent-substrate/substrate/ateworker-gvisor@sha256:fd0c6a46d6c69d485856171e632906e774594bea9d00011a4d7038be3e084a2a
  sandboxClasses:
    - name: gvisor
YAML
for (( attempt=1; attempt<=60; attempt++ )); do
  workers="$("$ate" --token-file "$SMOKE_TOKEN" get workers)"
  if grep -qE 'ci-agent-smoke[[:space:]]+WORKER_STATE_ACTIVE' <<< "$workers"; then break; fi
  sleep 2
done
grep -qE 'ci-agent-smoke[[:space:]]+WORKER_STATE_ACTIVE' <<< "$workers"

manager=localhost:5001/ci-agent-review-manager:smoke
runner=localhost:5001/ci-agent-review-runner:smoke
browser_codex=localhost:5001/ci-agent-review-browser-client:smoke
browser=localhost:5001/ci-agent-review-browser:smoke
checkout=localhost:5001/ci-agent-review-checkout:smoke
receiver=localhost:5001/ci-agent-review-receiver:smoke
docker build -t "$manager" -f docker/substrate-review-manager.Dockerfile .
docker build --target substrate-codex -t "$runner" -f docker/substrate-codex-runner.Dockerfile .
docker build --target substrate-codex-playwright-client -t "$browser_codex" -f docker/substrate-codex-runner.Dockerfile .
docker build --target substrate-playwright -t "$browser" -f docker/runner.Dockerfile .
docker build -t "$checkout" -f docker/substrate-review-checkout.Dockerfile .
docker build -t "$receiver" -f scripts/substrate-review-browser-variants/receiver.Dockerfile .
for image in "$manager" "$runner" "$browser_codex" "$browser" "$checkout" "$receiver"; do docker push "$image"; done
SMOKE_MANAGER="$(docker image inspect --format '{{index .RepoDigests 0}}' "$manager")"
SMOKE_RUNNER="$(docker image inspect --format '{{index .RepoDigests 0}}' "$runner")"
SMOKE_CHECKOUT="$(docker image inspect --format '{{index .RepoDigests 0}}' "$checkout")"
SMOKE_BROWSER_CODEX="$(docker image inspect --format '{{index .RepoDigests 0}}' "$browser_codex")"
SMOKE_BROWSER="$(docker image inspect --format '{{index .RepoDigests 0}}' "$browser")"
export SMOKE_MANAGER SMOKE_RUNNER SMOKE_CHECKOUT SMOKE_BROWSER_CODEX SMOKE_BROWSER

kubectl create namespace sub-smoke
kubectl apply -f - <<YAML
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
          image: $receiver
          ports:
            - containerPort: 7070
          readinessProbe:
            httpGet: {path: /health, port: 7070, scheme: HTTPS}
          env:
            - {name: NODE_EXTRA_CA_CERTS, value: /issuer/trust-bundle.pem}
            - {name: SMOKE_NONCE, value: "$SMOKE_NONCE"}
          volumeMounts:
            - {name: issuer, mountPath: /issuer, readOnly: true}
      volumes:
        - name: issuer
          projected:
            sources:
              - podCertificate:
                  signerName: servicedns.podcert.ate.dev/identity
                  keyType: ECDSAP256
                  credentialBundlePath: credential-bundle.pem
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
    - {port: 443, targetPort: 7070, appProtocol: https}
YAML
kubectl -n sub-smoke rollout status deployment/receipt --timeout=180s
kubectl -n ate-system port-forward service/api 18443:443 >"$RUNNER_TEMP/substrate-manager-proof-api.log" 2>&1 &
api_forward=$!
kubectl -n sub-smoke port-forward service/receipt 17070:443 >"$RUNNER_TEMP/substrate-manager-proof-receipt.log" 2>&1 &
receipt_forward=$!
trap 'kill "$api_forward" "$receipt_forward" 2>/dev/null || true; rm -f "$SMOKE_TOKEN"' EXIT
curl --noproxy '*' --resolve receipt.sub-smoke.svc:17070:127.0.0.1 --cacert "$SMOKE_CA" \
  --fail --silent --show-error --retry 12 --retry-connrefused --retry-delay 1 \
  https://receipt.sub-smoke.svc:17070/health
for (( attempt=1; attempt<=12; attempt++ )); do
  if grep -q 'Forwarding from 127.0.0.1:18443' "$RUNNER_TEMP/substrate-manager-proof-api.log"; then break; fi
  sleep 1
done
grep -q 'Forwarding from 127.0.0.1:18443' "$RUNNER_TEMP/substrate-manager-proof-api.log"
pnpm exec tsx scripts/substrate-review-browser-variants/driver.mts
