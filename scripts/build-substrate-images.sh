#!/usr/bin/env bash
# Build the pinned validation control plane without accessing a Kubernetes cluster.
set -euo pipefail

readonly substrate_revision=944abe3278b895ccbf5d45555a49dd0f2f6ceae7
readonly substrate_version=${substrate_revision:0:12}
readonly source_checksum=e00705eb7276df62d883524421c7c22e2efc387e87c4748718a4c167afb8be33
readonly project_dir="$(cd -- "$(dirname -- "$0")/.." && pwd)"
readonly output_dir="$project_dir/substrate-build"
readonly source_dir="$project_dir/.substrate-source"
source_archive=$(mktemp)
trap 'rm -f "$source_archive"' EXIT
umask 077
mkdir -p "$output_dir"
curl --fail --location --silent --show-error --connect-timeout 20 --max-time 180 --retry 2 \
  "https://codeload.github.com/agent-substrate/substrate/tar.gz/$substrate_revision" \
  --output "$source_archive"
printf '%s  %s\n' "$source_checksum" "$source_archive" | sha256sum -c -
if [ "${SUBSTRATE_BUILD_MODE:-full}" = "source-only" ]; then
  # Only verified source bytes enter the AX Docker context.
  cp "$source_archive" "$output_dir/substrate-source.tar.gz"
  printf 'SUBSTRATE_REVISION=%s\nSOURCE_ARCHIVE_SHA256=%s\n' \
    "$substrate_revision" "$source_checksum" > "$output_dir/build.env"
  exit 0
fi

mkdir -p "$source_dir"
tar -xzf "$source_archive" --strip-components=1 -C "$source_dir"
# run-tool.sh locates the root with git; the archive itself is bound to the
# original revision by its checksum, not by a synthetic local commit.
git init "$source_dir"
export GOFLAGS="${GOFLAGS:-} -buildvcs=false"
cd "$source_dir"
readonly build_mode="${SUBSTRATE_BUILD_MODE:-full}"
if [[ "$build_mode" == strict-backend-stop || "$build_mode" == verify-read-only-volume ||
      "$build_mode" == verify-read-only-volume-oci ]]; then
  patch_dir="$project_dir/scripts/substrate-patches"
  patch_files=(
    "$patch_dir/0001-terminate-never-started-actor.patch"
    "$patch_dir/0004-strict-backend-stop.patch"
    "$patch_dir/0005-postgres-readiness.patch"
    "$patch_dir/0006-worker-opt-in.patch"
    "$patch_dir/0007-data-tag-borrow-fence.patch"
    "$patch_dir/0010-stop-golden-prewarm-on-delete.patch"
    "$patch_dir/0011-deployment-image-prewarm-lifetime.patch"
    "$patch_dir/0012-private-registry-pull.patch"
    "$patch_dir/0017-ghcr-imagecache-http1.patch"
    "$patch_dir/0013-strict-stop-worker-capability.patch"
  )
  if [[ "$build_mode" == verify-read-only-volume || "$build_mode" == verify-read-only-volume-oci ]]; then
    patch_files+=(
      "$patch_dir/0008-volume-mount-read-only.patch"
      "$patch_dir/0009-pin-actor-template-uid.patch"
      "$patch_dir/0014-require-strict-stop-worker-placement.patch"
      "$patch_dir/0015-fence-paired-worker-bind.patch"
      "$patch_dir/0016-retire-pristine-pinned-actor.patch"
    )
  fi
  for patch_file in "${patch_files[@]}"; do
    git apply --check "$patch_file"
    git apply "$patch_file"
  done
fi

