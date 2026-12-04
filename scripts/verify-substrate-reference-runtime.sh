#!/usr/bin/env bash
set -euo pipefail
project_dir="$(cd -- "$(dirname -- "$0")/.." && pwd)"
readonly output="$project_dir/substrate-build"
readonly source="$project_dir/.substrate-source"
readonly fixture_commit=ffe9f4d59554da1ce0acddef7a85ddac0467afdf
readonly fixture_hash=e1e9405a6a1e55c0e65488785c76e45d522d8d139711c9e891eebf7e255c469f

if [[ "${GITHUB_ACTIONS:-}" != true || "${KUBECTL_CONTEXT:-}" != kind-ax-reference-oci ]]; then
  echo 'Requires the disposable GitHub Actions Kind context' >&2
  exit 1
fi

patch="$(mktemp)"
trap 'rm -f "$patch"' EXIT
curl -fsSL --retry 2 --max-time 120 \
  "https://raw.githubusercontent.com/linghaoSu/dev-agent-e2e/$fixture_commit/fixtures/ax-reference/0009-volume-mount-read-only-e2e.patch" \
  -o "$patch"
printf '%s  %s\n' "$fixture_hash" "$patch" | sha256sum -c -
printf '%s %s\n' "$fixture_commit" "$fixture_hash" > "$output/runtime-fixture"
cd "$source"
git apply --check "$patch"
git apply "$patch"

hack/create-kind-cluster.sh
endpoint=$(kubectl --context "$KUBECTL_CONTEXT" config view --minify -o jsonpath='{.clusters[0].cluster.server}')
[[ "$endpoint" =~ ^https://127\.0\.0\.1:[0-9]+$ ]]

for component in ateapi atecontroller atelet ateom-gvisor; do
  repository="localhost:5001/reference-oci/$component"
  digest="$(jq -er '.manifestDigest | select(test("^sha256:[a-f0-9]{64}$"))' "$output/$component.oci.json")"
  skopeo copy --preserve-digests --dest-tls-verify=false \
    "oci:$output/oci/$component" "docker://$repository:verified"
  received="$(skopeo inspect --tls-verify=false --raw "docker://$repository@$digest" | sha256sum | cut -d ' ' -f 1)"
  [[ "$digest" == "sha256:$received" ]]
done

python3 - "$output" <<'PY'
import json
import sys
from pathlib import Path

output = Path(sys.argv[1])
targets = {
    "ateapi": "manifests/ate-install/ate-api-server.yaml",
    "atecontroller": "manifests/ate-install/ate-controller.yaml",
    "atelet": "manifests/ate-install/atelet.yaml",
    "ateom-gvisor": "internal/e2e/sandbox.go",
}
for component, target in targets.items():
    receipt = json.loads((output / f"{component}.oci.json").read_text())
    original = f"ko://github.com/agent-substrate/substrate/cmd/{component}"
    replacement = f"localhost:5001/reference-oci/{component}@{receipt['manifestDigest']}"
    path = Path(target)
    text = path.read_text()
    if text.count(original) != 1:
        raise SystemExit(f"Expected one production image reference in {target}")
    path.write_text(text.replace(original, replacement))

# Assert the runtime image before the fixture cleans up the Actor and its pool.
path = Path("internal/e2e/suites/combinedvolumes/read_only_reference_test.go")
text = path.read_text()
anchor = '\tnode, err := clients.K8s.CoreV1().Nodes().Get(ctx, pod.Spec.NodeName, metav1.GetOptions{})'
if text.count(anchor) != 1:
    raise SystemExit("Expected one verified Actor-to-worker Pod lookup")
receipt = json.loads((output / "ateom-gvisor.oci.json").read_text())
manifest = receipt["manifestDigest"]
config = receipt["configDigest"]
expected = f"localhost:5001/reference-oci/ateom-gvisor@{manifest}"
proof = f'''\tdeclaredWorker := false
\tfor _, container := range pod.Spec.Containers {{
\t\tif container.Name == "ateom" && container.Image == "{expected}" {{
\t\t\tdeclaredWorker = true
\t\t}}
\t}}
\tverifiedWorker := false
\tfor _, container := range pod.Status.ContainerStatuses {{
\t\timageID := strings.TrimPrefix(container.ImageID, "containerd://")
\t\tif container.Name == "ateom" {{
\t\t\tt.Logf("observed worker image=%s image_id=%s", container.Image, container.ImageID)
\t\t}}
\t\tif container.Name == "ateom" && container.Ready && declaredWorker &&
\t\t\t(strings.HasSuffix(imageID, "@{manifest}") || imageID == "{manifest}" || imageID == "{config}") {{
\t\t\tt.Logf("runtime-worker actor=%s pod=%s/%s pod_uid=%s image_id=%s", actor.GetMetadata().GetUid(), namespace, pod.Name, pod.UID, container.ImageID)
\t\t\tverifiedWorker = true
\t\t}}
\t}}
\tif !verifiedWorker {{
\t\tt.Fatal("Actor did not run on the verified gVisor OCI image")
\t}}
'''
path.write_text(text.replace(anchor, proof + anchor))
PY

hack/install-ate-kind.sh --deploy-ate-system --atenet-dataplane=envoy

# ContainerStatus.imageID may identify the manifest or the configuration.
for pair in ateapi:ate-api-server atecontroller:ate-controller atelet:atelet; do
  component="${pair%%:*}"
  container="${pair##*:}"
  manifest="$(jq -er .manifestDigest "$output/$component.oci.json")"
  config="$(jq -er .configDigest "$output/$component.oci.json")"
  receipt="$output/$component.runtime.json"
  kubectl --context "$KUBECTL_CONTEXT" -n ate-system get pods -o json |
    jq --arg name "$container" '
      [.items[] as $pod | $pod.status.containerStatuses[]? | select(.name == $name) |
        {pod: $pod.metadata.name, podUid: $pod.metadata.uid, image, imageID, ready,
          declaredImage: ($pod.spec.containers[] | select(.name == $name) | .image)}]' > "$receipt"
  if ! jq -e --arg ref "localhost:5001/reference-oci/$component@$manifest" \
    --arg manifest "$manifest" --arg config "$config" '
      length >= 1 and all(.[]; .ready and .declaredImage == $ref and
        (.imageID | sub("^containerd://"; "") |
          endswith("@" + $manifest) or . == $manifest or . == $config))' "$receipt" >/dev/null; then
    cat "$receipt"
    exit 1
  fi
done

hack/run-readonly-reference-kind.sh 2>&1 | tee "$output/reference-runtime.log"
LC_ALL=C sed -E $'s/\033[[][0-9;]*[[:alpha:]]//g' "$output/reference-runtime.log" > "$output/reference-runtime.txt"
grep -E '^--- PASS: TestDurableReferenceReadOnly( |$)' "$output/reference-runtime.txt"
grep -E 'runtime-worker actor=[^ ]+ pod=[^ ]+ pod_uid=[^ ]+ image_id=[^ ]+' "$output/reference-runtime.txt"
