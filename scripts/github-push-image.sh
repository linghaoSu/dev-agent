#!/usr/bin/env bash
set -euo pipefail

image=${1:?Supply the built image tag}
output=$(mktemp)
trap 'rm -f "$output"' EXIT

# Registry manifest publication can fail after its layers were accepted.
for attempt in 1 2 3; do
  # Leave time in the 45-minute job to retry even if the registry stops responding.
  if timeout --verbose --kill-after=15s 8m docker push "$image" >"$output" 2>&1; then
    cat "$output"
    exit 0
  fi
  cat "$output" >&2
  if [[ "$attempt" == 3 ]]; then
    break
  fi
  sleep "$((attempt * 10))"
done

# Re-upload missing blobs through an independent client, without rebuilding the image.
if grep -Fq 'unknown blob' "$output"; then
  skopeo copy --digestfile "$output" "docker-daemon:$image" "docker://$image" >&2
  digest=$(cat "$output")
  size=$(skopeo inspect --raw "docker://$image" | wc -c)
  printf '%s: digest: %s size: %s\n' "$image" "$digest" "$size"
  exit 0
fi
exit 1
