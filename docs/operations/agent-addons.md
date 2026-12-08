# Operator-built agent images

The public runner includes Codex and OpenCode. The public AX runner inherits the
same agent set. Deployments that select Claude Code or Cursor must supply a
compatible operator-managed image before switching their runner configuration.

When the selected executable is missing, ordinary Docker and AX tasks record the cause in the task's run log. Use a Runner image containing the selected CLI before retrying.

## Build with authorization

Use isolated remote CI. Confirm that your authorization covers installing and
running the original vendor CLI and distributing your derived image to its
intended users. Keep user credentials out of the image and give authorized users
the vendor's own authentication flow. The recipe retains the original binaries.

- [Claude Code license and conditions for preinstallation](https://code.claude.com/docs/en/legal-and-compliance)
- [Cursor software terms](https://cursor.com/terms-of-service)

For Linux amd64, use `docker/runner-agent-addons.Dockerfile` with a full digest
reference. It installs Claude Code 2.1.336 from the official npm lock, uses the
official Cursor Linux archive for the pinned release, checks its SHA-256, and
runs both version probes with a temporary home. It inherits the base entrypoint,
PTY helpers, configured account directories, and build caches.

```bash
docker buildx build --platform linux/amd64 \
  --build-arg PUBLIC_RUNNER_IMAGE="$BASE_IMAGE_DIGEST" \
  --file docker/runner-agent-addons.Dockerfile \
  --tag "$AUTHORIZED_DERIVED_IMAGE" \
  --push .
```

Use the digest from the finished, verified push to configure your deployment.
The base for a Docker deployment is the `runner` digest in the release manifest.
Point `CLAUDE_RUNNER_IMAGE` and `CURSOR_RUNNER_IMAGE` to the compatible derived
digest, or keep an operator-built image as the default if selected agents rely on
that default. The AX base is the independently verified `ax-runner` digest. Set
`AX_RUNNER_IMAGE` to its AX-specific derivative if that cluster needs the
additional agents.

Before switching, verify the selected agent starts through its normal entrypoint,
its authorization and PTY work, and its existing home and caches remain
available. Leave existing session image identities in place until their normal
lifecycle ends.

## Build a Claude-only add-on for a Nightly

In an operator-controlled GitHub Actions job, check out a reviewed commit of
this repository that contains the recipe below. Use an isolated Linux amd64
runner with GitHub CLI, jq, Docker Buildx, and write access to an operator-owned
registry. Create the destination packages with restricted access before
building. Grant pull access separately to the Docker host or AX runner pool.
The public repository's Nightly workflow does not build these packages.

The manual **Nightly add-on provenance** workflow can build both Claude variants
in disposable GitHub Actions runners and check the CLI version with networking
disabled. It uses the selected published Nightly, with no package upload or
deployment receipt.

When authorized to run the original Cursor CLI, select `verify-cursor` to build
the full add-on on the same bases. The offline check verifies the pinned Cursor
version, the CLI options used for reviews, and the inherited Git and ripgrep
executables.

### Verify an authenticated Cursor review

On an authorized disposable GitHub runner, use the Docker full add-on built from
the verified Runner digest. Select a model available to an existing approved
Cursor API key and supply the path to that key from the runner's private secret
store. Use the isolated PostgreSQL and Redis setup from the Docker incremental
review job, with dependencies installed, Prisma generated and migrations applied.
Pull or build the add-on before running this command. Keep the key file outside
the checkout and the published artifacts.

```bash
INCREMENTAL_FIXTURE_IMAGE="$(docker image inspect --format '{{.Id}}' "$CURSOR_REVIEW_IMAGE")" \
  pnpm exec tsx fixtures/incremental-review-parity/docker.mts cursor \
    "$CURSOR_REVIEW_MODEL" "$CURSOR_REVIEW_KEY_FILE"
```

The command makes a real model request using a synthetic repository. The normal
signed `/review` webhook sends the report to an isolated GitLab fixture.
Success verifies the pinned CLI, a model tool that reads a value from the exact
checkout, one structured inline finding delivered by Reporter at the fixed head,
and removal of the original container on MR close. The isolated runner removes
its temporary workspace and credential copy on exit.

For AX, reuse the disposable Kind setup in the AX lifecycle job, including the
loopback Guest Router and PostgreSQL, and the normal Kind teardown. Supply
`AX_ROLLOUT_NATIVE_BASE` as the digest of an authorized full add-on built from
the published AX Runner base and available in the job's registry. Use an
existing approved SOCKS relay at the Kind gateway already admitted by the
fixture. Use a relay restricted to the Cursor vendor endpoints for the
approved account, with vendor TLS preserved through CONNECT. Keep the relay
URL in a private file outside the checkout.

```bash
FIXTURE_AX_INCREMENTAL_REVIEW=1 bash fixtures/ax-controlled-rollout/with-control-plane.sh \
  env -u AX_HTTP_PROXY AX_SOCKS_PROXY_FILE="$CURSOR_REVIEW_PROXY_FILE" \
  pnpm exec tsx fixtures/incremental-review-parity/ax.mts cursor \
    "$CURSOR_REVIEW_MODEL" "$CURSOR_REVIEW_KEY_FILE"
```

The AX command uses the same synthetic repository and report assertions. It
also checks the original sealed Guest preparation, the selected Actor image,
credential reservation release, and retirement of the Actor and Task. The
command is available for a disposable runner that already has the approved
relay and binding. The default hosted matrix keeps its synthetic upstreams.

In Dev Agent, maintainers can manually run **Operator Claude add-on** from
`main` with the full release tag. It publishes both variants to the separate
public GHCR add-on package. Once both digests are verified, the workflow attaches
`claude-addon-images.json` to the selected base release. It lists the exact
image and base digests for Docker and AX. The full receipts remain workflow
artifacts. The images include the CLI. Configure agent credentials at runtime.

From a private operator repository, call the reusable workflow below after
replacing `RECIPE_SHA` in both fields with the same approved full commit and
setting the Nightly tag. Grant the caller write access to its restricted
`ghcr.io/<owner>/<repository>-claude-addon` package. The workflow produces
separate Docker and AX receipt artifacts for the existing operator verification
and deployment steps.

```yaml
jobs:
  claude-addon:
    uses: linghaoSu/dev-agent/.github/workflows/operator-claude-addon.yml@RECIPE_SHA
    permissions:
      contents: read
      packages: write
    with:
      nightly-tag: v0.0.0-nightly.YYYYMMDD
      recipe-sha: RECIPE_SHA
```

For another registry, run one command per backend. The destination variables
identify operator-owned image repositories without a tag.

```bash
scripts/build-nightly-claude-addon.sh "$NIGHTLY_TAG" docker "$DOCKER_ADDON_REPOSITORY" docker-addon.json
scripts/build-nightly-claude-addon.sh "$NIGHTLY_TAG" ax "$AX_ADDON_REPOSITORY" ax-addon.json
```

The scripts also accept a published `v0.0.0-dev.<full-commit>` tag. The tag
suffix must equal the verified release commit. Pass that tag in the existing
`nightly-tag` workflow input. An automated receiver must explicitly support
Dev add-ons before it can deploy their receipts.

The script verifies the published release's manifest digest and commit. Docker
uses its `.images.runner` and AX uses its `.axRunner`. The `claude` build target
installs only Claude Code. It verifies the pushed digest, confirms that the
derived image retains the selected base's ordered layers, platform, launcher,
and user, and runs `claude --version` against the pushed image with networking
disabled. Keep the resulting JSON receipt as a restricted CI artifact. It
records the image digest, base digest, release and recipe commits, installed
version, and the BuildKit SLSA v0.2 predicate.

The Claude package is built as a separate filesystem layer shared by the
Docker and AX add-ons. When the package and its build recipe stay the same,
changing the Runner base preserves the Claude layer's digest so a worker
with that layer already cached can reuse it.

For a direct Compose deployment, set `CLAUDE_RUNNER_IMAGE` to the Docker
receipt's `image` and, for AX, set `AX_RUNNER_IMAGE` to the AX receipt's
`image`. If you deploy through an automated release receiver, it must support
operator images explicitly and verify their receipts. Do not edit the public
deployment manifest or replace a core image tag to fit a receiver.

After configuration, open a new Claude session on each intended route.
Confirm that Claude starts, the configured model answers a short prompt, and
the session closes normally. The build receipt verifies the image and CLI.
Authentication and session behavior are verified by this deployment check.

### Verify a receipt before deploying

Run the verifier on an isolated Linux amd64 runner with read access to the
approved registry. Supply the manifest, asset digest, tag, and commit from your
trusted Nightly release check. Obtain the approved image digest and recipe
commit from your operator approval, independently of the receipt.

```bash
scripts/verify-nightly-claude-addon.sh deployment-manifest.json "$MANIFEST_SHA256" \
  "$NIGHTLY_TAG" "$RELEASE_COMMIT" ax "$APPROVED_AX_IMAGE" \
  "$APPROVED_RECIPE_COMMIT" ax-addon.json
```

Use `docker` and the approved Docker image for the Docker receipt. The verifier
reads the base and add-on by digest, compares actual image metadata and layers,
and reads the actual provenance. It prints the verified image reference on
success. It requires the recipe revision label emitted by the current builder.
The operator's approval identifies the trusted artifact. Image labels and
BuildKit provenance can describe an artifact, but do not independently identify
its publisher. The verifier does not run the add-on.
