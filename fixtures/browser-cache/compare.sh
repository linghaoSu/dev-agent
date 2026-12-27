#!/usr/bin/env bash
# Each pair uses the same image, registry, host and empty OCI layout. No host cache is pruned.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
[[ ${BROWSER_LAYER:-} =~ ^sha256:[0-9a-f]{64}$ ]]
receipt=${RUNNER_TEMP:?}/browser-cache
mkdir "$receipt"
work=$(mktemp -d)
cleanup() {
  touch "$work/stop"
  if [[ -n ${sampler:-} ]]; then wait "$sampler" || true; fi
  if [[ -n ${registry:-} ]]; then docker rm -f "$registry" >/dev/null || true; fi
  rm -rf "$work"
}
trap cleanup EXIT
registry=$(docker run -d -p 127.0.0.1::5000 -e REGISTRY_LOG_FORMATTER=json registry:3)
address=$(docker port "$registry" 5000/tcp)
[[ $address =~ ^127\.0\.0\.1:[0-9]+$ ]]
api=http://$address/v2/browser
curl -fsS --retry 5 --retry-connrefused --max-time 3 "http://$address/v2/" >/dev/null
image=dev-agent-playwright:fixture
skopeo copy --format oci --dest-tls-verify=false --digestfile "$work/digest" \
  "docker-daemon:$image" "docker://$address/browser:fixture"
digest=$(cat "$work/digest")
curl -fsS -H 'Accept: application/vnd.oci.image.manifest.v1+json' "$api/manifests/$digest" > "$work/manifest"
echo "${digest#sha256:}  $work/manifest" | sha256sum -c --status
index=$(curl -fsS "$api/blobs/$(jq -er .config.digest "$work/manifest")" |
  jq -er --arg diff "$BROWSER_LAYER" '.rootfs.diff_ids | index($diff)')
layer=$(jq -er --argjson index "$index" '.layers[$index].digest' "$work/manifest")
[[ $layer =~ ^sha256:[0-9a-f]{64}$ ]]

unpack_browser() {
  echo "${layer#sha256:}  $blob" | sha256sum -c --status
  mkdir "$trial/unpacked"
  tar --no-same-owner -xf "$blob" -C "$trial/unpacked" --wildcards '*opt/ci-agent/playwright/browsers*'
  test -d "$browsers"
}

first_request() {
  docker run --rm --network none --pull never --entrypoint node -i \
    --mount "type=bind,source=$browsers,target=/opt/ci-agent/playwright/browsers,readonly" \
    "$image" --input-type=module < fixtures/browser-cache/first-request.mjs
}

measure() {
  local state=$1 since start ready peak extraction=
  rm -f "$work/stop"
  (while [[ ! -e $work/stop ]]; do du -s -B1 "$trial" 2>/dev/null || true; sleep 0.1; done) > "$work/usage" &
  sampler=$!
  since=$(date -u +%FT%T.%NZ)
  start=$(date +%s%3N)
  if [[ $state == cold ]]; then
    test ! -e "$blob"
    if [[ $mode == prepull ]]; then
      curl -fsS --max-time 60 "$api/blobs/$layer" > "$blob"
      # Unpack the pinned browser while the other layers are arriving.
      unpack_browser &
      extraction=$!
    fi
    TMPDIR="$trial" XDG_CACHE_HOME="$trial/cache" skopeo copy --preserve-digests --src-tls-verify=false \
      "docker://$address/browser@$digest" "oci:$store:runtime" >/dev/null
    if [[ -n $extraction ]]; then wait "$extraction"; else unpack_browser; fi
  fi
  cmp "$work/manifest" "$store/blobs/sha256/${digest#sha256:}"
  ready=$(first_request)
  [[ $ready =~ ^[0-9]+$ && $ready -gt $start ]]
  touch "$work/stop"
  wait "$sampler"
  sampler=
  du -s -B1 "$trial" >> "$work/usage"
  peak=$(awk '$1 > peak { peak = $1 } END { print peak }' "$work/usage")
  docker logs --since "$since" "$registry" > "$work/requests" 2>&1
  jq -Rcen --arg mode "$mode" --arg state "$state" --arg image "$digest" --arg layer "$layer" \
      --argjson round "$round" --argjson elapsed "$((ready - start))" --argjson peak "$peak" '
    [inputs | select(startswith("{")) | fromjson |
      select(.["http.request.method"] == "GET" and .["http.response.status"] == 200)] as $gets |
    {round:$round, mode:$mode, state:$state, image:$image, layer:$layer, firstRequestMs:$elapsed,
      registryBytes: ($gets | map(.["http.response.written"]) | add // 0), sampledPeakBytes:$peak,
      browserGets: ($gets | map(select(.["http.request.uri"] | endswith("/blobs/" + $layer))) | length)}
  ' "$work/requests" | tee -a "$receipt/starts.jsonl"
}

check_budget() {
  # A synthetic unreachable blob takes this disposable layout over budget.
  local budget unused before after
  budget=$(( $(du -s -B1 "$store" | cut -f1) + 1048576 ))
  dd if=/dev/zero of="$work/idle" bs=1M count=4 status=none
  unused="$store/blobs/sha256/$(sha256sum < "$work/idle" | cut -d' ' -f1)"
  test ! -e "$unused"
  mv "$work/idle" "$unused"
  before=$(du -s -B1 "$store" | cut -f1)
  test "$before" -gt "$budget"
  umoci gc --layout "$store"
  after=$(du -s -B1 "$store" | cut -f1)
  test ! -e "$unused"
  test "$after" -le "$budget"
  skopeo inspect --raw "oci:$store:runtime" | cmp - "$work/manifest"
  jq -r '.config.digest, .layers[].digest' "$work/manifest" | while read -r id; do
    echo "${id#sha256:}  $store/blobs/sha256/${id#sha256:}" | sha256sum -c --status
  done
  # Exercise the retained layer again without counting this request in the timing sample.
  rm -rf "$trial/unpacked"
  unpack_browser
  first_request >/dev/null
  jq -n --arg image "$digest" --argjson budget "$budget" --argjson before "$before" --argjson after "$after" \
    '{image:$image, budgetBytes:$budget, beforeBytes:$before, afterBytes:$after, referencedLayersVerified:true, recoveryStatus:200}' > "$receipt/budget.json"
}

for round in {1..5}; do
  modes=(demand prepull)
  if ((round % 2 == 0)); then modes=(prepull demand); fi
  for mode in "${modes[@]}"; do
    trial=$work/$round-$mode
    store=$trial/oci
    blob=$store/blobs/sha256/${layer#sha256:}
    browsers=$trial/unpacked/opt/ci-agent/playwright/browsers
    mkdir "$trial"
    umoci init --layout "$store"
    mkdir -p "$store/blobs/sha256"
    measure cold
    measure warm
    if [[ $round == 5 && $mode == prepull ]]; then check_budget; fi
    rm -rf "$trial"
  done
done
