#!/usr/bin/env bash
set -euo pipefail

action=${1:?Specify state or publish}
repo=${GITHUB_REPOSITORY:?}
sha=${GITHUB_SHA:?}
[[ "$sha" =~ ^[a-f0-9]{40}$ ]]
event=${GITHUB_EVENT_NAME:?}
[[ "$event" == push || "$event" == schedule || ( "$event" == workflow_dispatch && "${NIGHTLY_MANUAL:-}" == true ) ]]
[[ "${GITHUB_REF:?}" == refs/heads/main ]]
[[ "$(git rev-parse HEAD)" == "$sha" ]]

manifest_asset_ids() {
  gh api --paginate "repos/$repo/releases/$1/assets" |
    jq -cs '[.[][] | select(.name == "deployment-manifest.json") | .id]'
}

download_manifest() {
  local id
  id=$(jq -er 'select(length == 1) | .[0] | select(type == "number" and . > 0)' <<< "$1")
  gh api -H 'Accept: application/octet-stream' "repos/$repo/releases/assets/$id" > "$2"
}

tag_target() {
  git ls-remote origin "refs/tags/$RELEASE_TAG" "refs/tags/$RELEASE_TAG^{}" |
    awk -v ref="refs/tags/$RELEASE_TAG" '$2 == ref {tag=$1} $2 == ref "^{}" {peeled=$1}
      END {print peeled ? peeled : tag}'
}

check_tag() {
  local target
  target=$(tag_target)
  [[ -z "$target" || "$target" == "$sha" ]]
}

if [[ "$event" == push ]]; then
  dev_tag="v0.0.0-dev.$sha"
fi

