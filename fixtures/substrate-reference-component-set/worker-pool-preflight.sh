#!/usr/bin/env bash
set -euo pipefail
contract=$1
fixture=$(mktemp -d)
trap 'rm -rf -- "$fixture"' EXIT
export FIXTURE_WORKER_POOL="$fixture"
export PATH="$fixture:$PATH"

cat >"$fixture/kubectl" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
[[ $1 == --context=fixture-context && $2 == --namespace=fixture-workers && $3 == --request-timeout=10s ]]
shift 3
case "$*" in
  'get workerpools.ate.dev/fixture-pool -o json') cat "$FIXTURE_WORKER_POOL/pool.json" ;;
  'get pods --selector=ate.dev/worker-pool=fixture-pool -o json') cat "$FIXTURE_WORKER_POOL/pods.json" ;;
  *) exit 2 ;;
esac
SH
chmod +x "$fixture/kubectl"

manifest=$(jq -er .manifestDigest "$contract")
config=$(jq -er .configDigest "$contract")
ref="example.invalid/synthetic-gvisor@$manifest"
jq -n --arg ref "$ref" '
  {spec: {replicas: 2, sandboxClass: "gvisor", workerImage: $ref}}
' >"$fixture/pool.json"
jq -n --arg ref "$ref" --arg config "$config" '
  def pod($pool; $id): {
    metadata: {labels: {"ate.dev/worker-pool": $pool}},
    spec: {containers: [{name: "ateom", image: $ref}]},
    status: {
      conditions: [{type: "Ready", status: "True"}],
      containerStatuses: [{name: "ateom", ready: true, imageID: $id}]
    }
  };
  {items: [
    pod("fixture-pool"; $ref),
    pod("fixture-pool"; "containerd://" + $config),
    pod("another-pool"; "old-image")
  ]}
' >"$fixture/pods.json"

check_pool() {
  bash scripts/verify-substrate-reference-runtime.sh \
    --worker-pool fixture-context fixture-workers fixture-pool "$contract"
}
report=$(check_pool)
jq -e '.workerPoolImageMatches and .desiredPods == 2 and .observedPods == 2 and .verifiedPods == 2' <<<"$report"

jq '.items[1].status.containerStatuses[0].imageID = "old-image"' "$fixture/pods.json" >"$fixture/mixed.json"
mv "$fixture/mixed.json" "$fixture/pods.json"
if report=$(check_pool); then
  echo 'The preflight accepted a stale runtime image in the nominated pool' >&2
  exit 1
fi
jq -e '.workerPoolImageMatches and .readyPods == 2 and .matchingRuntimeImages == 1 and .verifiedPods == 1' <<<"$report"

jq '.spec.workerImage = "example.invalid/synthetic-gvisor:old"' "$fixture/pool.json" >"$fixture/old.json"
mv "$fixture/old.json" "$fixture/pool.json"
if report=$(check_pool); then
  echo 'The preflight accepted an incompatible WorkerPool declaration' >&2
  exit 1
fi
jq -e '.workerPoolImageMatches == false and .matchingPodDeclarations == 0' <<<"$report"
echo 'Nominated gVisor pool preflight verified both digest forms and rejected stale runtime and declared images'
