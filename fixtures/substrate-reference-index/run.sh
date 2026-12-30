#!/usr/bin/env bash
set -euo pipefail
if [[ "${GITHUB_ACTIONS:-}" != true || "${KUBECTL_CONTEXT:-}" != kind-ax-reference-oci ]]; then
  echo 'Requires the isolated GitHub Kind fixture' >&2
  exit 2
fi
fixture="$(cd -- "$(dirname -- "$0")" && pwd)"
project="$(cd -- "$fixture/../.." && pwd)"
cd "$project"
out="$RUNNER_TEMP/reference-index"
mkdir -p "$out"
node "$fixture/prepare.mjs" "$out"

readonly registry=localhost:5001/reference-vue-index
readonly runner=ghcr.io/linghaosu/dev-agent-runner@sha256:6e97d40c77eb98bb42ee6de032f66992ea54b14cb9cc568e0dbe1c54cd6d814b
docker build --platform linux/amd64 --build-arg "RUNNER_IMAGE=$runner" -t "$registry:fixture" "$out/image"
printf 'Reference host CPUs: %s\n' "$(nproc)"
TIMEFORMAT='Docker reference including container startup and removal: %3R s'
time docker run --rm --network none --read-only \
  --mount "type=bind,source=$out/image,target=/mnt/ate-reference,readonly" \
  --tmpfs /mnt/ate-reference-output:rw \
  --entrypoint /usr/local/bin/node "$registry:fixture" /opt/reference-index/index.mjs docker > "$out/docker.log"
head -n 1 "$out/docker.log" > "$out/docker.json"
tail -n 1 "$out/docker.log" | base64 --decode | gzip -dc > "$out/docker-review.json"

# A wrong dependency identity must fail before touching the reference tree.
mkdir -p "$out/wrong/trees"
jq '.lock = "different-lock"' "$out/image/trees/identity.json" > "$out/wrong/trees/identity.json"
if docker run --rm --network none --read-only \
  --mount "type=bind,source=$out/wrong,target=/mnt/ate-reference,readonly" \
  --tmpfs /mnt/ate-reference-output:rw \
  --entrypoint /usr/local/bin/node "$registry:fixture" /opt/reference-index/index.mjs docker > "$out/wrong.log" 2>&1; then
  echo 'Wrong reference identity was accepted' >&2
  exit 1
fi
grep -F 'fixed reference identity differs' "$out/wrong.log"

# The matching verified component set starts the same loopback Kind cluster
# used by #31. Keep its original mount/inventory check as the first run.
SUBSTRATE_BUILD_MODE=verify-read-only-volume-oci bash scripts/build-substrate-images.sh
bash scripts/verify-substrate-reference-runtime.sh

mkdir "$out/router-build"
cp -R scripts "$out/router-build/scripts"
SUBSTRATE_BUILD_MODE=verify-atenet-ingress-oci bash "$out/router-build/scripts/build-substrate-images.sh"
source "$fixture/preparer-ingress.sh"
preparer_forward_pid=""
trap 'result=$?
  if [[ "$result" -ne 0 && -n "$preparer_forward_pid" ]]; then
    kubectl --context "$KUBECTL_CONTEXT" -n ate-system --request-timeout=10s logs deployment/reference-preparer-router --all-containers --tail=80 \
      > "$out/preparer-router-failure.log" 2>&1 || true
  fi
  if [[ -n "$preparer_forward_pid" ]]; then kill "$preparer_forward_pid" 2>/dev/null || true; fi
  if [[ -n "${SUBSTRATE_PREPARER_TLS_DIR:-}" ]]; then rm -rf -- "$SUBSTRATE_PREPARER_TLS_DIR"; fi' EXIT
start_preparer_ingress "$out" "$out/router-build/substrate-build"

docker push "$registry:fixture"
digest="$(skopeo inspect --tls-verify=false --raw "docker://$registry:fixture" | sha256sum | cut -d' ' -f1)"
[[ "$digest" =~ ^[a-f0-9]{64}$ ]]
printf '%s@sha256:%s\n' "$registry" "$digest" > "$out/fixture-image"
readonly source="$project/.substrate-source"
python3 "$fixture/extend-probe.py" "$source" "$registry@sha256:$digest"
cp "$fixture/preparer-tls.go" "$source/internal/e2e/suites/combinedvolumes/preparer_tls_test.go"
export SUBSTRATE_REFERENCE_INDEX_EXPECTED
SUBSTRATE_REFERENCE_INDEX_EXPECTED="$(cat "$out/docker.json")"
cd "$source"
hack/run-readonly-reference-kind.sh 2>&1 | tee "$out/gvisor.log"
LC_ALL=C sed -E $'s/\033[[][0-9;]*[[:alpha:]]//g' "$out/gvisor.log" > "$out/gvisor.txt"
grep -E '^--- PASS: TestDurableReferenceReadOnly( |$)' "$out/gvisor.txt"
grep -F 'preparer ingress proved allowed identity and rejected missing or wrong identity' "$out/gvisor.txt"
grep -F 'preparer readiness verified through the authenticated route' "$out/gvisor.txt"
grep -F 'Substrate preparer seeded the reference over the authenticated tunnel' "$out/gvisor.txt"
grep -F 'trusted fixture reached the distinct preparer route' "$out/gvisor.txt"
grep -F 'locked Vue caller parity runner=' "$out/gvisor.txt"
grep -F 'synthetic reference actor released' "$out/gvisor.txt"
sed -nE 's/^.*synthetic review measurements=([A-Za-z0-9+\/=]+).*$/\1/p' "$out/gvisor.txt" |
  base64 --decode | gzip -dc > "$out/gvisor-review.json"
for backend in docker gvisor; do
  jq -Se --arg backend "$backend" 'select(.backend == $backend and (.facts | length) == 16
    and ([.measurements[] | select(.round)] | length) == 32)
    | {compiler, oracle, facts}' "$out/$backend-review.json" > "$out/$backend-facts.json"
done
diff -u "$out/docker-facts.json" "$out/gvisor-facts.json"

# The port-forward connects from the router Pod's loopback. A client in the
# Kind node network namespace reaches the same listener from a different peer.
router_address=$(kubectl --context "$KUBECTL_CONTEXT" -n ate-system get pods -l app=reference-preparer-router -o json |
  jq -er '.items | select(length == 1) | .[0].status.podIP')
docker run --rm --network "container:${KIND_CLUSTER_NAME}-control-plane" \
  --mount "type=bind,source=$SUBSTRATE_PREPARER_TLS_DIR/ca.pem,target=/run/reference-client/ca.pem,readonly" \
  --mount "type=bind,source=$SUBSTRATE_PREPARER_TLS_DIR/accepted.pem,target=/run/reference-client/accepted.pem,readonly" \
  --mount "type=bind,source=$SUBSTRATE_PREPARER_TLS_DIR/accepted.key,target=/run/reference-client/accepted.key,readonly" \
  --entrypoint /usr/local/bin/node "$registry:fixture" /opt/reference-index/preparer-source-probe.mjs "$router_address" |
  tee -a "$out/gvisor.txt"
