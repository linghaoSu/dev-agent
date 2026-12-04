#!/usr/bin/env bash
set -euo pipefail

action=${1:?Specify state or publish}
repo=${GITHUB_REPOSITORY:?}
sha=${GITHUB_SHA:?}
[[ "$sha" =~ ^[a-f0-9]{40}$ ]]
[[ "${GITHUB_EVENT_NAME:?}" == schedule && "${GITHUB_REF:?}" == refs/heads/main ]]
[[ "$(git rev-parse HEAD)" == "$sha" ]]

asset_count() {
  gh api --paginate "repos/$repo/releases/$1/assets" |
    jq -s '[.[][] | select(.name == "deployment-manifest.json")] | length'
}

check_tag() {
  local existing target
  existing=$(git ls-remote origin "refs/tags/$RELEASE_TAG" "refs/tags/$RELEASE_TAG^{}")
  if [[ -n "$existing" ]]; then
    target=$(awk -v ref="refs/tags/$RELEASE_TAG" '$2 == ref {tag=$1} $2 == ref "^{}" {peeled=$1}
      END {print peeled ? peeled : tag}' <<< "$existing")
    [[ "$target" == "$sha" ]]
  fi
}

case "$action" in
  state)
    run=$(gh api "repos/$repo/actions/runs/${GITHUB_RUN_ID:?}")
    created_at=$(jq -er --arg sha "$sha" '
      select(.event == "schedule" and .head_branch == "main" and .head_sha == $sha) |
      .created_at | select(test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$"))
    ' <<< "$run")
    export RELEASE_TAG="v0.0.0-nightly.$(TZ=Asia/Shanghai date -d "$created_at" +%Y%m%d)"
    releases=$(gh api --paginate "repos/$repo/releases" |
      jq -cs --arg tag "$RELEASE_TAG" '[.[][] | select(.tag_name == $tag)]')
    count=$(jq length <<< "$releases")
    published=false
    if [[ "$count" == 0 ]]; then
      check_tag
      gh release create --repo "$repo" "$RELEASE_TAG" --target "$sha" --draft --prerelease --latest=false \
        --title "Nightly ${RELEASE_TAG##*.}" --notes "Daily test build from `$sha`. Deploy by the immutable image references in deployment-manifest.json."
      release=$(gh release view --repo "$repo" "$RELEASE_TAG" --json databaseId,isDraft,isPrerelease,targetCommitish,tagName)
      release=$(jq -c '{id:.databaseId,draft:.isDraft,prerelease:.isPrerelease,target_commitish:.targetCommitish,tag_name:.tagName}' <<< "$release")
      jq -e '.draft == true' <<< "$release" >/dev/null
    elif [[ "$count" == 1 ]]; then
      release=$(jq -c '.[0]' <<< "$releases")
    else
      echo 'The nightly tag has multiple release records.' >&2
      exit 1
    fi
    id=$(jq -er --arg tag "$RELEASE_TAG" '
      select(.tag_name == $tag and .prerelease == true and (.draft | type == "boolean")) |
      .id | select(type == "number" and . > 0)
    ' <<< "$release")
    if [[ "$(jq -r .draft <<< "$release")" == true ]]; then
      jq -e --arg sha "$sha" '.target_commitish == $sha' <<< "$release" >/dev/null
      check_tag
    else
      commit=$(gh api "repos/$repo/commits/$RELEASE_TAG" --jq .sha)
      [[ "$commit" =~ ^[a-f0-9]{40}$ ]]
      test "$(asset_count "$id")" = 1
      gh release download --repo "$repo" "$RELEASE_TAG" --pattern deployment-manifest.json
      GITHUB_SHA="$commit" bash scripts/github-release-manifest.sh deployment-manifest.json
      published=true
    fi
    printf 'tag=%s\nid=%s\npublished=%s\n' "$RELEASE_TAG" "$id" "$published" >> "${GITHUB_OUTPUT:?}"
    ;;
  publish)
    [[ "${RELEASE_TAG:?}" =~ ^v0\.0\.0-nightly\.[0-9]{8}$ ]]
    [[ "${RELEASE_ID:?}" =~ ^[0-9]+$ ]]
    gh api "repos/$repo/releases/$RELEASE_ID" |
      jq -e --arg sha "$sha" --arg tag "$RELEASE_TAG"         '.target_commitish == $sha and .tag_name == $tag and .prerelease == true' >/dev/null
    check_tag
    bash scripts/github-release-manifest.sh deployment-manifest.json
    case "$(asset_count "$RELEASE_ID")" in
      0)
        gh api "repos/$repo/releases/$RELEASE_ID" | jq -e '.draft == true' >/dev/null
        gh release upload --repo "$repo" "$RELEASE_TAG" deployment-manifest.json
        ;;
      1) ;;
      *) exit 1 ;;
    esac
    gh release download --repo "$repo" "$RELEASE_TAG" --pattern deployment-manifest.json --output uploaded.json
    cmp deployment-manifest.json uploaded.json
    gh release edit --repo "$repo" "$RELEASE_TAG" --draft=false --prerelease --latest=false
    test "$(gh api "repos/$repo/commits/$RELEASE_TAG" --jq .sha)" = "$sha"
    ;;
  *) exit 2 ;;
esac