if [[ "$build_mode" == verify-read-only-volume || "$build_mode" == verify-read-only-volume-oci ]]; then
  printf 'SUBSTRATE_REVISION=%s\nSOURCE_ARCHIVE_SHA256=%s\nSUBSTRATE_BUILD_MODE=%s\n' \
    "$substrate_revision" "$source_checksum" "$build_mode" > "$output_dir/build.env"
  sha256sum "${patch_files[@]}" > "$output_dir/patch.sha256"
  test_pattern='^(TestReadOnlyDurableMountValidationAndProjection|TestGVisorDurableReferenceMountKeepsWritablePreparationSeparate|TestBuild_VolumeMounts|TestResolveActorTemplateForLaunch|TestBusyActorTemplateDeleteStopsNextGoldenBoot|TestGoldenResumeStopsOnTemplateDeletion|TestStrictTemplate.*|TestStrictStopCapabilityExactPod|TestStrictWorkerPlacement|TestStrictWorkerBindRejectsActorVersionChangedDuringProbe|TestPristinePinnedActorRetirement|TestOldResumeControllerRejectsStrictPlacementBeforeHandler|TestDetachedPullBoundedByPullTimeout|TestDeploymentPullOutlivesOrdinaryPullTimeout|TestDeploymentPullOwnersRemainIndependent|TestDeploymentPrewarmRejectsStaleRequest|TestSharedLayerTransportDeadlinePropagates|TestPrivateRegistryPullWithDockerConfig|TestDockerRegistryCredentialOverridesGCPFallback)$'
  if ! CGO_ENABLED=0 go test -json -count=1 -run "$test_pattern" \
    ./cmd/ateapi/internal/controlapi ./cmd/ateapi/internal/store/atepg ./cmd/atelet ./internal/ocispec ./internal/imagecache ./internal/backendstop > "$output_dir/tests.jsonl"; then
    tail -n 100 "$output_dir/tests.jsonl"
    exit 1
  fi
  awk '
    /"Action":"pass"/ {
      if (/"Test":"TestReadOnlyDurableMountValidationAndProjection"/) projected=1
      if (/"Test":"TestGVisorDurableReferenceMountKeepsWritablePreparationSeparate"/) shaped=1
      if (/"Test":"TestBuild_VolumeMounts"/) legacy=1
      if (/"Test":"TestResolveActorTemplateForLaunch"/) pinned=1
      if (/"Test":"TestBusyActorTemplateDeleteStopsNextGoldenBoot"/) deletion=1
      if (/"Test":"TestGoldenResumeStopsOnTemplateDeletion"/) cancelled=1
      if (/"Test":"TestStrictTemplateDeletesExactIncarnation"/) strict=1
      if (/"Test":"TestStrictTemplateDisappearsBeforeDeletionMarker"/) disappeared=1
      if (/"Test":"TestStrictStopCapabilityExactPod"/) capability=1
      if (/"Test":"TestStrictWorkerPlacement"/) placement=1
      if (/"Test":"TestStrictWorkerBindRejectsActorVersionChangedDuringProbe"/) bind_fence=1
      if (/"Test":"TestPristinePinnedActorRetirement"/) pristine_retirement=1
      if (/"Test":"TestOldResumeControllerRejectsStrictPlacementBeforeHandler"/) old_controller=1
      if (/"Test":"TestDetachedPullBoundedByPullTimeout"/) ordinary_pull=1
      if (/"Test":"TestDeploymentPullOutlivesOrdinaryPullTimeout"/) deployment_pull=1
      if (/"Test":"TestDeploymentPullOwnersRemainIndependent"/) separate_pulls=1
      if (/"Test":"TestDeploymentPrewarmRejectsStaleRequest"/) stale_request=1
      if (/"Test":"TestSharedLayerTransportDeadlinePropagates"/) transport_deadline=1
      if (/"Test":"TestPrivateRegistryPullWithDockerConfig"/) private_registry=1
      if (/"Test":"TestDockerRegistryCredentialOverridesGCPFallback"/) auth_priority=1
    }
    END { exit !(projected && shaped && legacy && pinned && deletion && cancelled && strict && disappeared && capability && placement && bind_fence && pristine_retirement && old_controller && ordinary_pull && deployment_pull && separate_pulls && stale_request && transport_deadline && private_registry && auth_priority) }
  ' "$output_dir/tests.jsonl"
  mkdir -p "$output_dir/verified-components"
  for component in ateapi atecontroller atelet ateom-gvisor; do
    CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -o "$output_dir/verified-components/$component" "./cmd/$component"
  done
  (
    cd "$output_dir/verified-components"
    sha256sum ateapi atecontroller atelet ateom-gvisor
  ) > "$output_dir/components.sha256"
  if [ "$build_mode" = verify-read-only-volume-oci ]; then
    export KO_DOCKER_REPO=example.invalid/substrate-verification
    export CGO_ENABLED=0
    for component in ateapi atecontroller atelet ateom-gvisor; do
      ./hack/run-tool.sh ko build --base-import-paths --platform=linux/amd64 --push=false \
        --oci-layout-path "$output_dir/oci/$component" \
        --ldflags="-X=github.com/agent-substrate/substrate/internal/version.Version=$substrate_version" \
        "./cmd/$component"
    done
    bash "$project_dir/scripts/verify-substrate-reference-oci.sh" "$source_dir/.ko.yaml" "$output_dir" "$substrate_version"
  fi
  exit 0
fi

