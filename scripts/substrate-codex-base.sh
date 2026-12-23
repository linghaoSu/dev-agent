#!/usr/bin/env bash

verify_substrate_codex_base() {
  local image=$1 recipe=$2 version=$3
  shift 3
  local workspace_repo=linghaoSu/dev-agent
  [[ "$image" =~ ^ghcr\.io/linghaosu/dev-agent-substrate-codex@sha256:[a-f0-9]{64}$ && "$recipe" =~ ^[a-f0-9]{40}$ ]] || return 2

  local signer_workflow=${SUBSTRATE_ADDON_SIGNER_WORKFLOW:-.github/workflows/substrate-addon-image.yml}
  case "$signer_workflow" in
    .github/workflows/substrate-addon-image.yml|.github/workflows/ci-and-release.yml) ;;
    *) echo "Refusing untrusted signer workflow: $signer_workflow" >&2; return 2 ;;
  esac
  if ! gh attestation verify "oci://$image" --repo "$workspace_repo" \
      --signer-workflow "$workspace_repo/$signer_workflow" \
      --source-ref refs/heads/main --source-digest "$recipe" --deny-self-hosted-runners >&2; then
    local alt_workflow=".github/workflows/ci-and-release.yml"
    if [[ "$signer_workflow" == "$alt_workflow" ]]; then alt_workflow=".github/workflows/substrate-addon-image.yml"; fi
    gh attestation verify "oci://$image" --repo "$workspace_repo" \
      --signer-workflow "$workspace_repo/$alt_workflow" \
      --source-ref refs/heads/main --source-digest "$recipe" --deny-self-hosted-runners >&2 || return
  fi
  docker "$@" pull --platform linux/amd64 "$image" >/dev/null || return
  [[ "$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$image")" == linux/amd64 &&
    "$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.source" }}' "$image")" == "https://github.com/$workspace_repo" &&
    "$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "$image")" == "$recipe" &&
    "$(docker image inspect --format '{{ index .Config.Labels "io.dev-agent.substrate.component" }}' "$image")" == codex &&
    "$(docker image inspect --format '{{ index .Config.Labels "io.dev-agent.codex-cli.version" }}' "$image")" == "$version" ]]
}