case "$action" in
  state)
    if [[ "$event" == push ]]; then
      export RELEASE_TAG="$dev_tag"
      name="Dev ${sha:0:12}"
      body="Test build from $sha. Deploy by the immutable image references in deployment-manifest.json."
    else
      run=$(gh api "repos/$repo/actions/runs/${GITHUB_RUN_ID:?}")
      created_at=$(jq -er --arg sha "$sha" --arg event "$event" '
        select(.event == $event and .head_branch == "main" and .head_sha == $sha) |
        .created_at | select(test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$"))
      ' <<< "$run")
      export RELEASE_TAG="v0.0.0-nightly.$(TZ=Asia/Shanghai date -d "$created_at" +%Y%m%d)"
      name="Nightly ${RELEASE_TAG##*.}"
      body="Daily test build from $sha. Deploy by the immutable image references in deployment-manifest.json."
    fi
    guides="https://github.com/$repo/blob/$RELEASE_TAG/docs"
    body+=$'\n\n'"\`tag=$RELEASE_TAG\` · [Deployment and recovery]($guides/operations/deploy.md) · [部署与恢复]($guides/zh/operations/deploy.md)"
    releases=$(gh api --paginate "repos/$repo/releases" |
      jq -cs --arg tag "$RELEASE_TAG" '[.[][] | select(.tag_name == $tag)]')
    count=$(jq length <<< "$releases")
    published=false
    if [[ "$count" == 0 ]]; then
      target=$(tag_target)
      [[ -z "$target" || "$target" == "$sha" ]]
      if [[ "$event" == push && -z "$target" ]]; then
        git fetch --quiet --no-tags --depth=1 origin refs/heads/main
        main_sha=$(git rev-parse FETCH_HEAD)
        [[ "$main_sha" =~ ^[a-f0-9]{40}$ ]]
        if [[ "$main_sha" != "$sha" ]]; then
          # A new tag created by GITHUB_TOKEN cannot add or modify workflow
          # files relative to the default branch. Compare the actual trees in
          # that direction. GitHub supplies ancestry for the shallow checkout.
          workflows=$(git diff --name-only --no-renames --diff-filter=AM "$main_sha" "$sha" -- .github/workflows/)
          if [[ -n "$workflows" ]]; then
            relation=$(gh api "repos/$repo/compare/$sha...$main_sha" --jq .status)
            if [[ "$relation" == ahead ]]; then
              printf 'Dev prerelease %s is superseded by %s with different workflow files.\n' "$sha" "$main_sha"
              printf 'superseded=true\n' >> "${GITHUB_OUTPUT:?}"
              exit 0
            fi
          fi
        fi
      fi
      release=$(jq -n --arg tag "$RELEASE_TAG" --arg sha "$sha" \
        --arg name "$name" --arg body "$body" \
        '{tag_name:$tag,target_commitish:$sha,name:$name,body:$body,draft:true,prerelease:true,make_latest:"false"}' |
        gh api --method POST "repos/$repo/releases" --input -)
      jq -e '.draft == true' <<< "$release" >/dev/null
    elif [[ "$count" == 1 ]]; then
      release=$(jq -c '.[0]' <<< "$releases")
    else
      echo 'The prerelease tag has multiple release records.' >&2
      exit 1
    fi
    id=$(jq -er --arg tag "$RELEASE_TAG" '
      select(.tag_name == $tag and .prerelease == true and (.draft | type == "boolean")) |
      .id | select(type == "number" and . > 0)
    ' <<< "$release")
    if [[ "$(jq -r .draft <<< "$release")" == true ]]; then
      if ! jq -e --arg sha "$sha" '.target_commitish == $sha' <<< "$release" >/dev/null; then
        if [[ "$event" != workflow_dispatch ]]; then
          echo 'The nightly draft targets an earlier commit. Use the manual nightly run to recover an empty draft.' >&2
          exit 1
        fi
        refs=$(git ls-remote origin "refs/tags/$RELEASE_TAG")
        if [[ -n "$refs" ]] || ! gh api --paginate "repos/$repo/releases/$id/assets" | jq -es '[.[][]] | length == 0' >/dev/null; then
          echo 'Cannot retarget a nightly draft with an existing tag or attached assets.' >&2
          exit 1
        fi
        release=$(gh api --method PATCH "repos/$repo/releases/$id" \
          -f "tag_name=$RELEASE_TAG" -f "target_commitish=$sha" -f "body=$body")
        jq -e --arg tag "$RELEASE_TAG" --argjson id "$id" \
          '.id == $id and .tag_name == $tag and .draft == true and .prerelease == true' <<< "$release" >/dev/null
      fi
      jq -e --arg sha "$sha" '.target_commitish == $sha' <<< "$release" >/dev/null
      check_tag
    else
      commit=$(gh api "repos/$repo/commits/$RELEASE_TAG" --jq .sha)
      [[ "$commit" =~ ^[a-f0-9]{40}$ ]]
      if [[ "$event" == push ]]; then test "$commit" = "$sha"; fi
      download_manifest "$(manifest_asset_ids "$id")" deployment-manifest.json
      GITHUB_SHA="$commit" bash scripts/github-release-manifest.sh deployment-manifest.json --published
      # The core Runner is immutable even if its add-on receipts are still missing.
      runner=$(jq -er .images.runner deployment-manifest.json)
      docker pull --platform linux/amd64 "$runner" >/dev/null
      codex_version=$(docker image inspect --format '{{ index .Config.Labels "io.dev-agent.codex-cli.version" }}' "$runner")
      [[ "$codex_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
      printf 'codex-version=%s\n' "$codex_version" >> "${GITHUB_OUTPUT:?}"
      published=true
    fi
    printf 'tag=%s\nid=%s\npublished=%s\n' "$RELEASE_TAG" "$id" "$published" >> "${GITHUB_OUTPUT:?}"
    ;;
  publish)
    if [[ "$event" == push ]]; then
      test "${RELEASE_TAG:?}" = "$dev_tag"
    else
      [[ "${RELEASE_TAG:?}" =~ ^v0\.0\.0-nightly\.[0-9]{8}$ ]]
    fi
    [[ "${RELEASE_ID:?}" =~ ^[0-9]+$ ]]
    release=$(gh api "repos/$repo/releases/$RELEASE_ID")
    jq -e --arg sha "$sha" --arg tag "$RELEASE_TAG"         '.target_commitish == $sha and .tag_name == $tag and .prerelease == true and (.draft | type == "boolean")' <<< "$release" >/dev/null
    check_tag
    bash scripts/github-release-manifest.sh deployment-manifest.json
    assets=$(manifest_asset_ids "$RELEASE_ID")
    case "$(jq length <<< "$assets")" in
      0)
        gh api "repos/$repo/releases/$RELEASE_ID" | jq -e '.draft == true' >/dev/null
        gh release upload --repo "$repo" "$RELEASE_TAG" deployment-manifest.json
        assets=$(manifest_asset_ids "$RELEASE_ID")
        ;;
      1) ;;
      *) exit 1 ;;
    esac
    download_manifest "$assets" uploaded.json
    cmp deployment-manifest.json uploaded.json
    if [[ "$(jq -r .draft <<< "$release")" == true ]]; then
      echo "Publishing the verified prerelease draft $RELEASE_TAG"
      gh api --method PATCH "repos/$repo/releases/$RELEASE_ID" -F draft=false |
        jq -e --arg tag "$RELEASE_TAG" --arg sha "$sha" \
          '.tag_name == $tag and .target_commitish == $sha and .draft == false and .prerelease == true' >/dev/null
    fi
    test "$(gh api "repos/$repo/commits/$RELEASE_TAG" --jq .sha)" = "$sha"
    ;;
  *) exit 2 ;;
esac
