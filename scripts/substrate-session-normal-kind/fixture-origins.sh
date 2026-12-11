#!/usr/bin/env bash
set -euo pipefail

[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_OS:-}" == Linux ]]
kind_context=kind-ci-agent-smoke
[[ "$(kubectl config current-context)" == "$kind_context" ]]
fixture_root="$RUNNER_TEMP/substrate-session-proof-origins"
intake_host=proof.intake.session.ci.example.invalid
gitlab_host=proof.gitlab.session.ci.example.invalid
umask 077
mkdir "$fixture_root"
openssl req -x509 -newkey rsa:2048 -sha256 -nodes -days 1 -subj '/CN=Synthetic Session proof CA' \
  -keyout "$fixture_root/ca.key" -out "$fixture_root/ca.pem" >/dev/null 2>&1
openssl req -new -newkey rsa:2048 -nodes -subj "/CN=$intake_host" \
  -keyout "$fixture_root/server-key.pem" -out "$fixture_root/request.csr" >/dev/null 2>&1
printf 'subjectAltName=DNS:%s,DNS:%s\nextendedKeyUsage=serverAuth\n' "$intake_host" "$gitlab_host" > "$fixture_root/extensions"
openssl x509 -req -in "$fixture_root/request.csr" -CA "$fixture_root/ca.pem" -CAkey "$fixture_root/ca.key" \
  -CAcreateserial -days 1 -sha256 -extfile "$fixture_root/extensions" -out "$fixture_root/server-cert.pem" >/dev/null 2>&1
rm -f "$fixture_root/ca.key" "$fixture_root/request.csr"

# DNS names with five dots are queried directly with Kubernetes' ndots:5.
# Keep the exact application hostname and TLS identity even though both addresses are synthetic services.
corefile=$(kubectl --context "$kind_context" -n kube-system get configmap coredns -o jsonpath='{.data.Corefile}')
rewritten=$(printf '%s\n' "$corefile" | awk -v intake="$intake_host" -v gitlab="$gitlab_host" '
  !written && /^\.:53 \{/ {
    print; print "    rewrite name exact " intake " receipt.sub-smoke.svc.cluster.local";
    print "    rewrite name exact " gitlab " gitlab.sub-smoke.svc.cluster.local"; written=1; next;
  }
  {print}
  END {if (!written) exit 1}
')
kubectl --context "$kind_context" -n kube-system patch configmap coredns --type merge \
  -p "$(jq -n --arg corefile "$rewritten" '{data:{Corefile:$corefile}}')"
kubectl --context "$kind_context" -n kube-system rollout restart deployment/coredns
kubectl --context "$kind_context" -n kube-system rollout status deployment/coredns --timeout=120s

# The upstream Kind TLS fixture has already installed e2e-egress-upstream-roots.
# Add this fixture's private CA without altering other trusted roots or routing rules.
kubectl --context "$kind_context" -n ate-system create configmap session-proof-origin-ca \
  --from-file "fixture-ca.pem=$fixture_root/ca.pem"
kubectl --context "$kind_context" -n ate-system patch deployment atenet-egress --type strategic -p '
spec:
  template:
    spec:
      initContainers:
        - name: e2e-egress-upstream-roots
          command:
            - sh
            - -ec
            - cat /etc/ssl/certs/ca-certificates.crt /run/servicedns.podcert.ate.dev/trust-bundle.pem /run/session-proof-ca/fixture-ca.pem > /run/e2e-egress-roots/ca-certificates.crt
          volumeMounts:
            - name: session-proof-origin-ca
              mountPath: /run/session-proof-ca
              readOnly: true
      volumes:
        - name: session-proof-origin-ca
          configMap:
            name: session-proof-origin-ca
'
kubectl --context "$kind_context" -n ate-system rollout status deployment/atenet-egress --timeout=120s
kubectl --context "$kind_context" -n sub-smoke create secret tls session-proof-origin-tls \
  --cert "$fixture_root/server-cert.pem" --key "$fixture_root/server-key.pem"
rm -f "$fixture_root/server-key.pem"
