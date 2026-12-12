#!/usr/bin/env bash
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_OS:-}" == Linux ]]
[[ "$(kubectl config current-context)" == kind-ci-agent-smoke ]]
umask 077
fixture=scripts/substrate-session-normal-kind
work=$(mktemp -d "$RUNNER_TEMP/substrate-normal-session.XXXXXXXX")
trap 'docker rm -f kind-session-cold-registry >/dev/null 2>&1 || true; rm -rf "$work"' EXIT

kubectl -n ate-system rollout status deployment/ate-api-server --timeout=240s
kubectl -n ate-system rollout status deployment/ate-idp-server --timeout=240s
(cd .substrate-upstream && KIND_CLUSTER_NAME=ci-agent-smoke bash hack/setup-e2e-egress-tls-kind.sh)
(cd .substrate-upstream && go build -o "$work/ate" ./cmd/kubectl-ate)
kubectl get clustertrustbundle -l 'podcert.ate.dev/canarying=live' \
  -o jsonpath='{range .items[?(@.spec.signerName=="servicedns.podcert.ate.dev/identity")]}{.spec.trustBundle}{"\n"}{end}' > "$work/ca.pem"
grep -q 'BEGIN CERTIFICATE' "$work/ca.pem"
kubectl -n ate-system create token ate-client --audience api.ate-system.svc > "$work/token"
"$work/ate" --token-file "$work/token" create atespace ci-agent-smoke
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
  workers="$("$work/ate" --token-file "$work/token" get workers)"
  if grep -qE 'ci-agent-smoke[[:space:]]+WORKER_STATE_ACTIVE' <<< "$workers"; then break; fi
  sleep 2
done
grep -qE 'ci-agent-smoke[[:space:]]+WORKER_STATE_ACTIVE' <<< "$workers"

stock=localhost:5001/ci-agent-normal-session:stock
session=localhost:5001/ci-agent-normal-session:terminal
checkout=localhost:5001/ci-agent-normal-session:checkout
manager=localhost:5001/ci-agent-normal-session:manager
receiver=localhost:5001/ci-agent-normal-session:receiver
# Exercise the already-published CLI/base closure that the release candidate will extend.
signed_stock=ghcr.io/linghaosu/dev-agent-substrate-codex@sha256:393515f4efa90f1a050b0df221e1b7ee417d66969a8941b3ca37eca7825bf927
signed_recipe=60668d51a33ae1cb5cdc25968d988f3732f28a6c
gh attestation verify "oci://$signed_stock" --repo linghaoSu/dev-agent \
  --signer-workflow linghaoSu/dev-agent/.github/workflows/substrate-addon-image.yml \
  --source-ref refs/heads/main --source-digest "$signed_recipe" --deny-self-hosted-runners
docker pull --platform linux/amd64 "$signed_stock"
test "$(docker image inspect --format '{{ index .Config.Labels "io.dev-agent.codex-cli.version" }}' "$signed_stock")" = 0.174.0
docker tag "$signed_stock" "$stock"
docker build --build-arg "CODEX_BASE=$signed_stock" -t "$session" -f docker/substrate-codex-session.Dockerfile .
base_layers=$(docker image inspect --format '{{json .RootFS.Layers}}' "$signed_stock")
session_layers=$(docker image inspect --format '{{json .RootFS.Layers}}' "$session")
jq -en --argjson base "$base_layers" --argjson session "$session_layers" \
  '($base | length) > 0 and ($session | length) > ($base | length) and $session[:($base | length)] == $base' >/dev/null
docker build -t "$checkout" -f docker/substrate-review-checkout.Dockerfile .
docker build -t "$manager" -f docker/substrate-review-manager.Dockerfile .
docker build -t "$receiver" -f "$fixture/receiver.Dockerfile" .
for image in "$stock" "$session" "$checkout" "$manager" "$receiver"; do docker push "$image"; done
digest() { docker image inspect --format '{{index .RepoDigests 0}}' "$1"; }
session_digest=$(digest "$session")
checkout_digest=$(digest "$checkout")
stock_digest=$(digest "$stock")
manager_digest=$(digest "$manager")
export SESSION_PROOF_RECEIVER=$(digest "$receiver")

bash "$fixture/cold-registry.sh" "$session_digest" "$receiver"
bash "$fixture/gitlab-egress.sh"
# v1.0.1 permits in-cluster API clients only from opted-in namespaces.
kubectl --context kind-ci-agent-smoke label namespace sub-smoke ate.dev/api-access=true
bash "$fixture/fixture-origins.sh"
bash "$fixture/nginx-fixture.sh"
kubectl -n sub-smoke create serviceaccount router-client
kubectl -n sub-smoke create secret generic session-proof-api --from-file="ca.pem=$work/ca.pem" --from-file="token=$work/token"
kubectl -n sub-smoke create secret generic session-proof-git \
  --from-file="authorization=$RUNNER_TEMP/substrate-session-proof-git-basic"
