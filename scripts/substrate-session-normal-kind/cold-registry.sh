#!/usr/bin/env bash
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_OS:-}" == Linux ]]
[[ "$(kubectl config current-context)" == kind-ci-agent-smoke ]]
[[ "$#" == 2 && "$1" =~ ^localhost:5001/ci-agent-normal-session@sha256:[a-f0-9]{64}$ ]]
target="$1"
receiver="$2"
accept="application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json"
manifest() {
  curl -fsS -H "Accept: $accept" "http://127.0.0.1:5001/v2/ci-agent-normal-session/manifests/$1"
}
image=$(manifest "${target##*@}")
if jq -e '.manifests' <<< "$image" >/dev/null; then
  platform=$(jq -er '.manifests[] | select(.platform.architecture == "amd64" and .platform.os == "linux") | .digest' <<< "$image")
  image=$(manifest "$platform")
fi
blob=$(jq -er '.layers[-1].digest | select(test("^sha256:[a-f0-9]{64}$"))' <<< "$image")
config=$(jq -er '.config.digest | select(test("^sha256:[a-f0-9]{64}$"))' <<< "$image")
config_file=$(mktemp "$RUNNER_TEMP/session-cold-oci-config.XXXXXX")
trap 'rm -f "$config_file"' EXIT
curl -fsS "http://127.0.0.1:5001/v2/ci-agent-normal-session/blobs/$config" > "$config_file"
[[ "sha256:$(sha256sum "$config_file" | cut -d ' ' -f1)" == "$config" ]]
docker run --detach --network kind --name kind-session-cold-registry \
  --entrypoint node --env "COLD_SESSION_BLOB=$blob" \
  --volume "$PWD/scripts/substrate-session-normal-kind/cold-registry.mjs:/run/cold-registry.mjs:ro" \
  "$receiver" /run/cold-registry.mjs >/dev/null
for (( attempt=0; attempt<20; attempt++ )); do
  if docker exec kind-session-cold-registry node -e 'fetch("http://127.0.0.1:5000/proof/ready").then(r => { if (r.status !== 204) process.exitCode = 1; }).catch(() => { process.exitCode = 1; })'; then
    break
  fi
  (( attempt < 19 ))
  sleep 1
done
patch=$(kubectl -n ate-system get daemonset atelet -o json | jq -cer '
  .spec.template.spec.containers | to_entries | map(select(.value.name == "atelet"))
  | select(length == 1) | .[0]
  | .key as $key | .value.args as $old
  | select(($old | map(select(. == "--localhost-registry-replacement=kind-registry:5000")) | length) == 1)
  | ($old | map(if . == "--localhost-registry-replacement=kind-registry:5000" then "--localhost-registry-replacement=kind-session-cold-registry:5000" else . end)) as $next
  | ("/spec/template/spec/containers/" + ($key|tostring) + "/args") as $path
  | [{op:"test",$path,value:$old},{op:"replace",$path,value:$next}]
')
kubectl -n ate-system patch daemonset atelet --type=json -p "$patch" >/dev/null
kubectl -n ate-system rollout status daemonset/atelet --timeout=180s
cache=$(docker exec ci-agent-smoke-control-plane sh -c 'root=/var/lib/ate/image-cache/manifests; test ! -d "$root" || find "$root" -type f')
if grep -qF "${target##*@sha256:}" <<< "$cache"; then
  echo "The exact Codex Session image must start with an empty native manifest cache" >&2
  exit 1
fi

layers=$(jq -cer '.rootfs.diff_ids | select(length > 0 and all(.[]; test("^sha256:[a-f0-9]{64}$"))) ' "$config_file")
while read -r layer; do
  if docker exec ci-agent-smoke-control-plane test -d "/var/lib/ate/image-cache/layers/${layer/:/\/}/fs"; then
    echo "The native Actor cache already contains one Session layer" >&2
    exit 1
  fi
done < <(jq -r '.[]' <<< "$layers")
printf 'Native Session layer cache initially empty (%s exact DiffIDs)
' "$(jq length <<< "$layers")"
