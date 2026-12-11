#!/usr/bin/env bash
set -euo pipefail

[[ ${GITHUB_ACTIONS:-} == true ]] || exit 2
image=$1
scratch=$(mktemp -d)
cluster=ax-scale-${GITHUB_RUN_ID:?}-${GITHUB_RUN_ATTEMPT:?}
fixture=$(cd -- "$(dirname -- "$0")" && pwd)
kube=(kubectl --kubeconfig "$scratch/kubeconfig" --context "kind-$cluster")
cleanup() {
  kind delete cluster --name "$cluster" --kubeconfig "$scratch/kubeconfig" || true
  rm -rf -- "$scratch"
}
trap cleanup EXIT

kind create cluster --name "$cluster" --kubeconfig "$scratch/kubeconfig" --wait 120s \
  --image kindest/node:v1.36.1@sha256:3489c7674813ba5d8b1a9977baea8a6e553784dab7b84759d1014dbd78f7ebd5
"${kube[@]}" version -o json | jq -e '.serverVersion.gitVersion == "v1.36.1"'
curl --fail --silent --show-error --location --retry 2 --max-time 60 \
  'https://raw.githubusercontent.com/agent-substrate/substrate/944abe3278b895ccbf5d45555a49dd0f2f6ceae7/manifests/ate-install/generated/ate.dev_workerpools.yaml' \
  -o "$scratch/workerpools.yaml"
echo "206ba9ef504f7b7be2624c99a1daf97b9bfddd6719be2212ac3bbce85a33f421  $scratch/workerpools.yaml" | sha256sum -c -
"${kube[@]}" apply -f "$scratch/workerpools.yaml"
"${kube[@]}" wait --for=condition=Established crd/workerpools.ate.dev --timeout=45s
"${kube[@]}" create namespace scoped
"${kube[@]}" apply -f "$fixture/permissions.yaml"
for pool in pool outside; do
  "${kube[@]}" apply -f - <<EOF
apiVersion: ate.dev/v1alpha1
kind: WorkerPool
metadata: { namespace: scoped, name: $pool }
spec: { replicas: 3, workerImage: "fixture.invalid/worker:unstarted" }
EOF
done

mkdir -p "$scratch/client"
"${kube[@]}" -n scoped create token worker-pool-reader --duration=10m > "$scratch/client/read.token"
"${kube[@]}" -n scoped create token worker-pool-scale --duration=10m > "$scratch/client/write.token"
"${kube[@]}" config view --raw --minify -o json | jq -r '.clusters[0].cluster["certificate-authority-data"]' | base64 -d > "$scratch/client/ca.pem"
"${kube[@]}" config view --minify -o json | jq -er '.clusters[0].cluster.server' > "$scratch/client/origin"
openssl rand -hex 32 > "$scratch/client/unused-relay.token"

docker run --rm --network host -v "$scratch/client:/fixture-config" -v "$fixture:/fixture:ro" "$image" \
  pnpm --filter @ci-agent/server exec tsx /fixture/probe.mts
"${kube[@]}" -n scoped get workerpools.ate.dev -o json | jq -er '[.items[] | [.metadata.name,.spec.replicas]] | sort | . == [["outside",3],["pool",5]]'
