#!/usr/bin/env bash
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_OS:-}" == Linux ]]
[[ "$(kubectl config current-context)" == kind-ci-agent-smoke ]]
umask 077
export PROOF_CA="$RUNNER_TEMP/control-proof-ca.pem" PROOF_TOKEN="$RUNNER_TEMP/control-proof.token"
export PROOF_BAD_TOKEN="$RUNNER_TEMP/control-proof-wrong-audience.token"
operator="$RUNNER_TEMP/control-proof-operator.token"
namespace=control-token-proof
issuing_user=control-proof-token-issuer
audience=api.ate-system.svc
forward_pid=
trap 'if [[ -n "$forward_pid" ]]; then kill "$forward_pid" 2>/dev/null || true; fi; rm -f "$operator" "$PROOF_TOKEN" "$PROOF_BAD_TOKEN"' EXIT

kubectl -n ate-system rollout status deployment/ate-api-server --timeout=240s
(cd .substrate-upstream && go build -o "$RUNNER_TEMP/kubectl-ate" ./cmd/kubectl-ate)
kubectl get clustertrustbundle -l 'podcert.ate.dev/canarying=live' \
  -o jsonpath='{range .items[?(@.spec.signerName=="servicedns.podcert.ate.dev/identity")]}{.spec.trustBundle}{"\n"}{end}' > "$PROOF_CA"
grep -q 'BEGIN CERTIFICATE' "$PROOF_CA"
kubectl -n ate-system create token ate-client --audience "$audience" > "$operator"
"$RUNNER_TEMP/kubectl-ate" --token-file "$operator" create atespace control-proof-owned
"$RUNNER_TEMP/kubectl-ate" --token-file "$operator" create atespace control-proof-unrelated
kubectl create namespace "$namespace"
kubectl -n "$namespace" create serviceaccount client
kubectl -n "$namespace" create serviceaccount unrelated
kubectl apply -f - <<EOF_POLICY
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: {name: request-one-token, namespace: $namespace}
rules:
  - apiGroups: [""]
    resources: [serviceaccounts/token]
    resourceNames: [client]
    verbs: [create]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: {name: request-one-token, namespace: $namespace}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: Role, name: request-one-token}
subjects:
  - {apiGroup: rbac.authorization.k8s.io, kind: User, name: $issuing_user}
EOF_POLICY
printf 'bindings:\n- role: editor\n  members: [user:system:serviceaccount:%s:client]\n' "$namespace" \
  > "$RUNNER_TEMP/control-proof-access.yaml"
"$RUNNER_TEMP/kubectl-ate" --token-file "$operator" create access-policy -a control-proof-owned -f "$RUNNER_TEMP/control-proof-access.yaml"
can_i() { kubectl --as "$issuing_user" auth can-i "$@" -n "$namespace"; }
[[ "$(can_i create serviceaccounts/client --subresource token)" == yes ]]
[[ "$(can_i create serviceaccounts/unrelated --subresource token)" == no ]]
[[ "$(can_i list secrets)" == no ]]
if kubectl --as "$issuing_user" -n "$namespace" create token unrelated --audience "$audience" > /dev/null 2>&1; then
  printf '%s\n' 'Issuer unexpectedly minted an unrelated ServiceAccount token.' >&2
  exit 1
fi
token() {
  kubectl --as "$issuing_user" -n "$namespace" create token client --audience "$1" --duration=10m
}
token "$audience" > "$PROOF_TOKEN"
token incompatible-audience > "$PROOF_BAD_TOKEN"
kubectl -n ate-system port-forward service/api 18443:443 > "$RUNNER_TEMP/control-proof-forward.log" 2>&1 &
forward_pid=$!
for (( attempt=1; attempt<=20; attempt++ )); do
  if grep -q 'Forwarding from 127.0.0.1:18443' "$RUNNER_TEMP/control-proof-forward.log"; then break; fi
  sleep 1
done
grep -q 'Forwarding from 127.0.0.1:18443' "$RUNNER_TEMP/control-proof-forward.log"
pnpm exec tsx scripts/substrate-control-token-proof/drive.mjs