kubectl -n sub-smoke create configmap session-proof-trust \
  --from-file="ca.pem=$RUNNER_TEMP/substrate-session-proof-origins/ca.pem"
node -e 'process.stdout.write(require("node:crypto").randomBytes(32));' > "$work/capability"
password=$(node -p 'require("node:crypto").randomBytes(24).toString("hex")')
nonce=$(node -p 'require("node:crypto").randomUUID()')
kubectl -n sub-smoke create secret generic session-proof-private --from-file="capability=$work/capability" \
  --from-literal="POSTGRES_PASSWORD=$password" --from-literal="SMOKE_NONCE=$nonce" \
  --from-literal="DATABASE_URL=postgresql://postgres:$password@127.0.0.1:5432/postgres?schema=public"

jq -n --arg stock "$stock_digest" --arg manager "$manager_digest" --arg session "$session_digest" --arg checkout "$checkout_digest" '{
  address:"api.ate-system.svc:443", atespace:"ci-agent-smoke", caFile:"/run/session-proof-api/ca.pem", tokenFile:"/run/session-proof-api/token",
  review:{project:{id:7,pathWithNamespace:"fixture/session"},reviewOrigin:"https://proof.intake.session.ci.example.invalid",
    workerSelector:{"proof.ci-agent.dev/role":"review-manager"},resources:{cpuMillicores:500,memoryBytes:1073741824},
    images:{codex:$stock,checkout:$checkout,manager:$manager},gitlabCredentialUri:"ate-secret://k8s.io/default/sub-smoke/session-git/basic",
    model:{provider:"codex-native-oauth"}},
  session:{routerOrigin:"https://atenet-router.ate-system.svc",routerCaFile:"/run/session-proof-api/ca.pem",
    routerCertFile:"/run/session-proof-router/identity.pem",routerKeyFile:"/run/session-proof-router/identity.pem",
    capabilityKeyFile:"/run/session-proof-private/capability",images:{session:$session,checkout:$checkout}}
}' > "$work/runtime.json"
kubectl -n sub-smoke create configmap session-proof-runtime --from-file="runtime.json=$work/runtime.json"
sed "s|__RECEIVER_IMAGE__|$SESSION_PROOF_RECEIVER|" "$fixture/pod.yml" | kubectl apply -f -
kubectl -n sub-smoke wait --for=condition=PodReadyToStartContainers pod/normal-session --timeout=180s
result="$RUNNER_TEMP/substrate-session-normal-kind.json"
for (( attempt=1; attempt<=220; attempt++ )); do
  if kubectl -n sub-smoke exec normal-session -c app -- cat /proof/substrate-session-normal-kind.json > "$result" 2>/dev/null; then break; fi
  if [[ -n "$(kubectl -n sub-smoke get pod normal-session -o jsonpath='{.status.containerStatuses[?(@.name=="app")].state.terminated.exitCode}')" ]]; then break; fi
  sleep 2
done
if [[ ! -s "$result" ]]; then
  echo "The isolated Session receiver stopped before writing an acceptance result."
  exit 1
fi
docker logs kind-session-cold-registry > "$work/registry-proof.log"
delayed=$(grep -cFx cold-session-blob-initial-wait "$work/registry-proof.log" || true)
served=$(grep -cFx cold-session-blob-served "$work/registry-proof.log" || true)
canceled=$(grep -cFx cold-session-blob-initial-canceled "$work/registry-proof.log" || true)
# The native image cache detaches a shared registry pull from the first
# caller's context. Only the first Atelet.Run waiter should reach its deadline.
kubectl -n ate-system logs daemonset/atelet -c atelet | jq -Rse   --argjson delayed "$delayed" --argjson served "$served" --argjson canceled "$canceled" '
  split("\n") | map(fromjson?) | map(select(.msg == "Handle RPC" and .method == "/atelet.Atelet/Run")) as $runs
  | [$runs[] | (.err // .error // "") as $error |
    {waitingForPull: ($error | contains("while waiting for pull")),
     expired: ($error | test("context (canceled|deadline exceeded)")),
     success: ($error == "")}] as $observed
  | {registry: {$delayed,$served,$canceled}, ateletRun: $observed}
' | tee "$RUNNER_TEMP/substrate-session-cold-observation.json"
jq -e '.registry.delayed == 1 and .registry.served >= 1 and
  (.ateletRun | map(select(.waitingForPull and .expired)) | length) == 1 and
  (.ateletRun | length) == 2 and .ateletRun[1].success'   "$RUNNER_TEMP/substrate-session-cold-observation.json" >/dev/null
jq -e '.coldResumeReusedActorAndWorker and .normalOpening and .signedAlias and .foreignDenied and .terminal and .separateModelLanes and .model.childSeen and .childObservedActiveThenIdle and .proxyPing and
  .confirmedIdleWarning and .warningResetByAcceptedInput and .ownerClosed' "$result"
