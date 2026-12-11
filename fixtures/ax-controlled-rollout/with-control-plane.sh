#!/usr/bin/env bash
set -euo pipefail
umask 077

# Invoke from the hosted Kind lifecycle job. The command inherits only endpoint
# and credential file locations. This fixture never uses a deployment context.
[[ "${GITHUB_ACTIONS:-}" == true ]]
case "${KUBECTL_CONTEXT:-}:${FIXTURE_AX_PROJECT_REFERENCE:-0}" in
  kind-ax-data-cache:0|kind-ax-reference-oci:1) ;;
  *) exit 2 ;;
esac
[[ $# -gt 0 ]]
: "${RUNNER_TEMP:?}" "${AX_ROLLOUT_CONTROL_IMAGE:?}" "${AX_ROLLOUT_REDIS_IMAGE:?}" "${AX_ROLLOUT_NATIVE_BASE:?}" "${DATABASE_URL:?}" "${AX_GUEST_ADDRESS:?}"
[[ "$AX_ROLLOUT_CONTROL_IMAGE" =~ ^(localhost:5001|ghcr[.]io/linghaosu)/[a-z0-9-]+@sha256:[a-f0-9]{64}$ ]]
[[ "$AX_ROLLOUT_REDIS_IMAGE" =~ ^docker[.]io/library/redis@sha256:[a-f0-9]{64}$ ]]
[[ "$AX_ROLLOUT_NATIVE_BASE" =~ ^(localhost:5001|ghcr[.]io/linghaosu)/[a-z0-9-]+@sha256:[a-f0-9]{64}$ ]]
[[ "$DATABASE_URL" =~ ^postgresql://[^@]+@127[.]0[.]0[.]1:[0-9]+/[^/]+$ ]]
[[ "$AX_GUEST_ADDRESS" =~ ^127[.]0[.]0[.]1:[0-9]+$ ]]
kubectl_kind() { kubectl --context "$KUBECTL_CONTEXT" "$@"; }
kube_server=$(kubectl_kind config view --minify -o jsonpath="{.clusters[0].cluster.server}")
[[ "$kube_server" =~ ^https://127[.]0[.]0[.]1:[0-9]+$ ]]
namespace=ax-controlled-rollout
tmp=$(mktemp -d "$RUNNER_TEMP/ax-controlled-rollout.XXXXXX")
owns_namespace=false
forwarders=()
cleanup() {
  for forwarder in "${forwarders[@]}"; do kill "$forwarder" 2>/dev/null || true; done
  if [[ "$owns_namespace" == true ]]; then kubectl_kind delete namespace "$namespace" --wait=false; fi
  rm -rf "$tmp"
}
trap cleanup EXIT
kubectl_kind create namespace "$namespace"
owns_namespace=true

authority=api.ate-system.svc
# Reuse the upstream Kind client authentication policy. These tokens and CAs
# are scoped to this disposable test control plane and never become artifacts.
kubectl_kind -n ate-system create token ate-client --audience "$authority" --duration 30m > "$tmp/substrate.token"
kubectl_kind get clustertrustbundles -l podcert.ate.dev/canarying=live -o json |
  jq -er '[.items[] | select(.spec.signerName == "servicedns.podcert.ate.dev/identity") | .spec.trustBundle]
    | select(length > 0) | join("\n")' > "$tmp/substrate.pem"
kubectl_kind -n "$namespace" create secret generic fixture-substrate-auth \
  --from-file=token="$tmp/substrate.token" --from-file=ca.pem="$tmp/substrate.pem"

fixture_source=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
mkdir -p "$tmp/image/issue-fixture"
subagent_wire=false
if [[ "${FIXTURE_AX_CONTROLLED_SUBAGENTS:-}" == 1 ]]; then
  [[ "${FIXTURE_AX_CONTROLLED_REBASE:-}" == 1 ]]
  printf '%s\n' '[agents]' 'enabled = true' '[features]' 'multi_agent_v2 = true' > "$tmp/image/issue-fixture/subagent-config.toml"
  subagent_wire=true
fi
if [[ "${FIXTURE_CONTROLLED_WORKER_TURN:-}" == 1 ]]; then
  # The pinned base supplies stock Codex. The Worker and the Guest must
  # validate the sealed environment using the same revision of the module.
  install -m 0644 docker/codex-controlled-environment.mjs "$tmp/image/issue-fixture/"
fi
if [[ "${AX_PUBLIC_MR_ASK_FIXTURE:-}" == true ]]; then
  install -m 0755 "$fixture_source/../ax-public-mr-question/fake-codex.mjs" "$tmp/image/issue-fixture/public-ask-codex"
  install -m 0644 docker/private-evidence-responses.mjs "$tmp/image/issue-fixture/private-evidence-responses.mjs"
  node="$(kind get nodes --name "$KIND_CLUSTER_NAME" | head -n 1)"
  AX_PRIVATE_QUESTION_HOST=$(docker inspect --format '{{(index .NetworkSettings.Networks "kind").Gateway}}' "$node")
  [[ "$AX_PRIVATE_QUESTION_HOST" =~ ^(10\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.)[0-9.]+$ ]]
  export AX_PRIVATE_QUESTION_HOST
fi
if [[ "${FIXTURE_NATIVE_WEBTTY:-}" == 1 ]]; then
  node="$(kind get nodes --name "$KIND_CLUSTER_NAME" | head -n 1)"
  FIXTURE_SESSION_BRIDGE_HOST="$(docker inspect --format '{{(index .NetworkSettings.Networks "kind").Gateway}}' "$node")"
  [[ "$FIXTURE_SESSION_BRIDGE_HOST" =~ ^(10\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.)[0-9.]+$ ]]
  export FIXTURE_SESSION_BRIDGE_HOST
fi
if [[ -n "${AX_ISSUE_PLAN_HOST:-}" ]]; then
  [[ "$AX_ISSUE_PLAN_HOST" =~ ^(10\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.)[0-9.]+$ ]]
  node="$(kind get nodes --name "$KIND_CLUSTER_NAME" | head -n 1)"
  [[ "$AX_ISSUE_PLAN_HOST" == "$(docker inspect --format '{{(index .NetworkSettings.Networks "kind").Gateway}}' "$node")" ]]
  if [[ "${FIXTURE_AX_PROJECT_REFERENCE:-}" == 1 ]]; then
    install -m 0755 "$fixture_source/../ax-reference-index/profile-codex.mjs" "$tmp/image/issue-fixture/profile-codex"
    node scripts/bundle-ax-workspace.mjs "$tmp/image/issue-fixture/ax-workspace.mjs"
  elif [[ "${FIXTURE_AX_INCREMENTAL_REVIEW:-}" == 1 ]]; then
    install -m 0755 fixtures/incremental-review-parity/codex.mjs "$tmp/image/issue-fixture/incremental-codex"
    install -m 0755 fixtures/incremental-review-parity/codex.mjs "$tmp/image/issue-fixture/incremental-cancel-codex"
    install -m 0755 fixtures/incremental-review-parity/codegraph-codex.mjs "$tmp/image/issue-fixture/codegraph-codex.mjs"
    install -m 0644 tests/helpers/codex-responses-fixture.mjs "$tmp/image/issue-fixture/codex-responses-fixture.mjs"
  else
    node scripts/e2e-bundle-fake-codex.mjs "$tmp/image/issue-fixture/fake-codex"
  fi
  if [[ "${FIXTURE_AX_CREDENTIAL_EXCLUSION:-}" == 1 ]]; then
    install -m 0755 fixtures/docker-issue-plan/ax-credential-agent.mjs "$tmp/image/issue-fixture/ax-credential-agent"
  fi
fi
if [[ "${FIXTURE_AX_REBASE:-}" == 1 ]]; then
  install -m 0755 fixtures/docker-issue-plan/rebase-agent.mjs "$tmp/image/issue-fixture/rebase-agent"
fi
if [[ "${FIXTURE_AX_PLAYWRIGHT:-}" == 1 ]]; then
  test -n "${AX_ISSUE_PLAN_HOST:-}"
  install -m 0755 fixtures/docker-issue-plan/playwright-agent.mjs "$tmp/image/issue-fixture/playwright-agent"
fi
if [[ "${FIXTURE_AX_SCOPED_COPILOT:-}" == 1 ]]; then
  test -n "${AX_ISSUE_PLAN_HOST:-}"
  install -m 0755 "$fixture_source/scoped-copilot-claude.mjs" "$tmp/image/issue-fixture/scoped-copilot-claude.mjs"
fi
mkdir -p "$tmp/image/pty-fixture"
if [[ "${FIXTURE_NATIVE_WEBTTY:-}" == 1 ]]; then
  install -m 0644 docker/ax-execute.mjs docker/ax-session-pty.mjs docker/ax-codex-session-server.mjs docker/ax-codex-session-relay.mjs \
    docker/codex-controlled-image-pins.mjs "$tmp/image/pty-fixture/"
  install -m 0755 "$fixture_source/slow-codegraph.sh" "$tmp/image/pty-fixture/slow-codegraph.sh"
  node scripts/bundle-ax-workspace.mjs "$tmp/image/pty-fixture/ax-workspace.mjs"
  node="$(kind get nodes --name "$KIND_CLUSTER_NAME" | head -n 1)"
  FIXTURE_SESSION_BRIDGE_HOST=$(docker inspect --format '{{(index .NetworkSettings.Networks "kind").Gateway}}' "$node")
  [[ "$FIXTURE_SESSION_BRIDGE_HOST" =~ ^(10\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.)[0-9.]+$ ]]
  export FIXTURE_SESSION_BRIDGE_HOST
  # Keep the pinned Codex CLI from the base image and exercise this checkout's
  # real Guest image-read policy in the same WebTTY fixture.
  docker build --platform linux/amd64 --target guest-smoke -f docker/ax-runner.Dockerfile \
    -t ax-webtty-guest:fixture .
  (
    guest=$(docker create ax-webtty-guest:fixture)
    trap 'docker rm "$guest" >/dev/null' EXIT
    docker cp "$guest:/usr/local/bin/ax-task-runner" "$tmp/image/pty-fixture/ax-task-runner"
  )
fi
openssl req -x509 -newkey rsa:2048 -noenc -days 1 -subj "/CN=Disposable Codex fixture CA" \
  -keyout "$tmp/ca.key" -out "$tmp/image/fixture-ca.crt" 2>/dev/null
openssl req -new -newkey rsa:2048 -noenc -subj "/CN=api.openai.com" \
  -keyout "$tmp/leaf.key" -out "$tmp/leaf.csr" 2>/dev/null
oauth_wire=false
wire_dns=DNS:api.openai.com
if [[ "${FIXTURE_NATIVE_WEBTTY:-}" == 1 ]]; then
  oauth_wire=true
  wire_dns+=,DNS:chatgpt.com
fi
printf "subjectAltName=%s,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n" "$wire_dns" > "$tmp/leaf.ext"
openssl x509 -req -days 1 -in "$tmp/leaf.csr" -CA "$tmp/image/fixture-ca.crt" -CAkey "$tmp/ca.key" \
  -CAcreateserial -extfile "$tmp/leaf.ext" -out "$tmp/leaf.pem" 2>/dev/null
kubectl_kind -n "$namespace" create secret generic native-wire-tls --from-file=leaf.key="$tmp/leaf.key" --from-file=leaf.pem="$tmp/leaf.pem"
kubectl_kind -n "$namespace" create configmap native-wire-code --from-file=native-wire.mjs="$fixture_source/native-wire.mjs"

runner_tag=localhost:5001/ax-controlled-rollout-native:fixture
docker build --network none --platform linux/amd64 --build-arg "AX_BASE=$AX_ROLLOUT_NATIVE_BASE" \
  --label "org.opencontainers.image.revision=$GITHUB_SHA" -f "$fixture_source/Dockerfile" -t "$runner_tag" "$tmp/image"
if [[ "${FIXTURE_AX_STOCK_OPENCODE:-}" == 1 ]]; then
  bash fixtures/incremental-review-parity/build-opencode-image.sh "$runner_tag" "$runner_tag" "${AX_ISSUE_PLAN_HOST:?}"
fi
docker push "$runner_tag"
AX_RUNNER_IMAGE=$(docker image inspect --format '{{index .RepoDigests 0}}' "$runner_tag")
[[ "$AX_RUNNER_IMAGE" =~ ^localhost:5001/ax-controlled-rollout-native@sha256:[a-f0-9]{64}$ ]]
export AX_RUNNER_IMAGE
if [[ "${FIXTURE_AX_PLAYWRIGHT:-}" == 1 ]]; then
  docker run --pull=never --rm --network none --entrypoint sh "$AX_RUNNER_IMAGE" -ec \
    'test -x /usr/local/bin/ci-agent-playwright && test -r /opt/ci-agent/playwright-task-owner.mjs'
fi
native_hash() {
  docker run --pull=never --rm --network none --entrypoint node "$1" -e '
    const fs=require("node:fs"), crypto=require("node:crypto");
    const pin=require("/opt/ci-agent/codex-controlled-image-pins.json").executables.codex;
    const hash=crypto.createHash("sha256").update(fs.readFileSync(pin.path)).digest("hex");
    if (hash !== pin.sha256) process.exit(1);
    process.stdout.write(hash);
  '
}
# The parent is pulled by BuildKit, which can keep its cache separately from the local image store.
docker pull --platform linux/amd64 "$AX_ROLLOUT_NATIVE_BASE"
base_hash=$(native_hash "$AX_ROLLOUT_NATIVE_BASE")
runner_hash=$(native_hash "$AX_RUNNER_IMAGE")
[[ "$base_hash" =~ ^[a-f0-9]{64}$ && "$base_hash" == "$runner_hash" ]]
printf "Native fixture image=%s verified-codex-sha256=%s\n" "$AX_RUNNER_IMAGE" "$runner_hash"
if [[ "$subagent_wire" == true ]]; then
  version=$(docker run --pull=never --rm --network none --entrypoint codex "$AX_RUNNER_IMAGE" --version)
  [[ "$version" == 'codex-cli 0.174.0' ]]
  printf 'Controlled AX subagent fixture uses %s\n' "$version"
fi
if [[ "${FIXTURE_NATIVE_WEBTTY:-}" == 1 ]]; then
  docker run --pull=never --rm --network none --entrypoint node "$AX_RUNNER_IMAGE" -e '
    const assert = require("node:assert/strict"), fs = require("node:fs"), crypto = require("node:crypto");
    const manifest = require("/opt/ci-agent/codex-controlled-image-pins.json");
    const pins = manifest.sessionPty;
    assert(pins, "AX image does not ship the terminal helper pins");
    for (const [path, expected] of [
      ["/opt/ci-agent/ax-session-pty.mjs", pins.moduleHash], ["/usr/bin/stty", pins.sttyHash],
      ["/opt/ci-agent/ax-codex-session-server.mjs", manifest.sessionAppServer],
      ["/opt/ci-agent/ax-codex-session-relay.mjs", manifest.sessionExecutorRelay],
    ]) {
      assert.equal(crypto.createHash("sha256").update(fs.readFileSync(path)).digest("hex"), expected);
    }
    assert.equal(pins.moduleHash, process.argv[1]);
    assert.equal(manifest.sessionAppServer, process.argv[2]);
    assert.equal(manifest.sessionExecutorRelay, process.argv[3]);
    console.log("Pinned AX image includes the exact terminal and app-server helpers and stty");
  ' "$(sha256sum docker/ax-session-pty.mjs | cut -d ' ' -f 1)" \
    "$(sha256sum docker/ax-codex-session-server.mjs | cut -d ' ' -f 1)" \
    "$(sha256sum docker/ax-codex-session-relay.mjs | cut -d ' ' -f 1)"
fi
# The hosted checkout owns the openssl outputs, while the image opens them
# as its own UID with no DAC override. Keep the fixture copies owner-only.
wire_identity=$(docker run --pull=never --rm --network none --cap-drop ALL \
  --entrypoint node "$AX_RUNNER_IMAGE" -e 'process.stdout.write(process.getuid() + ":" + process.getgid())')
[[ "$wire_identity" =~ ^[0-9]+:[0-9]+$ ]]
install -m 0600 "$tmp/leaf.key" "$tmp/native-wire.key"
install -m 0600 "$tmp/leaf.pem" "$tmp/native-wire.pem"
sudo chown "$wire_identity" "$tmp/native-wire.key" "$tmp/native-wire.pem"
docker run --pull=never --rm --network none --read-only --cap-drop ALL \
  --tmpfs /tmp:mode=1777 --entrypoint node \
  --mount "type=bind,source=$tmp/native-wire.pem,target=/run/fixture/leaf.pem,readonly" \
  --mount "type=bind,source=$tmp/native-wire.key,target=/run/fixture/leaf.key,readonly" \
  --mount "type=bind,source=$fixture_source,target=/opt/fixture,readonly" \
  --mount "type=bind,source=$(pwd)/packages/runner/src/agents/codex-completed-turn.ts,target=/opt/runner/codex-completed-turn.ts,readonly" \
  "$AX_RUNNER_IMAGE" /opt/fixture/probe/app-server.mjs


socks_wire=false
rebase_wire=false
wire_receipt_port=8080
egress='{"hostnames":["native-wire.ax-controlled-rollout.svc.cluster.local"]}'
if [[ "${AX_PUBLIC_MR_ASK_FIXTURE:-}" == true ]]; then
  egress="$(jq --arg cidr "$AX_PRIVATE_QUESTION_HOST/32" '.cidrs = [$cidr]' <<< "$egress")"
fi
if [[ -n "${AX_ISSUE_PLAN_HOST:-}" ]]; then
  egress="$(jq -nc --arg cidr "$AX_ISSUE_PLAN_HOST/32" '{cidrs:[$cidr]}')"
  if [[ "${FIXTURE_AX_CONTROLLED_REBASE:-}" == 1 ]]; then
    rebase_wire=true
  fi
fi
if [[ "${FIXTURE_CONTROLLED_WORKER_TURN:-}" == 1 ]]; then
  kubectl_kind -n "$namespace" create configmap synthetic-git-code --from-file=git-fixture.mjs="$fixture_source/git-fixture.mjs"
  cat <<YAML | kubectl_kind -n "$namespace" create -f -
apiVersion: v1
kind: Service
metadata:
  name: git-fixture
spec:
  selector: {app: synthetic-git}
  ports: [{port: 8080}]
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: git-fixture
spec:
  replicas: 1
  selector:
    matchLabels: {app: synthetic-git}
  template:
    metadata:
      labels: {app: synthetic-git}
    spec:
      automountServiceAccountToken: false
      containers:
        - name: git-fixture
          image: $AX_RUNNER_IMAGE
          command: ["node", "/opt/fixture/git-fixture.mjs"]
          env:
            - {name: FIXTURE_NATIVE_WEBTTY, value: "${FIXTURE_NATIVE_WEBTTY:-0}"}
            - {name: FIXTURE_SESSION_BRIDGE_HOST, value: "${FIXTURE_SESSION_BRIDGE_HOST:-}"}
          securityContext: {allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: {drop: ["ALL"]}}
          readinessProbe: {httpGet: {path: /receipt, port: $wire_receipt_port}}
          volumeMounts:
            - {name: code, mountPath: /opt/fixture, readOnly: true}
            - {name: scratch, mountPath: /tmp}
      volumes:
        - {name: code, configMap: {name: synthetic-git-code}}
        - {name: scratch, emptyDir: {}}
YAML
  kubectl_kind -n "$namespace" rollout status deployment/git-fixture --timeout=120s
fi


cat <<YAML | kubectl_kind -n "$namespace" create -f -
apiVersion: v1
kind: Service
metadata:
  name: native-wire
spec:
  selector: {app: native-wire}
  ports: [{port: 8080}]
YAML
if [[ "${FIXTURE_CONTROLLED_WORKER_TURN:-}" == 1 || "$rebase_wire" == true ]]; then
  socks_wire=true
  wire_receipt_port=8081
  # The Guest connects to this disposable SOCKS Service. Its response is
  # confined to the local TLS fixture, so no public route is needed.
  fixture_proxy_service_ip=$(kubectl_kind -n "$namespace" get svc native-wire -o json | node -e '
    const assert = require("node:assert/strict"), { BlockList, isIPv4 } = require("node:net");
    const privateAddresses = new BlockList();
    privateAddresses.addSubnet("10.0.0.0", 8);
    privateAddresses.addSubnet("172.16.0.0", 12);
    privateAddresses.addSubnet("192.168.0.0", 16);
    const service = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    const { metadata, spec } = service;
    assert(service.kind === "Service" && metadata.namespace === "ax-controlled-rollout" &&
      metadata.name === "native-wire" && metadata.uid && spec.type === "ClusterIP" && !spec.externalIPs?.length);
    assert(isIPv4(spec.clusterIP) && privateAddresses.check(spec.clusterIP) && spec.ports.length === 1 && spec.ports[0].port === 8080 &&
      spec.ports[0].targetPort === 8080 && spec.ports[0].protocol === "TCP");
    process.stdout.write(spec.clusterIP);
  ')
  export FIXTURE_PROXY_SERVICE_CIDR="$fixture_proxy_service_ip/32"
  if [[ "$rebase_wire" == true ]]; then
    egress="$(jq -nc --arg git "$AX_ISSUE_PLAN_HOST/32" --arg proxy "$FIXTURE_PROXY_SERVICE_CIDR" '{cidrs:[$git,$proxy]}')"
  else
    printf -v egress '{"hostnames":["git-fixture.ax-controlled-rollout.svc.cluster.local"],"cidrs":["%s"]}' "$FIXTURE_PROXY_SERVICE_CIDR"
  fi
fi
cat <<YAML | kubectl_kind -n "$namespace" create -f -
apiVersion: apps/v1
kind: Deployment
metadata:
  name: native-wire
spec:
  replicas: 1
  selector: {matchLabels: {app: native-wire}}
  template:
    metadata: {labels: {app: native-wire}}
    spec:
      automountServiceAccountToken: false
      containers:
        - name: native-wire
          image: $AX_RUNNER_IMAGE
          command: ["node", "--input-type=module", "-e"]
          args: ['const { startNativeWire } = await import("/opt/fixture/native-wire.mjs"); await startNativeWire("0.0.0.0", { socks: $socks_wire, rebase: $rebase_wire, oauth: $oauth_wire, subagents: $subagent_wire });']
          securityContext: {allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: {drop: ["ALL"]}}
          readinessProbe: {httpGet: {path: /receipt, port: $wire_receipt_port}}
          volumeMounts:
            - {name: tls, mountPath: /run/fixture, readOnly: true}
            - {name: code, mountPath: /opt/fixture, readOnly: true}
      volumes:
        - {name: tls, secret: {secretName: native-wire-tls}}
        - {name: code, configMap: {name: native-wire-code}}
---
apiVersion: v1
kind: Service
metadata:
  name: redis
spec:
  selector: {app: fixture-redis}
  ports: [{port: 6379}]
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: redis
spec:
  replicas: 1
  selector: {matchLabels: {app: fixture-redis}}
  template:
    metadata: {labels: {app: fixture-redis}}
    spec:
      automountServiceAccountToken: false
      containers:
        - name: redis
          image: $AX_ROLLOUT_REDIS_IMAGE
          args: ["--save", "", "--appendonly", "no"]
          readinessProbe: {tcpSocket: {port: 6379}}
---
apiVersion: v1
kind: Service
metadata:
  name: ax-control
spec:
  selector: {app: fixture-control}
  ports: [{port: 8080}]
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: ax-control
spec:
  replicas: 1
  selector: {matchLabels: {app: fixture-control}}
  template:
    metadata: {labels: {app: fixture-control}}
    spec:
      automountServiceAccountToken: false
      containers:
        - name: ax-control
          image: $AX_ROLLOUT_CONTROL_IMAGE
          env:
            - name: AX_EGRESS_POLICY_JSON
              value: '$egress'
            # The Kind installer provisions this bucket for its local object store.
            - name: AX_SNAPSHOTS_BUCKET
              value: gs://ate-snapshots/ax-controlled-rollout/
            # Workspace readiness uses the Actor HTTP router in the isolated Kind topology.
            - name: ATENET_ROUTER_ADDR
              value: atenet-router.ate-system.svc:80
            # Keep disposable Actor snapshots in the bucket provisioned by Kind.
            - name: AX_SNAPSHOTS_BUCKET
              value: gs://ate-snapshots/ax-controlled-rollout/
          args:
            - --redis-addr=redis:6379
            - --substrate-endpoint=api.ate-system.svc:443
            - --substrate-authority=$authority
            - --substrate-ca-file=/run/fixture/ca.pem
            - --substrate-token-file=/run/fixture/token
          securityContext: {allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: {drop: ["ALL"]}}
          readinessProbe: {tcpSocket: {port: 8080}}
          volumeMounts: [{name: substrate-auth, mountPath: /run/fixture, readOnly: true}]
      volumes: [{name: substrate-auth, secret: {secretName: fixture-substrate-auth}}]
YAML
wait_for_fixture() {
  local name=$1
  if kubectl_kind -n "$namespace" rollout status "deployment/$name" --timeout=120s; then return; fi
  kubectl_kind -n "$namespace" get pods -o json |
    jq -c --arg name "$name" '[.items[] | .status.containerStatuses[]? | select(.name == $name) |
      {ready, restartCount, waiting: .state.waiting.reason, exit: .state.terminated.exitCode, reason: .state.terminated.reason}]' >&2
  return 1
}
wait_for_fixture native-wire
wait_for_fixture redis
wait_for_fixture ax-control

# Keep forwards and credentials alive only while the caller runs.
forward() {
  local ns=$1 service=$2 port=$3 label=$4 selected
  local log="$tmp/$label.log"
  # The parent can read the log before the background command is scheduled.
  : > "$log"
  kubectl_kind -n "$ns" port-forward "$service" --address 127.0.0.1 ":$port" >> "$log" 2>&1 &
  local pid=$!
  forwarders+=("$pid")
  for attempt in {1..30}; do
    selected=$(sed -nE 's/^Forwarding from 127[.]0[.]0[.]1:([0-9]+) -> [0-9]+$/\1/p' "$log")
    if [[ "$selected" =~ ^[0-9]+$ ]]; then
      printf -v "$label" "127.0.0.1:%s" "$selected"
      export "$label"
      return
    fi
    kill -0 "$pid"
    sleep 1
  done
  return 1
}
if [[ "$socks_wire" == true ]]; then
  forward "$namespace" deployment/native-wire 8081 FIXTURE_NATIVE_RECEIPT_ADDRESS
  forward "$namespace" service/native-wire 8080 FIXTURE_SOCKS_CHECK_ADDRESS
  node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { createConnection } from "node:net";

const address = /^127[.]0[.]0[.]1:([0-9]+)$/.exec(process.env.FIXTURE_SOCKS_CHECK_ADDRESS);
assert(address);
const socket = createConnection(Number(address[1]), "127.0.0.1");
socket.setTimeout(3_000, () => socket.destroy(new Error("SOCKS rejection probe timed out")));
socket.write(Buffer.from([5, 1, 0]));
let bytes = Buffer.alloc(0);
let sent = false;
for await (const chunk of socket) {
  bytes = Buffer.concat([bytes, chunk]);
  assert(bytes.length <= 12);
  if (!sent && bytes.length >= 2) {
    assert.deepEqual(bytes.subarray(0, 2), Buffer.from([5, 0]));
    const deniedHost = Buffer.from("outside.invalid");
    socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, deniedHost.length]), deniedHost, Buffer.from([1, 187])]));
    sent = true;
  }
}
assert.deepEqual(bytes, Buffer.from([5, 0, 5, 2, 0, 1, 0, 0, 0, 0, 0, 0]));
console.log("Fixed SOCKS responder rejected a non-fixture destination before the Worker turn");
JS
else
  forward "$namespace" service/native-wire 8080 FIXTURE_NATIVE_RECEIPT_ADDRESS
fi
forward "$namespace" service/ax-control 8080 AX_ADDRESS
forward ate-system service/api 443 AX_SUBSTRATE_ADDRESS
export AX_SUBSTRATE_CA_FILE="$tmp/substrate.pem" AX_SUBSTRATE_TOKEN_FILE="$tmp/substrate.token" AX_SUBSTRATE_AUTHORITY="$authority"
export AX_ATESPACE=ax-controlled-rollout AX_HTTP_PROXY=http://native-wire.ax-controlled-rollout.svc.cluster.local:8080
export GITLAB_USER_TOKEN_ENCRYPTION_KEY="$(openssl rand -base64 32)"
export AX_GUEST_UNAUTHENTICATED=isolated-network AX_INSECURE=true
export RUNNER_BACKEND=docker RUNNER_AX_PROJECTS=123 TASK_CONTROL_ENABLED=true TASK_CONTROL_CODEX_MODEL=gpt-5.4
if [[ "${FIXTURE_AX_PROJECT_REFERENCE:-}" != 1 ]] &&
   [[ "${FIXTURE_CONTROLLED_WORKER_TURN:-}" == 1 || -n "${AX_ISSUE_PLAN_HOST:-}" || "${AX_PUBLIC_MR_ASK_FIXTURE:-}" == true ||
      "${FIXTURE_AX_PLAYWRIGHT:-}" == 1 || "${@: -1}" == */ax-controlled-rollout/preflight.mts ]]; then
  echo "Worker fixture: compiling and initializing the disposable Atespace"
  cp "$fixture_source/check-egress.go" "$GITHUB_WORKSPACE/substrate/controlled-rollout-check-egress.go"
  (cd "$GITHUB_WORKSPACE/substrate" && timeout --kill-after=5s 90s go build -o "$tmp/check-egress" controlled-rollout-check-egress.go)
  timeout --kill-after=5s 30s "$tmp/check-egress" --initialize
  export FIXTURE_EGRESS_CHECK="$tmp/check-egress"
fi
if [[ "$rebase_wire" == true ]]; then
  unset AX_HTTP_PROXY
  (umask 077; printf '%s\n' 'socks5h://native-wire.ax-controlled-rollout.svc.cluster.local:8080' > "$tmp/synthetic-socks")
  export AX_SOCKS_PROXY_FILE="$tmp/synthetic-socks"
fi
"$@"
if [[ "${FIXTURE_CONTROLLED_WORKER_TURN:-}" == 1 ]]; then
  echo "Worker fixture: starting GitLab and Redis forwards"
  forward "$namespace" service/git-fixture 8080 FIXTURE_GITLAB_ADDRESS
  forward "$namespace" service/redis 6379 FIXTURE_REDIS_ADDRESS
  export GITLAB_URL=http://git-fixture.ax-controlled-rollout.svc.cluster.local:8080
  unset AX_HTTP_PROXY
  (umask 077; printf '%s\n' 'socks5h://native-wire.ax-controlled-rollout.svc.cluster.local:8080' > "$tmp/synthetic-socks")
  export AX_SOCKS_PROXY_FILE="$tmp/synthetic-socks"
  echo "Worker fixture: starting the bounded Worker turn with the Actor-local SOCKS broker"
  worker_timeout=9m
  # WebTTY also waits for natural expiration and starts a new session for a different owner.
  if [[ "${FIXTURE_NATIVE_WEBTTY:-}" == 1 ]]; then
    worker_timeout=11m
  fi
  timeout --kill-after=5s "$worker_timeout" pnpm exec tsx "$fixture_source/worker-turn.mts"
fi
