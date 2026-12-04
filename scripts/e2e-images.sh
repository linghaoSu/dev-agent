# Sourced (". scripts/e2e-images.sh") by the merge request e2e jobs in
# .gitlab-ci.yml (.e2e-base before_script, e2e:prewarm) before anything reads
# SERVER_IMAGE / WEB_IMAGE / RUNNER_IMAGE.
#
# On a merge request, a build whose inputs the change does not touch is skipped
# (rules:changes with the .image-inputs lists), so no image exists for this
# commit. Each build that did run hands its image over as BUILT_<NAME>_IMAGE
# (a dotenv artifact the e2e jobs receive through their optional `needs`). A
# missing one means "not built in this pipeline": the image of the merge-base
# commit stands in. The change touches none of that image's inputs, so the
# merge base built the same image (main pipelines always build all three).
#
# Never guesses: the fallback is exactly the merge-base tag, and its absence
# is left to fail loudly (e2e:mock pulls every fallback first and stops with
# the reason). Outside merge request pipelines (e2e:nightly) nothing changes.
#
# Sets E2E_FALLBACK_IMAGES to the space-separated fallback images. Reports
# its choices on stderr, so stdout stays free for a caller's own output.

E2E_FALLBACK_IMAGES=""
if [ -n "${CI_MERGE_REQUEST_IID:-}" ]; then
  if [ -z "${CI_MERGE_REQUEST_DIFF_BASE_SHA:-}" ] || [ -z "${CI_COMMIT_SHORT_SHA:-}" ]; then
    echo "e2e images: CI_MERGE_REQUEST_DIFF_BASE_SHA or CI_COMMIT_SHORT_SHA is unset; cannot name the merge-base images" >&2
    exit 1
  fi
  e2e_images_base_tag="$(printf '%s' "$CI_MERGE_REQUEST_DIFF_BASE_SHA" | cut -c1-${#CI_COMMIT_SHORT_SHA})"
  for e2e_images_name in SERVER WEB RUNNER; do
    eval "e2e_images_built=\${BUILT_${e2e_images_name}_IMAGE:-}"
    eval "e2e_images_current=\${${e2e_images_name}_IMAGE:-}"
    if [ -n "$e2e_images_built" ]; then
      eval "${e2e_images_name}_IMAGE=\$e2e_images_built"
      echo "e2e images: $e2e_images_name built in this pipeline: $e2e_images_built" >&2
      continue
    fi
    e2e_images_fallback="${e2e_images_current%:*}:$e2e_images_base_tag"
    eval "${e2e_images_name}_IMAGE=\$e2e_images_fallback"
    E2E_FALLBACK_IMAGES="${E2E_FALLBACK_IMAGES:+$E2E_FALLBACK_IMAGES }$e2e_images_fallback"
    echo "e2e images: $e2e_images_name not rebuilt (this change does not touch its inputs); using the merge-base image $e2e_images_fallback" >&2
  done
  unset e2e_images_base_tag e2e_images_name e2e_images_built e2e_images_current e2e_images_fallback
fi
export SERVER_IMAGE WEB_IMAGE RUNNER_IMAGE E2E_FALLBACK_IMAGES
