#!/usr/bin/env bash
set -euo pipefail
repo=linghaoSu/dev-agent
tag=${1:?Select a published Dev or Nightly tag}
receipt_dir=${2:?Specify a receipt directory}
if [[ "$tag" =~ ^v0\.0\.0-dev\.[a-f0-9]{40}$ ]]; then
  channel=dev
elif [[ "$tag" =~ ^v0\.0\.0-nightly\.[0-9]{8}$ ]]; then
  channel=nightly
else
  echo "Invalid Dev or Nightly release tag" >&2
  exit 1
fi

temp="$(mktemp -d)"
trap 'rm -rf -- "$temp"' EXIT
gh api "repos/$repo/releases/tags/$tag" > "$temp/release.json"
asset="$(jq -er --arg tag "$tag" '
  select(.tag_name == $tag and .draft == false and .prerelease == true and .published_at != null)
  | [.assets[] | select(.name == "deployment-manifest.json")]
  | select(length == 1) | .[0] | select(.state == "uploaded")
  | .digest | select(test("^sha256:[a-f0-9]{64}$"))' "$temp/release.json")"
commit="$(gh api "repos/$repo/commits/$tag" --jq '.sha')"
gh release download "$tag" --repo "$repo" --pattern deployment-manifest.json --dir "$temp"
manifest="$temp/deployment-manifest.json"
printf '%s  %s\n' "${asset#sha256:}" "$manifest" | sha256sum --check --status

# The publishing gate also checks all five immutable core references anonymously.
GITHUB_REPOSITORY="$repo" RELEASE_TAG="$tag" GITHUB_SHA="$commit" \
  bash scripts/github-release-manifest.sh "$manifest"
ax="$(jq -er .axRunner "$manifest")"
core="$(jq -er .images.runner "$manifest")"
printf '{"auths":{"ghcr.io":{}}}\n' > "$temp/registry-auth.json"
for image in "$core" "$ax"; do
  name=${image%@*}
  config="$temp/${name##*/}.config"
  skopeo inspect --authfile "$temp/registry-auth.json" --override-os linux --override-arch amd64 \
    --config "docker://$image" > "$config"
  jq -e --arg commit "$commit" --arg source "https://github.com/$repo" '
    .os == "linux" and .architecture == "amd64" and
    .config.Labels["org.opencontainers.image.revision"] == $commit and
    .config.Labels["org.opencontainers.image.source"] == $source' "$config" >/dev/null
  if [[ "$image" == "$ax" ]]; then
    jq -e --arg core "$core" '.config.Labels["io.dev-agent.core-runner"] == $core' "$config" >/dev/null
  fi
done

jq -n --arg sha "$asset" --slurpfile release "$manifest" \
  '$release[0] + {manifestDigest: $sha}' > "$receipt_dir/$channel-release.json"
printf 'AX_RELEASED_RUNNER=%s\nAX_RELEASE_CHANNEL=%s\n' "$ax" "$channel" >> "${GITHUB_ENV:?}"
