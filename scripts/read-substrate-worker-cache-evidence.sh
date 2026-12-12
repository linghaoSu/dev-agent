#!/usr/bin/env bash
set -euo pipefail

context=${1:?Specify the target Kubernetes context}
digest=${2:?Specify the exact sha256 image digest}
window=${3:-8h}
if [[ ! "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  printf 'Specify the full sha256 image digest.\n' >&2
  exit 2
fi

cluster=(kubectl --context "$context" --request-timeout=30s -n ate-system)
pods="$("${cluster[@]}" get pods -l app=atelet -o json | jq -er '
  .items | select(length > 0) | .[] |
  [.metadata.name, any(.status.conditions[]?; .type == "Ready" and .status == "True")] | @tsv
')"

while IFS=$'\t' read -r pod ready; do
  "${cluster[@]}" logs "$pod" -c atelet --since="$window" --limit-bytes=8388608 |
    awk -v pod="$pod" -v ready="$ready" -v digest="$digest" '
      index($0,digest) {
        misses += /Image cache miss/
        pulled += /Image pulled into layer cache/
        hits += /Image cache hit/
        if (pulled && /Image cache hit/) hitsAfterPull++
        timeouts += /context deadline exceeded/
      }
      END {
        printf "pod/%s miss=%d pull=%d hit=%d deadline=%d ready=%s hit_after_pull=%d digest=%s\n",
          pod, misses, pulled, hits, timeouts, ready, hitsAfterPull, digest
      }
    '
done <<< "$pods"
