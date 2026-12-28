#!/usr/bin/env bash
# Build outside the pull daemon. Separate runners receive the same five cold layer sets.
set -euo pipefail
mode=${1:?Expected serial or parallel}
work=$(mktemp -d)
trap 'docker buildx rm pull-builder >/dev/null 2>&1 || true; docker rm -f pull-registry >/dev/null 2>&1 || true; rm -rf -- "$work"' EXIT
docker run -d --name pull-registry -p 127.0.0.1::5000 -e REGISTRY_LOG_FORMATTER=json registry:3
address=$(docker port pull-registry 5000/tcp)
curl -fsS --retry 5 --retry-connrefused --max-time 2 "http://$address/v2/" >/dev/null
printf '[registry."%s"]\n  http = true\n' "$address" > "$work/buildkit.toml"
docker buildx create --name pull-builder --driver docker-container --driver-opt network=host \
  --buildkitd-config "$work/buildkit.toml"
mkdir "$work/context"
printf 'FROM scratch\nCOPY base /base\nCOPY role /role\n' > "$work/context/Dockerfile"

for round in {1..5}; do
  # BuildKit uses size and mtime to decide whether it needs to sync a changed file.
  python3 -c 'import random,sys; n = int(sys.argv[1]); sys.stdout.buffer.write(random.Random(n).randbytes(8388608+n))' "$round" > "$work/context/base"
  : > "$work/images"
  for component in server web runner postgres addon; do
    echo "$component $round" > "$work/context/role"
    touch -d "@$((1700000000 + round))" "$work/context/"*
    docker buildx build --builder pull-builder --platform linux/amd64 --push --provenance=false --quiet \
      --build-arg SOURCE_DATE_EPOCH=1700000000 --metadata-file "$work/meta" \
      --tag "$address/fixture:$component-$round" "$work/context"
    digest=$(jq -er '."containerimage.digest"' "$work/meta")
    echo "$component $address/fixture@$digest" >> "$work/images"
    if docker image inspect "$address/fixture@$digest" >/dev/null 2>&1; then exit 1; fi
  done
  layer=$(curl -fsS -H 'Accept: application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json' \
    "http://$address/v2/fixture/manifests/$digest" | jq -er '.layers[0].digest')
  jq -Rn '[inputs|split(" ")|{key:.[0],value:.[1]}]|from_entries' "$work/images" > "$work/pins"
  jq '{images: del(.addon)}' "$work/pins" > "$work/manifest"
  jq '{CODING_AGENT_ADDONS: ([{id:"addon-ink",image:.addon}]|tojson)}' "$work/pins" > "$work/settings"
  since=$(date -u +%FT%T.%NZ)
  start=$(date +%s%3N)
  failed=false
  if [[ $mode == serial ]]; then
    while read -r component image; do
      if ! docker pull --quiet --platform linux/amd64 -- "$image" >/dev/null ||
          [[ $(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$image") != linux/amd64 ]]; then
        failed=true
        break
      fi
    done < "$work/images"
  else
    bash deploy/pull-release.sh "$work/manifest" "$work/settings" || failed=true
  fi
  elapsed=$(( $(date +%s%3N) - start ))
  docker logs --since "$since" pull-registry > "$work/requests" 2>&1
  jq -Rcen --arg mode "$mode" --arg layer "$layer" --argjson round "$round" --argjson elapsed "$elapsed" --argjson failed "$failed" '
    [inputs | select(startswith("{")) | fromjson |
      select(.["http.request.method"] == "GET")] as $gets |
    [$gets[] | select(.["http.response.status"] == 200 and (.["http.request.uri"] | endswith("/blobs/" + $layer))) |
      .["http.response.duration"]] as $durations |
    {mode:$mode,round:$round,elapsedMs:$elapsed,bytes:($gets|map(.["http.response.written"])|add // 0),
     sharedLayer:$layer,sharedGets:$durations,failed:$failed} |
    .cold = (.bytes >= 8388608 and (.sharedGets | length) > 0)
  ' "$work/requests" | tee -a "$RUNNER_TEMP/pulls.jsonl"
done
jq -es '(map(.sharedLayer) | unique | length == 5) and all(.[]; .cold and (.failed | not))' "$RUNNER_TEMP/pulls.jsonl" >/dev/null
