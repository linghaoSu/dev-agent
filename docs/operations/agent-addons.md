# Operator-built agent images

The public runner includes Codex and OpenCode. Deployments that select Claude Code must supply a
compatible operator-managed image before switching their runner configuration.

When the selected executable is missing, Docker tasks record the cause in the task's run log. Use a Runner image containing the selected CLI before retrying.

## Build with authorization

Use isolated remote CI. Confirm that your authorization covers installing and
running the original vendor CLI and distributing your derived image to its
intended users. Keep user credentials out of the image and give authorized users
the vendor's own authentication flow. The recipe retains the original binaries.

- [Claude Code license and conditions for preinstallation](https://code.claude.com/docs/en/legal-and-compliance)

For Linux amd64, use `docker/runner-agent-addons.Dockerfile` with a full digest
reference. It installs Claude Code 2.1.336 from the official npm lock and checks
the CLI version with a temporary home. It inherits the base entrypoint,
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
Point `CLAUDE_RUNNER_IMAGE` to the compatible derived
digest, or keep an operator-built image as the default if selected agents rely on
that default. Substrate uses independently signed role images.

Before switching, verify the selected agent starts through its normal entrypoint,
its authorization and PTY work, and its existing home and caches remain
available. Leave existing session image identities in place until their normal
lifecycle ends.

## Build a Claude-only add-on for a Nightly

In an operator-controlled GitHub Actions job, check out a reviewed commit of
this repository that contains the recipe below. Use an isolated Linux amd64
runner with GitHub CLI, jq, Docker Buildx, and write access to an operator-owned
registry. Create the destination packages with restricted access before
building. Grant pull access separately to the Docker host.
The public repository's Nightly workflow does not build these packages.

The manual **Nightly add-on provenance** workflow can build the Docker add-on
in disposable GitHub Actions runners and check the CLI version with networking
disabled. It uses the selected published Nightly, with no package upload or
deployment receipt.

In Dev Agent, maintainers can manually run **Operator Claude add-on** from
`main` with the full release tag. It publishes the Docker add-on to the separate
public GHCR add-on package. Once the image digest is verified, the workflow attaches
`claude-addon-images.json` to the selected base release. It lists the exact
image and base digests for Docker. The full receipt remains a workflow
artifact. The images include the CLI. Configure agent credentials at runtime.

From a private operator repository, call the reusable workflow below after
replacing `RECIPE_SHA` in both fields with the same approved full commit and
setting the Nightly tag. Grant the caller write access to its restricted
`ghcr.io/<owner>/<repository>-claude-addon` package. The workflow produces
a Docker receipt artifact for the existing operator verification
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
```

The scripts also accept a published `v0.0.0-dev.<full-commit>` tag. The tag
suffix must equal the verified release commit. Pass that tag in the existing
`nightly-tag` workflow input. An automated receiver must explicitly support
Dev add-ons before it can deploy their receipts.

The script verifies the published release's manifest digest and commit. Docker
uses its `.images.runner`. The `claude` build target
installs only Claude Code. It verifies the pushed digest, confirms that the
derived image retains the selected base's ordered layers, platform, launcher,
and user, and runs `claude --version` against the pushed image with networking
disabled. Keep the resulting JSON receipt as a restricted CI artifact. It
records the image digest, base digest, release and recipe commits, installed
version, and the BuildKit SLSA v0.2 predicate.

The Claude package is built as a separate filesystem layer. When the package and its build recipe stay the same,
changing the Runner base preserves the Claude layer's digest so a worker
with that layer already cached can reuse it.

For a direct Compose deployment, set `CLAUDE_RUNNER_IMAGE` to the Docker
receipt's `image`. If you deploy through an automated release receiver, it must support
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
  "$NIGHTLY_TAG" "$RELEASE_COMMIT" docker "$APPROVED_DOCKER_IMAGE" \
  "$APPROVED_RECIPE_COMMIT" docker-addon.json
```

Use `docker` and the approved Docker image for the Docker receipt. The verifier
reads the base and add-on by digest, compares actual image metadata and layers,
and reads the actual provenance. It prints the verified image reference on
success. It requires the recipe revision label emitted by the current builder.
The operator's approval identifies the trusted artifact. Image labels and
BuildKit provenance can describe an artifact, but do not independently identify
its publisher. The verifier does not run the add-on.

## Publish and verify Substrate review and session images

Maintainers can run **Publish Substrate add-on image** from `main` for a published
Dev Agent release. Select `codex`, `codex-session`, `manager`, `checkout`,
`review-index`, `playwright`, `codex-playwright`, `profile-checkout`, `claude-review`, `view-diff`, `dependency-scan`, `dependency-index`, `rebase-manager`, `view-hover`, `go-hover`, or `vue-hover`.
Use the digest-pinned `view-hover` image in `viewHover.image` for TypeScript hover extraction. Use `go-hover` or `vue-hover` for the corresponding `viewHover.language` value (`go` or `vue`).
Use `dependency-scan` for Go references and `dependency-index` for TypeScript or mixed references. The workflow signs the two build targets independently.
Set `review.rebaseManagerImage` to the independently verified `rebase-manager` digest to enable
same-project rebases. Pair this role with a dual-ref `review.skillCheckoutImage` and the Codex OAuth gateway. The dedicated Actor runs Git in a private volume with read-only
repository access. The server verifies the signed candidate and publishes with the original
user's permissions and a lease on the recorded source commit. Only a conflict invokes Codex in the separate checkout. Unverified resolutions stop publication.

Dev and Nightly builds publish both Playwright images after the core release.
Verify both receipts below and match their `releaseTag`, `releaseCommit` and `recipeCommit`.
Set `review.playwright.image` from the verified `playwright` digest and
`review.playwright.codexImage` from the verified `codex-playwright` digest.
Keep the existing pair if either receipt is missing or fails verification.
[Project review rules](../guide/console#browser-visual-verification) still control browser use.

The `playwright` component builds the browser sidecar. The distinct `codex-playwright`
component includes the Codex CLI and browser client. Supply the exact CLI version
for `codex`, `codex-playwright`, or `codex-session`.
The Claude CLI version comes from the frozen npm lock. The remaining components
use the selected Dev Agent release tag. Each invocation builds one image and
attaches one signed digest receipt. The core release image manifest stays separate.

Each receipt records the component, `linux/amd64` OCI reference, release tag and
commit, build recipe commit, and image version. GitHub Actions signs the OCI
digest. The build adds source, recipe revision, version, and component labels.
Verify the exact digest approved by the operator before mirroring or deploying it.

```bash
bash scripts/verify-substrate-addon-image.sh "$RECEIPT" "$COMPONENT" \
  "$RELEASE_TAG" "$RELEASE_COMMIT" "$RECIPE_COMMIT" "$IMAGE_VERSION" "$APPROVED_IMAGE"
```

The verifier checks the receipt, public registry image and labels, and signed
provenance from the named GitHub-hosted workflow at the approved recipe commit.
It prints the verified OCI reference. To publish `codex-session`, provide the
approved signed `codex` image by digest and its approved recipe commit. The
Session build accepts the CLI version tested with its pinned app-server
observer. The receipt adds `baseImage` and `baseRecipeCommit`. Pass those
independently approved values after `APPROVED_IMAGE` when verifying a Session
receipt. The verifier checks both signatures and checks that the Session image
includes the approved base layers in order.

For a restricted runtime network, copy
each approved reference through the authorized registry mirror with digest
preservation. Compare the raw mirrored manifest digest before configuring the
Actor template images. Configure the verified `review-index` image through
`review.indexImage` when enabling native incremental review with missing-index
builds. Verify image availability from the actual Substrate WorkerPool, which
uses the atelet Actor image cache. For native project change notices and profile harvests, configure
the verified `profile-checkout` digest in `review.changeNotice.checkoutImage`.
Use approved Profile-capable Coding Runner and Manager digests for the same release.
The server collects the evidence window. The read-only Actor receives that input
and a pinned default branch checkout. Only the server checks the returned evidence,
records usage and stores proposed rules. Collection with no eligible evidence skips the Actor.

### Project variables for native Codex reviews

Deploy matching verified digests of the Manager and the active Codex review
client (`codex` or `codex-playwright`) before saving any project variables.
Use the server's existing GitLab user token encryption key. A review with
variables rejects an older Manager at key binding or an older Runner at startup.
Drain affected reviews before a rollback. Remove those project settings before
returning to images without support.

Only assigned, updated and `/review` Codex MR reviews running on Substrate
receive the variables. The first staged input pins an opaque version. If the
setting changes before the signed fetch, the old version cannot be fetched.
Changing or removing it does not revoke values in processes already running.
An unconfigured run retains its original environment on resume.

Treat the entire MR, including commands and dependencies, as able to read and
disclose these values. Use isolated test credentials only. The prompt keeps
literal references such as `$QA_TOKEN`. The Manager rejects exact echoes of
values of 12 or more characters in review text or activity. Short, encoded or
transformed values, shell output sent to a model and captured browser media
are outside this protection.

### Native Substrate Claude review image

Select `claude-review` in **Publish Substrate add-on image**. Its version
comes from the frozen npm lock. Verify the signed receipt before placing the
exact image digest in the configured review template.

The independent native image uses `docker/substrate-claude-runner.Dockerfile`
and the frozen Claude Code npm package. Its Runner uses the common checkout,
cancellation, and exit-receipt protocol. The review process is limited to
`Read`, `Grep`, and `Glob`. Its final answer is copied to the manager's
expected location only after a single successful Claude result event and a
zero exit status.

The optional review template selects the image by digest when the CI Agent
application serves the dedicated `/internal/substrate/claude/v1/messages`
route. Only the scoped gateway address and model configuration belong in the
Actor template. Keep the provider credential on the CI Agent side.

To opt in the configured Substrate review project, add
`review.claude.image` with the independent Claude review image digest.
Keep the existing `review.model.provider` set to `codex-native-oauth` for
Codex tasks. A Claude review uses the task's selected Anthropic API key
credential and resolved model. The exact Messages and token-count paths
use the same TLS origin and Actor JWT as review intake. The provider API
key remains on the CI Agent server.

### Private review question image admission

Use the ordinary Codex receipt for the approved recipe that builds
`/opt/ci-agent/private-question/entrypoint.mjs`. Verify its exact digest before
mirroring it. The CLI version alone does not identify the launcher.

```bash
bash scripts/verify-substrate-addon-image.sh --private-question "$RECEIPT" codex \
  "$RELEASE_TAG" "$RELEASE_COMMIT" "$RECIPE_COMMIT" "$IMAGE_VERSION" "$APPROVED_IMAGE"
```

This requires full signature verification and the image label
`io.dev-agent.substrate.private-question=v1`. After the mirrored manifest digest
matches, set `review.privateQuestion.codexImage` to the same digest-pinned
reference as `review.images.codex` in the trusted deployment JSON. The parser
requires an OAuth review project and matching image references. The operator
verifies the signed capability before writing the file. The pin alone does
not enable a task route or confer access to any user credential.

Without the optional block the deployment declares no native private launcher.
Before a rollback, drain private questions and remove the block when restoring
the previous review pin. Reverify both the digest and the launcher label for
each replacement before reinstating the block. Never resolve a mutable tag.

### Deploy implementation failure details

Deploy the server that advertises `supportsFinalAnswerFailure` before enabling
a Manager image that uses it. The Manager retains the ordinary `final-answer`
stage with an older server. Receipts with and without the optional detail
remain readable by the new server. To roll the server back, drain running
implementation tasks first so a task that saw the capability cannot send the
new field after rollback. The change requires a Manager image update.

For approved Issue implementations, `finalAnswerDeclineReasonVersion: 1`
enables one optional fixed reason in the signed refusal. Enable the server
before updating the Manager and drain already-running implementations before
rolling back the server. The application records the first accepted reason in
the task run trace and keeps the stored result in its existing format.

### Verify the Session image for turn selection

The ordinary Session role needs no additional setting. To check a candidate for
turn selection, verify its immutable release receipt and the approved Codex base.

```bash
bash scripts/verify-substrate-addon-image.sh --session-turn "$RECEIPT" codex-session \
  "$RELEASE_TAG" "$RELEASE_COMMIT" "$RECIPE_COMMIT" 0.174.0 "$SESSION_IMAGE" \
  "$CODEX_BASE" "$BASE_RECIPE_COMMIT"
```

The check requires the signed Session image to carry
`io.dev-agent.substrate.session-turn=v1`. Verify the mirror digest separately.
Current servers accept a previously valid `session.turnSelection.sessionImage`
pin for configuration compatibility. The terminal no longer offers turn
selection, and GitLab rejects the retired approval reference. Remove the old
pin before replacing the Session image. Keep the independently configured
private review questions if your deployment uses them.
