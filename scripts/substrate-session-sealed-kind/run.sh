#!/usr/bin/env bash
set -euo pipefail

[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_OS:-}" == Linux ]]
[[ "$(kubectl config current-context)" == kind-ci-agent-smoke ]]
export SMOKE_NONCE="$(node -p 'require("node:crypto").randomUUID()')"
export SMOKE_CA="$RUNNER_TEMP/substrate-session-proof-ca.pem" SMOKE_TOKEN="$RUNNER_TEMP/substrate-session-proof.token"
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

stock=localhost:5001/ci-agent-session-codex:stock
session_base=localhost:5001/ci-agent-session-codex:runtime
session=localhost:5001/ci-agent-session-codex:proof
checkout=localhost:5001/ci-agent-session-checkout:smoke
receiver=localhost:5001/ci-agent-session-proof-receiver:smoke
docker build -t "$stock" -f docker/substrate-codex-runner.Dockerfile .
docker build --build-arg "CODEX_BASE=$stock" -t "$session_base" -f docker/substrate-codex-session.Dockerfile .
docker build --build-arg "SESSION_BASE=$session_base" -t "$session" -f scripts/substrate-session-sealed-kind/census.Dockerfile .
docker build -t "$checkout" -f docker/substrate-review-checkout.Dockerfile .
docker build -t "$receiver" -f scripts/substrate-session-sealed-kind/receiver.Dockerfile .
for image in "$session" "$checkout" "$receiver"; do docker push "$image"; done
SMOKE_RUNNER="$(docker image inspect --format '{{index .RepoDigests 0}}' "$session")"
SMOKE_CHECKOUT="$(docker image inspect --format '{{index .RepoDigests 0}}' "$checkout")"
SMOKE_SESSION_KEY="$(node -p 'require("node:crypto").randomBytes(32).toString("hex")')"
fixture_password="$(node -p 'require("node:crypto").randomBytes(24).toString("hex")')"
export SMOKE_RUNNER SMOKE_CHECKOUT SMOKE_SESSION_KEY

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
            - {name: SMOKE_SESSION_KEY, value: "$SMOKE_SESSION_KEY"}
            - {name: DATABASE_URL, value: "postgresql://postgres:$fixture_password@127.0.0.1:5432/postgres?schema=public"}
          volumeMounts:
            - {name: issuer, mountPath: /issuer, readOnly: true}
        - name: database
          image: postgres:17
          env:
            - {name: POSTGRES_PASSWORD, value: "$fixture_password"}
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
kubectl -n ate-system port-forward service/api 18443:443 >"$RUNNER_TEMP/substrate-session-proof-api.log" 2>&1 &
api_forward=$!
kubectl -n sub-smoke port-forward service/receipt 17070:443 >"$RUNNER_TEMP/substrate-session-proof-receipt.log" 2>&1 &
receipt_forward=$!
kubectl -n ate-system port-forward service/atenet-router 19443:443 >"$RUNNER_TEMP/substrate-session-proof-router.log" 2>&1 &
router_forward=$!
trap 'kill "$api_forward" "$receipt_forward" "$router_forward" 2>/dev/null || true; rm -f "$SMOKE_TOKEN" "$RUNNER_TEMP/substrate-router-client.pem"' EXIT
curl --noproxy '*' --resolve receipt.sub-smoke.svc:17070:127.0.0.1 --cacert "$SMOKE_CA" \
  --fail --silent --show-error --retry 12 --retry-connrefused --retry-delay 1 \
  https://receipt.sub-smoke.svc:17070/health
for (( attempt=1; attempt<=12; attempt++ )); do
  if grep -q 'Forwarding from 127.0.0.1:18443' "$RUNNER_TEMP/substrate-session-proof-api.log"; then break; fi
  sleep 1
done
grep -q 'Forwarding from 127.0.0.1:18443' "$RUNNER_TEMP/substrate-session-proof-api.log"
kubectl apply -f - <<YAML
apiVersion: v1
kind: Namespace
metadata: {name: ate-e2e-router-client}
---
apiVersion: v1
kind: ServiceAccount
metadata: {name: router-client, namespace: ate-e2e-router-client}
---
apiVersion: v1
kind: Pod
metadata: {name: proof-client, namespace: ate-e2e-router-client}
spec:
  serviceAccountName: router-client
  automountServiceAccountToken: false
  containers:
    - name: client
      image: $receiver
      command: [node, -e, 'setInterval(() => {}, 30000)']
      volumeMounts:
        - {name: identity, mountPath: /identity, readOnly: true}
  volumes:
    - name: identity
      projected:
        sources:
          - podCertificate:
              signerName: podidentity.podcert.ate.dev/identity
              keyType: ECDSAP256
              credentialBundlePath: client.pem
YAML
kubectl -n ate-e2e-router-client wait --for=condition=Ready pod/proof-client --timeout=120s
export SMOKE_ROUTER_CLIENT="$RUNNER_TEMP/substrate-router-client.pem"
kubectl -n ate-e2e-router-client exec proof-client -- cat /identity/client.pem >"$SMOKE_ROUTER_CLIENT"
grep -q 'BEGIN CERTIFICATE' "$SMOKE_ROUTER_CLIENT"
echo "127.0.0.1 atenet-router.ate-system.svc" | sudo tee -a /etc/hosts >/dev/null
# Verify the allowlisted client reaches the router before starting an Actor.
# No targeting header makes the router itself reject this request.
curl --noproxy '*' --resolve atenet-router.ate-system.svc:19443:127.0.0.1 --cacert "$SMOKE_CA" \
  --cert "$SMOKE_ROUTER_CLIENT" --key "$SMOKE_ROUTER_CLIENT" --connect-timeout 3 --max-time 8 \
  --retry 12 --retry-connrefused --retry-delay 1 --silent --show-error --output /dev/null \
  --write-out 'Router discovery response %{http_code}\n' https://atenet-router.ate-system.svc:19443/
pnpm exec tsx scripts/substrate-session-sealed-kind/driver.mts
