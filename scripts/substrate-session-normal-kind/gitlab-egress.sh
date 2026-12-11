#!/usr/bin/env bash
set -euo pipefail

[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_OS:-}" == Linux ]]
kind_context=kind-ci-agent-smoke
[[ "$(kubectl config current-context)" == "$kind_context" ]]

# This fixture owns this provider's synthetic project credentials on a throwaway cluster.
fixture_namespace=sub-smoke
fixture_atespace=ci-agent-smoke
kubectl --context "$kind_context" create namespace "$fixture_namespace" --dry-run=client -o yaml |
  kubectl --context "$kind_context" apply -f -
fixture_secret=$(node -p 'require("node:crypto").randomBytes(24).toString("hex")')
fixture_basic=$(printf 'proof-reader:%s' "$fixture_secret" | base64 | tr -d '\n')
kubectl --context "$kind_context" -n "$fixture_namespace" create secret generic session-git \
  --from-literal "basic=$fixture_basic"
kubectl --context "$kind_context" -n ate-system patch configmap k8s-credential-provider-namespace-policy \
  --type merge -p "$(jq -n --arg space "$fixture_atespace" --arg namespace "$fixture_namespace" \
    '{data:{"namespace-policy.yaml":("policies:\n- atespace: " + $space + "\n  allowedNamespaces:\n  - " + $namespace + "\n")}}')"
kubectl --context "$kind_context" -n ate-system rollout restart deployment/k8s-credential-provider
kubectl --context "$kind_context" -n ate-system rollout status deployment/k8s-credential-provider --timeout=120s

# The synthetic Git endpoint checks exactly this value without printing it.
umask 077
printf '%s' "$fixture_basic" > "$RUNNER_TEMP/substrate-session-proof-git-basic"