if [[ "$build_mode" == atenet-follow || "$build_mode" == verify-atenet-ingress-oci ]]; then
  patch_files=(
    "${project_dir}/scripts/substrate-patches/0002-guest-output-stream-timeout.patch"
    "${project_dir}/scripts/substrate-patches/0003-disable-actor-tls-session-resumption.patch"
    "${project_dir}/scripts/substrate-patches/0007-ingress-client-mtls.patch"
  )
  for patch_file in "${patch_files[@]}"; do
    git apply --check "$patch_file"
    git apply "$patch_file"
  done
  GOPROXY="${AX_GOPROXY:-https://proxy.golang.org}" CGO_ENABLED=0 \
    go test -json -count=1 ./cmd/atenet/internal/router/... > "$output_dir/tests.jsonl" || {
    tail -n 75 "$output_dir/tests.jsonl"
    exit 1
  }
  printf 'SUBSTRATE_REVISION=%s\nSOURCE_ARCHIVE_SHA256=%s\nSUBSTRATE_BUILD_MODE=%s\n' \
    "$substrate_revision" "$source_checksum" "$build_mode" > "$output_dir/build.env"
  sha256sum "${patch_files[@]}" > "$output_dir/patch.sha256"
fi

if [[ "$build_mode" == verify-atenet-ingress-oci ]]; then
  grep -q '"Action":"pass".*"Test":"TestIngressClientAuth_RequiresClientCertificateOnEveryIngressListener"' "$output_dir/tests.jsonl"
  grep -q '"Action":"pass".*"Test":"TestIngressClientAuth_DisabledKeepsUpstreamListeners"' "$output_dir/tests.jsonl"
  KO_DOCKER_REPO=example.invalid/substrate-verification CGO_ENABLED=0 \
    ./hack/run-tool.sh ko build --base-import-paths --platform=linux/amd64 --push=false \
      --oci-layout-path "$output_dir/oci/atenet" \
      --ldflags="-X=github.com/agent-substrate/substrate/internal/version.Version=$substrate_version" ./cmd/atenet
  bash "$project_dir/scripts/verify-substrate-reference-oci.sh" "$source_dir/.ko.yaml" "$output_dir" "$substrate_version" atenet
  exit 0
fi

readonly registry="${DEV_REGISTRY_SERVER_ADDRESS:?}"
readonly registry_user="${REGISTRY_USER_NAME:-${IMAGE_REGISTRY_USER:-${CI_REGISTRY_USER:-}}}"
readonly registry_password="${REGISTRY_PASSWORD:-${IMAGE_REGISTRY_PASSWORD:-${CI_REGISTRY_PASSWORD:-}}}"
: "${registry_user:?Missing registry user}"
: "${registry_password:?Missing registry password}"
export GOPROXY="${AX_GOPROXY:-https://proxy.golang.org}"
export KO_DOCKER_REPO="${registry}/${IMAGE_NAMESPACE:?}/${IMAGE_PREFIX:?}-substrate"
export DOCKER_CONFIG
DOCKER_CONFIG=$(mktemp -d)
trap 'rm -rf "$DOCKER_CONFIG"; rm -f "$source_archive"' EXIT
# Preserve the pinned OCI digest while avoiding the runner's timed-out GCR
# endpoint. This is the same mirror used by the AX control-plane image.
sed -i 's|gcr.io/distroless/|gcr.io/distroless/|g' .ko.yaml

if [ "${SUBSTRATE_BUILD_MODE:-full}" = "strict-backend-stop" ]; then
  # The Runner cannot reach the daemon's default bridge; test on its host network.
  if ! tar --exclude=.git -czf - . | docker run --rm -i --network host \
    --mount type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock \
    --env DOCKER_HOST=unix:///var/run/docker.sock \
    --env TESTCONTAINERS_HOST_OVERRIDE=127.0.0.1 \
    --env TESTCONTAINERS_HUB_IMAGE_NAME_PREFIX=docker.io \
    --env CGO_ENABLED=0 --env GOFLAGS=-buildvcs=false --env GOPROXY \
    docker.io/library/golang:1.27.1-alpine sh -ec '
      mkdir /source
      tar -xzf - -C /source
      cd /source
      go test -json ./internal/backendstop ./cmd/ateapi/internal/controlapi ./cmd/ateapi/internal/scheduling ./cmd/ateapi/internal/store/... ./cmd/atelet ./cmd/ateom-gvisor -count=1
    ' > "$output_dir/tests.jsonl"; then
    tail -n 100 "$output_dir/tests.jsonl"
    exit 1
  fi
  # Database skips cannot satisfy the atomic template deletion gate.
  if ! awk '/"Test":"TestStrictTemplatePostgresGuard"/ && /"Action":"pass"/ { passed=1 } END { exit !passed }' "$output_dir/tests.jsonl"; then
    awk '/"Package":"[^"]*\/cmd\/ateapi\/internal\/store\/atepg"/ {print}' "$output_dir/tests.jsonl" | tail -n 80
    echo "Strict template PostgreSQL guard did not run successfully" >&2
    exit 1
  fi
  if ! awk '/"Test":"TestDeleteDataTag_WaitsForBorrower"/ && /"Action":"pass"/ { passed=1 } END { exit !passed }' "$output_dir/tests.jsonl"; then
    echo "DATA snapshot tag borrower guard did not run successfully" >&2
    exit 1
  fi
  # A modern kernel must pass both real owned-child pidfd cases and their parent.
  if ! awk '
    /"Package":"github.com\/agent-substrate\/substrate\/cmd\/ateom-gvisor"/ && /"Action":"pass"/ {
      if ($0 ~ /"Test":"TestStrictPausePIDFDRealOwnedChildAndReaperFence"/) parent=1
      if ($0 ~ /"Test":"TestStrictPausePIDFDRealOwnedChildAndReaperFence\/boot"/) boot=1
      if ($0 ~ /"Test":"TestStrictPausePIDFDRealOwnedChildAndReaperFence\/gofer"/) gofer=1
    }
    END { exit !(parent && boot && gofer) }
  ' "$output_dir/tests.jsonl"; then
    echo "Strict owned-child pidfd guard did not run successfully" >&2
    exit 1
  fi
  printf '%s' "$registry_password" | ./hack/run-tool.sh ko login "$registry" \
    --username "$registry_user" --password-stdin
  ./hack/run-tool.sh ko build --base-import-paths --platform=linux/amd64 \
    --tags="$substrate_version-strict-${CI_COMMIT_SHORT_SHA:?}" \
    --ldflags="-X=github.com/agent-substrate/substrate/internal/version.Version=$substrate_version" \
    ./cmd/ateapi ./cmd/atelet ./cmd/ateom-gvisor > "$output_dir/images.txt"
  printf 'SUBSTRATE_REVISION=%s\nSOURCE_ARCHIVE_SHA256=%s\nSUBSTRATE_BUILD_MODE=strict-backend-stop\n' \
    "$substrate_revision" "$source_checksum" > "$output_dir/build.env"
  sha256sum "${patch_files[@]}" > "$output_dir/patch.sha256"
  exit 0
