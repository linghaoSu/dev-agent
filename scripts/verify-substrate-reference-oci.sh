#!/usr/bin/env bash
set -euo pipefail

ko_config=${1:?Supply the verified upstream ko config}
output=${2:?Supply the build directory}
version=${3:?Supply the pinned Substrate version}
shift 3
if (($# == 0)); then set -- ateapi atecontroller atelet ateom-gvisor; fi
base="$(awk '$1 == "defaultBaseImage:" {print $2}' "$ko_config")"
[[ "$base" =~ ^gcr\.io/distroless/static-debian13:[a-z0-9.-]+@sha256:[0-9a-f]{64}$ ]]
base_name="${base%@*}"
base="${base_name%:*}@${base#*@}"
temp="$(mktemp -d)"
trap 'rm -rf -- "$temp"' EXIT

# Read only the public base metadata for linux/amd64. The candidate paths below
# are local OCI layouts, never read from or written to a remote registry.
skopeo inspect --override-os linux --override-arch amd64 --config "docker://$base" > "$temp/base.json"
for component; do
  command=()
  case "$component" in
    ateapi) expected_flags=(grpc-listen-addr postgres-connection-string) ;;
    atecontroller) expected_flags=(ateapi-conn-spec ateapi-client-cert) ;;
    atelet) expected_flags=(grpc-server-cred-bundle image-cache-dir) ;;
    ateom-gvisor) expected_flags=(atunnel-credential-bundle pod-uid) ;;
    atenet) command=(router); expected_flags=(ingress-client-ca-file ingress-client-uri-san port-connect-tls) ;;
    *) exit 1 ;;
  esac
  layout="$output/oci/$component"
  manifest_digest="$(skopeo inspect --raw "oci:$layout" | sha256sum | cut -d ' ' -f 1)"
  config_digest="$(skopeo inspect --raw "oci:$layout" | jq -er '.config.digest | select(test("^sha256:[a-f0-9]{64}$"))')"
  image="substrate-reference-verification/$component:$version"
  skopeo inspect --config "oci:$layout" > "$temp/derived.json"
  jq -e --slurpfile base "$temp/base.json" --arg executable "/ko-app/$component" '
    . as $new | $base[0] as $old | ($old.rootfs.diff_ids | length) as $layers
    | $layers > 0 and $new.rootfs.diff_ids[:$layers] == $old.rootfs.diff_ids
    and ($new.rootfs.diff_ids | length) > $layers
    and $new.os == "linux" and $new.architecture == "amd64"
    and $new.config.Entrypoint == [$executable]
    and (($new.config.Cmd // []) | length) == 0
    and ($new.config.User // "") == ($old.config.User // "")
    and ($new.config.WorkingDir // "") == ($old.config.WorkingDir // "")
  ' "$temp/derived.json" >/dev/null

  # Import into the disposable CI daemon and read the ELF from the image used
  # for the default-entrypoint smoke, rather than from the standalone build.
  skopeo copy "oci:$layout" "docker-daemon:$image" >/dev/null
  container="$(docker create --network none "$image")"
  if ! docker cp "$container:/ko-app/$component" "$temp/executable"; then
    docker rm "$container" >/dev/null
    exit 1
  fi
  docker rm "$container" >/dev/null
  go version -m "$temp/executable" > "$temp/go-build.txt"
  grep -Eq "^[[:space:]]+path[[:space:]]+github.com/agent-substrate/substrate/cmd/$component$" "$temp/go-build.txt"
  for setting in GOOS=linux GOARCH=amd64 CGO_ENABLED=0; do
    grep -Eq "^[[:space:]]+build[[:space:]]+$setting$" "$temp/go-build.txt"
  done
  binary_digest="$(sha256sum "$temp/executable" | cut -d ' ' -f 1)"
  reported="$(timeout 15 docker run --rm --network none --read-only "$image" --version)"
  [[ "$reported" == *"$version"* && "$reported" == *"linux/amd64"* ]]
  help="$(timeout 15 docker run --rm --network none --read-only "$image" "${command[@]}" --help 2>&1)"
  for flag in "${expected_flags[@]}"; do
    grep -Fq -- "--$flag" <<<"$help"
  done
  jq -n --arg component "$component" --arg base "$base" \
    --arg manifestDigest "sha256:$manifest_digest" --arg configDigest "$config_digest" \
    --arg executableDigest "sha256:$binary_digest" --arg entrypoint "/ko-app/$component" --arg runtimeVersion "$reported" \
    '{component:$component,base:$base,manifestDigest:$manifestDigest,configDigest:$configDigest,
      executableDigest:$executableDigest,entrypoint:$entrypoint,runtimeVersion:$runtimeVersion}' > "$output/$component.oci.json"
  printf 'Verified local linux/amd64 OCI image and default entrypoint: %s\n' "$component"
done
