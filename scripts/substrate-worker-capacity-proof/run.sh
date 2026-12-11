#!/usr/bin/env bash
set -euo pipefail

[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_OS:-}" == Linux ]]
[[ "$(kubectl config current-context)" == kind-ci-agent-smoke ]]
export SMOKE_CA="$RUNNER_TEMP/substrate-capacity-ca.pem" SMOKE_TOKEN="$RUNNER_TEMP/substrate-capacity.token"
umask 077

kubectl -n ate-system rollout status deployment/ate-api-server --timeout=240s
(cd .substrate-upstream && go build -o "$RUNNER_TEMP/kubectl-ate" ./cmd/kubectl-ate)
kubectl get clustertrustbundle -l 'podcert.ate.dev/canarying=live' \
  -o jsonpath='{range .items[?(@.spec.signerName=="servicedns.podcert.ate.dev/identity")]}{.spec.trustBundle}{"\n"}{end}' > "$SMOKE_CA"
grep -q 'BEGIN CERTIFICATE' "$SMOKE_CA"
kubectl -n ate-system create token ate-client --audience api.ate-system.svc > "$SMOKE_TOKEN"
ate="$RUNNER_TEMP/kubectl-ate"
"$ate" --token-file "$SMOKE_TOKEN" create atespace ci-agent-smoke
kubectl apply -f - <<'YAML'
apiVersion: ate.dev/v1
kind: WorkerPool
metadata:
  name: ci-agent-capacity
  namespace: ate-system
  labels: {proof.ci-agent.dev/role: capacity}
spec:
  replicas: 1
  workerImage: ghcr.io/agent-substrate/substrate/ateworker-gvisor@sha256:fd0c6a46d6c69d485856171e632906e774594bea9d00011a4d7038be3e084a2a
  sandboxClasses:
    - name: gvisor
  template:
    resources:
      requests: {cpu: 1200m, memory: 2Gi}
      limits: {cpu: 1200m, memory: 2Gi}
YAML
for (( attempt=1; attempt<=60; attempt++ )); do
  workers="$("$ate" --token-file "$SMOKE_TOKEN" get workers -l proof.ci-agent.dev/role=capacity)"
  if grep -qE 'ci-agent-capacity[[:space:]]+WORKER_STATE_ACTIVE' <<< "$workers"; then break; fi
  sleep 2
done
printf '%s\n' "$workers"
grep -qE 'ci-agent-capacity[[:space:]]+WORKER_STATE_ACTIVE' <<< "$workers"

kubectl -n ate-system port-forward service/api 18443:443 >"$RUNNER_TEMP/substrate-capacity-api.log" 2>&1 &
api_forward=$!
trap 'kill "$api_forward" 2>/dev/null || true; rm -f "$SMOKE_TOKEN"' EXIT
for (( attempt=1; attempt<=12; attempt++ )); do
  if grep -q 'Forwarding from 127.0.0.1:18443' "$RUNNER_TEMP/substrate-capacity-api.log"; then break; fi
  sleep 1
done
grep -q 'Forwarding from 127.0.0.1:18443' "$RUNNER_TEMP/substrate-capacity-api.log"
pnpm exec tsx scripts/substrate-worker-capacity-proof/driver.mts
