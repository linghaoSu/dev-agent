#!/usr/bin/env bash
# Shared checks for the builder and the consumer. Source from a trusted checkout.
inspect_nightly_addon_base() {
  local base=$1 scratch=$2 commit=$3 source=$4 backend=$5 core=$6 target_core
  docker pull --platform linux/amd64 "$base"
  docker image inspect "$base" > "$scratch/base.json"
  jq -e --arg commit "$commit" --arg source "$source" '
    .[0] | .Os == "linux" and .Architecture == "amd64"
    and .Config.Labels["org.opencontainers.image.revision"] == $commit
    and .Config.Labels["org.opencontainers.image.source"] == $source
  ' "$scratch/base.json" >/dev/null
  if [[ "$backend" == ax ]]; then
    target_core="$(jq -er '.[0].Config.Labels["io.dev-agent.core-runner"]' "$scratch/base.json")"
    [[ "$core" == "$target_core" ]]
  fi
}

inspect_nightly_addon_image() {
  local base=$1 image=$2 scratch=$3 recipe=$4
  docker pull --platform linux/amd64 "$image" >&2 || return
  docker image inspect "$image" > "$scratch/derived.json" || return
  jq -e --slurpfile old "$scratch/base.json" --arg recipe "$recipe" --arg baseName "${base%@*}" --arg baseDigest "${base#*@}" '
    .[0] as $new | $old[0][0] as $base
    | ($base.RootFS.Layers | length) as $layers
    | $layers > 0 and ($new.RootFS.Layers[:$layers] == $base.RootFS.Layers)
    and ($new.RootFS.Layers | length) > $layers
    and $new.Os == $base.Os and $new.Architecture == $base.Architecture
    and $new.Config.Entrypoint == $base.Config.Entrypoint
    and $new.Config.Cmd == $base.Config.Cmd
    and $new.Config.User == $base.Config.User
    and $new.Config.WorkingDir == $base.Config.WorkingDir
    and $new.Config.Labels["org.opencontainers.image.source"] == $base.Config.Labels["org.opencontainers.image.source"]
    and $new.Config.Labels["org.opencontainers.image.revision"] == $base.Config.Labels["org.opencontainers.image.revision"]
    and $new.Config.Labels["io.dev-agent.core-runner"] == $base.Config.Labels["io.dev-agent.core-runner"]
    and $new.Config.Labels["io.dev-agent.claude-addon.recipe-revision"] == $recipe
    and $new.Config.Labels["org.opencontainers.image.base.name"] == $baseName
    and $new.Config.Labels["org.opencontainers.image.base.digest"] == $baseDigest
  ' "$scratch/derived.json" >/dev/null || return
  bash "$(dirname "${BASH_SOURCE[0]}")/read-nightly-addon-provenance.sh" "$image" > "$scratch/provenance.json" || return

  jq -er '.[0].Config.Labels["io.dev-agent.claude-cli.version"] | select(test("^[0-9]+[.][0-9]+[.][0-9]+$"))' "$scratch/derived.json"
}