fi

if [ "${SUBSTRATE_BUILD_MODE:-full}" = "atelet-cleanup" ]; then
  patch_file="${project_dir}/scripts/substrate-patches/0001-terminate-never-started-actor.patch"
  git apply --check "$patch_file"
  git apply "$patch_file"
  CGO_ENABLED=0 go test ./cmd/atelet -count=1
  printf '%s' "$registry_password" | ./hack/run-tool.sh ko login "$registry" \
    --username "$registry_user" --password-stdin
  ./hack/run-tool.sh ko build --base-import-paths --platform=linux/amd64 \
    --tags="$substrate_version-cleanup-${CI_COMMIT_SHORT_SHA:?}" \
    --ldflags="-X=github.com/agent-substrate/substrate/internal/version.Version=$substrate_version" \
    ./cmd/atelet > "$output_dir/images.txt"
  printf 'SUBSTRATE_REVISION=%s\nSOURCE_ARCHIVE_SHA256=%s\n' \
    "$substrate_revision" "$source_checksum" > "$output_dir/build.env"
  sha256sum "$patch_file" > "$output_dir/patch.sha256"
  exit 0
fi

if [ "${SUBSTRATE_BUILD_MODE:-full}" = "atenet-follow" ]; then
  printf '%s' "$registry_password" | ./hack/run-tool.sh ko login "$registry" \
    --username "$registry_user" --password-stdin
  ./hack/run-tool.sh ko build --base-import-paths --platform=linux/amd64 \
    --tags="$substrate_version-follow-${CI_COMMIT_SHORT_SHA:?}" \
    --ldflags="-X=github.com/agent-substrate/substrate/internal/version.Version=$substrate_version" \
    ./cmd/atenet > "$output_dir/images.txt"
  exit 0
fi

printf '%s' "$registry_password" | ./hack/run-tool.sh ko login "$registry" \
  --username "$registry_user" --password-stdin
./hack/run-tool.sh ko build --base-import-paths --platform=linux/amd64 \
  --tags="$substrate_version" \
  --ldflags="-X=github.com/agent-substrate/substrate/internal/version.Version=$substrate_version" \
  ./cmd/ateapi ./cmd/atecontroller ./cmd/atelet ./cmd/atenet \
  ./cmd/podcertcontroller ./cmd/ateom-gvisor ./demos/counter \
  > "$output_dir/images.txt"

for command in kubectl-ate ate-setup; do
  CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath \
    -ldflags="-X=github.com/agent-substrate/substrate/internal/version.Version=$substrate_version" \
    -o "$output_dir/$command" "./cmd/$command"
done
printf 'SUBSTRATE_REVISION=%s\nSUBSTRATE_VERSION=%s\nSUBSTRATE_IMAGE_REPO=%s\nSOURCE_ARCHIVE_SHA256=%s\n' \
  "$substrate_revision" "$substrate_version" "$KO_DOCKER_REPO" "$source_checksum" > "$output_dir/build.env"
sha256sum "$output_dir/kubectl-ate" "$output_dir/ate-setup" > "$output_dir/binaries.sha256"
