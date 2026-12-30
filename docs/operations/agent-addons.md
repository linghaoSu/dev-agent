# Operator-built agent images

The public runner includes Codex and OpenCode. Deployments that select Claude Code must supply a
compatible operator-managed image before switching their runner configuration.

When the selected executable is missing, Docker tasks record the cause in the task's run log. Use a Runner image containing the selected CLI before retrying.

## Register your own coding agent

A deployment administrator installs a trusted adapter. Each user signs into their own account in **My credentials**. Keep the same ID when upgrading that adapter. Give each service its own ID and declare its authorization scope with `serviceId`.

Set `CODING_AGENT_ADDONS` in the deployment environment to a single-line JSON array. This synthetic example shows the shape. Replace both image references with your own reviewed digests. Omit `substrateAnthropicImage` on Docker-only deployments.

```dotenv
CODING_AGENT_ADDONS='[{"id":"addon-ink","serviceId":"ink-public","displayName":"Ink","image":"registry.example.org/ink@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","login":["interactive","apikey","json"],"substrateAnthropicImage":"registry.example.org/ink-review@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}]'
```

Run the normal release migration and restart the server and workers with the same configuration. The additive migration stores the full addon ID for tasks and sessions. The ID starts with `addon-` and a lowercase letter, followed by up to 30 lowercase letters, digits or hyphens. Use a separate ID for each agent. Keep credentials and shell commands out of the registry.

1. Open **My credentials**, choose **New credential**, and select **Ink · addon-ink**. The first method in `login` is selected initially. Only the listed methods are enabled.
2. Complete the device flow or paste the key or JSON. Run **Verify** for pasted values. Successful CLI login starts verification automatically.
3. Bind the verified account to this agent in project, group or system settings. Select the agent and model in run preferences or use `/review --agent addon-ink`. A matching binding is required. Before removing an addon, switch defaults and drain active tasks.

### Limit the operations an adapter can run

For a first review, add `"operations":["review"]` to the addon entry. Omit `operations` to keep all three Docker operations on an existing deployment. An explicit list must contain at least one operation, with no duplicates.

| Operation | Docker | Substrate |
| --- | --- | --- |
| `review` | Reviews, read-only review views and profile tasks | Initial assigned MR reviews and `/review` with a compatible pinned image and native model gateway |
| `implementation` | Fix and Issue plans, changes to the repository, rebase and commit commands | Unavailable for addons |
| `session` | Interactive terminals and session questions | AGY initial reviews can use a separate project terminal role. Other addons do not support native sessions. |

To enable implementation later, set `"operations":["review","implementation"]`. Existing GitLab access, credential, approval and revision checks still apply. AGY supports `apikey` and `interactive`. It does not accept uploaded sign-in JSON.

Changing `displayName`, reordering `login` or adding a login method keeps matching credentials usable. Removing the method used to authorize a credential or changing `serviceId` blocks that credential on Docker and Substrate. **My credentials** shows when you need to create, authorize and bind a replacement. A JSON import cannot be overwritten by an interactive login. Restoring the matching configuration makes the original binding eligible again.

An interactive addon signs in through an empty, temporary directory. The server checks the result before publishing a new credential. Cancellation, timeout or a failed check leaves the current account and bindings in place. An identical `auth.json` can be verified again. If the file changes, even during token rotation, `auth check` cannot confirm which account signed in. Create a separate credential in **My credentials**, confirm the account with the provider, verify the credential and explicitly switch the intended binding.

Apply the nullable login-method migration before upgrading Server and Worker. Older OAuth credentials do not distinguish JSON import from interactive login. They remain eligible while either OAuth method is enabled in the same authorization domain. When switching to an incompatible protocol for an existing installation, change `serviceId` or assign a new addon ID so those legacy rows also require fresh authorization.

The running server returns each addon's `login`, `capabilities.docker` and `capabilities.substrate` from `/api/runners` and `/api/auth/gitlab/me`. For a project you can access, check `addonReviewBackend` in `/api/projects/:projectId/settings/effective` to select the applicable review column. An absent value means the route is unknown. Other operations can have different routes. A declared capability still requires an eligible binding and model.

An unsupported operation returns `runner_environment_unsupported` before task creation. Check the reason in the command reply and the deployed registry. An explicit agent or a selected native operation cannot silently switch to a different agent or to Docker.

### Generate a review-only example

With the approved Server image available locally, choose one login method. Both examples print a JSON array for `CODING_AGENT_ADDONS`. They enable only review. Add `--substrate` only when you have a compatible native review image. The examples use placeholder pins by default. Before deploying, export the verified digest references in `ADDON_DOCKER_IMAGE` and, for native reviews, `ADDON_SUBSTRATE_IMAGE`. Set `ADDON_SERVICE_ID` to the approved authorization domain.

```bash
addon_example() {
  docker run --rm --pull never --network none -w /app/apps/server \
    -e ADDON_DOCKER_IMAGE -e ADDON_SUBSTRATE_IMAGE -e ADDON_SERVICE_ID \
    "$SERVER_IMAGE" node --import tsx src/check-coding-agent-addons.ts --example "$@"
}
addon_example interactive          # Ink, Docker
addon_example apikey --substrate   # AGY, Docker and native Gemini review
```

Import only the chosen entry alongside existing addons. `serviceId` identifies the service. The owner signs in separately in **My credentials** and binds the credential by reference. Keep actual keys and login tokens out of the registry.

### Preflight and roll back an adapter

Load the reviewed Server image in advance. Export `SERVER_IMAGE`, the proposed `CODING_AGENT_ADDONS` and, if used, `DEFAULT_AGENT`. Run the preflight with networking disabled and no credential mounts.

```bash
docker run --rm --pull never --network none -e CODING_AGENT_ADDONS -e DEFAULT_AGENT \
  -w /app/apps/server "$SERVER_IMAGE" node --import tsx src/check-coding-agent-addons.ts
```

The offline check uses the startup parser. It lists declared operations, login methods and authorization scope by zero-based entry number. The Substrate column assumes an enabled native route. A missing image pin, duplicate ID or unsupported operation or login method returns exit code 1. It never starts an adapter, signs in or reads or writes credentials. Verify publisher, image availability and the executable in isolated CI separately.

To compare with an existing registry during an upgrade, add `-i` to `docker run` and append `--previous-stdin < previous.json` to the command. The check flags removed adapters and changed service identities before credential reuse. The optional `serviceId` names an authorization domain, such as a specific tenant or issuer. Use a lowercase letter followed by up to 62 lowercase letters, digits, periods or hyphens. Only the administrator can declare it. Existing credentials without this field still match deployments that omit it. A digest cannot identify a change of service within an image. Update the ID or scope whenever the service changes.

1. For a compatible upgrade, save both reviewed pins, drain tasks and login sessions, and keep `addon-ink` and `ink-public` unchanged. Change only the image pins. Run the preflight and restart all replicas together. Check the same owner's binding and permissions on a synthetic Docker and Substrate review.
2. If the new adapter fails its readiness probe, drain again and restore both saved image digests. Keep the addon ID, service ID and login protocol unchanged. Verify the original credential, then repeat both reviews with the same binding. An unavailable adapter leaves the previous verification result intact. Leave the nullable credential columns in place. Older Server binaries ignore the scope, so drain and disable affected addons before reverting to such a Server.
3. For a new service, prefer a fresh addon ID. Changing `ink-public` to `ink-private`, adding the scope to a legacy ID or removing it blocks credentials from the previous scope. In **My credentials**, create a new entry, authorize it, verify it and bind it to the intended projects or groups. Confirm the old entry is unused before revoking it.

To rehearse an adapter rollback, run the [addon workflow](https://github.com/linghaoSu/dev-agent/actions/workflows/docker-coding-agent-addon.yml) and open the **agy** job. It builds the adapter from `e657d562` and the selected revision with the same AGY CLI (1.6.4). The adapter files and image digests must differ. Check the baseline, upgrade and rollback logs for the same owner, credential, system binding and review commit. Each phase reconnects to one disposable PostgreSQL database and checks that another manager cannot bind the owner's credential. Changing only `serviceId` must block verification, rebinding, Docker credential injection and Substrate gateway access. The job runs the CLI and native supervisor in isolated containers with synthetic GitLab identities, actor authentication and Gemini responses.

The **Synthetic AGY adapter verification** job summary lists enabled and refused operations per backend and phase. Docker enables implementation only during the upgrade and runs AGY on a disposable copy of `sum.js`. The job checks the corrected addition and a one-line replacement in the Git diff. It simulates a missing adapter on the final probe, restores both previous images and verifies the original account and binding. Changing the service invalidates an active model grant and prompts the owner to authorize again. After restoring the original `serviceId`, the job confirms access on both backends before the owner deletes the test credential. It checks that the binding and credential directory disappear and both backends refuse reuse. Revoking a key at Google is a separate operation.

### Check gateway connectivity after an upgrade

Use the Server image and Compose settings for the deployment. After the offline check, run this optional probe for configured native addon reviews.

```bash
docker compose --project-name dev-agent --env-file deploy/.env \
  -f deploy/docker-compose.yml -f deploy/examples/substrate-external.compose.yml \
  run --rm --no-deps --pull never -w /app/apps/server server \
  node --import tsx src/check-coding-agent-addons.ts --upstreams
```

The probe first checks the configured review rules. Remove any direct Actor route to `api.anthropic.com` or `generativelanguage.googleapis.com` before retrying. Only the Server contacts enabled gateway origins. It uses the configured model proxy when present, sends one anonymous HTTPS `HEAD /` per service and refuses redirects. The probe accepts no address, reads no account key and creates no Actor. Proxy authentication uses the existing Server settings.

HTTP 2xx, 401, 404 or 405 confirms HTTPS reachability only. Check DNS, certificate trust and [egress restrictions](./substrate-egress) on failure. Verify sign-in and the routed review separately.

### Try a review adapter on one project

Keep the stable registry entry, including its explicit `serviceId`, login methods and grants. A `pilot` can replace only existing image roles for assigned initial reviews and `/review`. The project ID and path must both match. Other projects, model settings, login and implementation keep the stable adapter.

Verify the publisher, source commit, signatures and image availability through your existing release process. Use a separate approved build record with this shape. The sample values are synthetic. Choose `substrateAnthropicImage` for an Anthropic adapter or omit the native image on Docker-only installations.

```json
{"id":"addon-agy","serviceId":"gemini","login":["apikey"],"commit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","image":"registry.example.test/agy@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","substrateGeminiImage":"registry.example.test/agy-review@sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"}
```

Export `ADDON_ID`, `ADDON_PROJECT_ID`, `ADDON_PROJECT_PATH`, `ADDON_COMMIT`, `ADDON_DOCKER_IMAGE` and, for native reviews, `ADDON_SUBSTRATE_IMAGE` from the proposed deployment. From the configured Compose project, compare them with the approved record. Keep credentials out of both inputs.

```bash
preview_addon_pilot() {
  docker compose exec -T -w /app/apps/server \
    -e ADDON_ID -e ADDON_PROJECT_ID -e ADDON_PROJECT_PATH -e ADDON_COMMIT \
    -e ADDON_DOCKER_IMAGE -e ADDON_SUBSTRATE_IMAGE server \
    node --import tsx src/check-coding-agent-addons.ts --pilot-stdin "$@" < approved-build.json
}
preview_addon_pilot
# After checking the project, login methods, digests and counts, use the printed hash.
preview_addon_pilot --confirm "$REVIEW_HASH"
```

To compare the releases in **System settings → Agent add-ons**, run `preview_addon_pilot --preview-json > addon-preview.json` before confirmation. For a declaration alone, pass `-e ADDON_ID` to the offline preflight container and append `--preview-json` or `--previous-stdin --preview-json` to the checker command. Only open a successful preview export in the console. Keep the registry, build record, credentials and confirmation hash on the deployment side.

The read-only viewer shows reviews waiting for their first claim, reviews already claimed or pinned, and direct binding records for the selected project. A review claimed before pilot setup keeps the stable release even if it returns to the queue. Direct bindings exclude group and system bindings and do not establish authorization. Digest counts cover only recognized pins for the two releases. Offline previews without `DATABASE_URL` show unavailable counts. Always recheck live impact at the CLI before confirming.

Confirmation prints only the `pilot` object. Add it to the same registry entry, run the preflight and deploy the same configuration to Server and Worker. The approval fingerprint catches configuration drift. Publisher verification stays with your release process.

**Withdraw** by setting `pilot.enabled` to `false` on both services. Reviews select an image at first claim, including queued work waiting for its first claim. Keep both sets of pins while previously claimed tasks or retained sessions still need them. A missing original image blocks recovery. Compatible bindings survive withdrawal. Removing a project's grant still denies new launches.

### Adapter contract

Use a compatible runner image with `sh`, `script`, and an executable at `/usr/local/bin/dev-agent-addon`. The platform passes arguments directly. A small adapter in the image translates these calls into the vendor CLI. In Docker, `DEV_AGENT_AUTH_DIR` points at one user's mounted credential directory for this agent.

| Operation | Required behavior |
| --- | --- |
| `apikey` | Read `{"apiKey":"…"}` from `auth.json`. |
| `json` | Accept a pasted `auth.json` object whose values are nonempty secret strings. Serialize vendor-specific nested data inside the adapter. Every value is used for log redaction. |
| `auth login` | For `interactive`, display the vendor's device code or authorization link in the terminal. Poll inside the container and atomically replace `auth.json` with server-readable owner-only permissions. Never print tokens. |
| `auth check` | Validate the mounted credentials with the provider. Return zero only for an authenticated account. Keep the file unchanged during verification. |
| `run` | Read the prompt from stdin in the project directory. Handle optional `--model` and `--effort`. Emit newline-delimited JSON, ending with exactly one `{"type":"result","subtype":"success","is_error":false,"result":"…"}` frame. Use a nonzero exit code for failure. |
| `session` | Start the interactive CLI in the project directory. |

The login and verification containers receive no repository workspace, GitLab token or other account mounts. The adapter owns provider authorization. There is no shared provider callback endpoint. A CLI working only with a localhost browser callback needs a device flow or a credential import path.

### Substrate review

For assigned and slash MR reviews, an addon can opt into the **Anthropic Messages** gateway. The deployment needs native model routing, an explicit model, and an `apiKey` field in the account's `auth.json`. Only use this option for keys intended for the configured Anthropic upstream. The gateway checks the actor, task, project, live lease and matching credential. The actor receives a scoped endpoint and placeholder token, without the account file. The adapter must honor `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN` and the injected CA.

In isolated CI, build the review image from the release's Substrate Codex runner and the addon image. The recipe copies one self-contained executable. If it needs additional libraries, include them in a compatible derived image.

```bash
docker buildx build -f docker/substrate-coding-agent-addon.Dockerfile \
  --build-arg SUBSTRATE_RUNNER_IMAGE="$SUBSTRATE_RUNNER_DIGEST" \
  --build-arg ADDON_IMAGE="$ADDON_DIGEST" --tag "$REVIEW_IMAGE" --push .
```

Set `substrateAnthropicImage` to the resulting digest. Missing support blocks the configured native MR review. For Gemini, use the Antigravity adapter below. A review image alone grants no terminal, publication or credential forwarding permissions. The [synthetic adapter](https://github.com/linghaoSu/dev-agent/tree/main/fixtures/docker-coding-agent-addon) exercises both runner contracts in CI without a live upstream or cluster.

### Google Antigravity CLI (agy)

In authorized, isolated CI, use the public Runner and Substrate Codex Runner from the same release. Set each `*_DIGEST` to a full image reference pinned by SHA-256. The two `*_TAG` values are destinations in your own registry. The recipe checks the SHA-512 digest and version of Google's Linux amd64 CLI 1.6.4.

```bash
docker buildx build --platform linux/amd64 -f docker/agy-addon.Dockerfile --target docker \
  --build-arg RUNNER_IMAGE="$PUBLIC_RUNNER_DIGEST" --tag "$AGY_DOCKER_TAG" --push .
docker buildx build --platform linux/amd64 -f docker/agy-addon.Dockerfile --target substrate \
  --build-arg RUNNER_IMAGE="$SUBSTRATE_CODEX_RUNNER_DIGEST" --tag "$AGY_REVIEW_TAG" --push .
```

Replace both example references with the resulting image digests. Append the entry to your existing array and restart the server and workers. Omit `substrateGeminiImage` for Docker-only deployments.

```dotenv
CODING_AGENT_ADDONS='[{"id":"addon-agy","displayName":"Google Antigravity CLI","image":"registry.example.org/agy@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","login":["apikey","interactive"],"substrateGeminiImage":"registry.example.org/agy-review@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}]'
```

Keep `"login":["apikey"]` on older images. Update both the Docker and native Substrate images before adding `interactive`. If interactive sign-in is disabled, check the running configuration and versions. Existing keys and bindings still work.

1. Open **My credentials → New credential → Google Antigravity CLI · addon-agy**. Choose **Interactive sign-in**. Follow the link in the terminal, authorize with Google, then paste the code only in that terminal. Select a plan by number if prompted. Once signed in, finish verification. You can also save a [Gemini API key](https://antigravity.google/docs/install/?tab=cli) and choose **Verify**.
2. Bind the credential to `addon-agy` in the project or group. With Google sign-in, the CLI selects the account default model. For a key, specify an available Gemini API model ID such as `gemini-3.8-flash`. Set effort separately, for example `high`.
3. Comment `/review --agent addon-agy` on a test MR. Check the backend, model and actual review result in task details.

By default Docker mounts the selected account for batch tasks and interactive terminals. Read-only Issue plans use `plan` mode. Ordinary batch reviews use `accept-edits`. Operations requiring further approvals may be unavailable.

To use the gateway for Docker assigned reviews and `/review` with API keys, set `"dockerGeminiReview": true` on `addon-agy` and restart the server and workers together. Pull the pinned Docker image with label `io.dev-agent.agy-review-gateway=1` on each worker, including any pilot image. Set an explicit Gemini model. The runner must reach `/proxy/gemini` under `PROVIDER_PROXY_BASE_URL` or `PUBLIC_BASE_URL`. It receives a task token without the account directory. The server checks the running task, original binding and model on each request. An unsupported image, missing model or token issuance failure stops the review. Keep the option unset for legacy images. Independent credential verification, terminals and other Docker tasks still use the selected account directly.

Native Substrate supports assigned reviews and `/review` with the native model gateway enabled. With an API key, the Actor receives a placeholder. The server checks the project, Actor, task, model and lease before forwarding to Google. Allow HTTPS egress to `generativelanguage.googleapis.com:443` from the server and direct Docker clients. This mode requires no direct Google access from the Actor.

With Google sign-in the CLI connects directly to Google. The native Actor uses its task or session identity to retrieve the bound profile and restores it in a temporary home that is removed on exit. This path uses HTTPS to `oauth2.googleapis.com`, `www.googleapis.com` and `daily-cloudcode-pa.googleapis.com`. Docker login, verification and task containers need the same connectivity.

#### Generate a read-only Issue plan

Enable interactive login, reviews and plan viewing. Bind a verified AGY account to the project. The primary Substrate project also needs `allowIssuePlan`, native planning and the AGY review image. Keep the existing project default agent.

Comment `/plan --agent addon-agy Trace the export code and list verification steps` on a new Issue. Both backends use a read-only checkout. When a project has both an account and an API key, this command selects only an interactive account.

Open the read-only plan in the task details. Verify the account, backend, commit and plan content before archiving. The plan stays out of the approvals list and cannot be revised or approved for implementation. If execution fails before a plan is saved, choose **Rerun** on the original task. Repeating the comment does not launch another task.

#### Open an AGY terminal from an initial review

Native AGY terminals are off by default. Enable GitLab OAuth and native Sessions on the primary project. Its pinned Session checkout image must support `--checkout-pack-v1`. Keep the existing AGY review image and verified AGY binding. Build the separate terminal image in isolated CI.

```bash
docker buildx build --platform linux/amd64 -f docker/agy-addon.Dockerfile --target substrate-session \
  --build-arg RUNNER_IMAGE="$SUBSTRATE_CODEX_RUNNER_DIGEST" --tag "$AGY_TERMINAL_TAG" --push .
```

Add these fields to `addon-agy`, substituting the project's exact ID, path and terminal image digest. Preflight the registry and restart the server and workers together.

```json
{
  "operations": ["review"],
  "substrateGeminiSession": {
    "projectId": 17,
    "projectPath": "fixture/agy",
    "image": "registry.example.org/agy-terminal@sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
  }
}
```

Open **Terminal** from a completed assigned or slash review of the current same-project MR revision. Sign in with GitLab write scope and Developer access. Only the owner can reconnect to that live CLI. The server checks the saved model and credential binding throughout the session. The Actor receives a bounded checkout with no Git remote, no publication grant and, in API key mode, only a placeholder for the key. Local edits are temporary. Closing revokes access immediately and schedules Actor cleanup. A closed or expired session cannot resume its process.

On both Docker and Substrate, opening or reconnecting to a review terminal requires the review's original credential binding to remain eligible. Removing it and binding the same key again creates a new grant. Run a fresh review if the original grant is missing or revoked. Substrate also checks that grant before checkout, terminal boot and model access. Close running Docker terminals before revoking access to stop their existing processes.

This role is independent of `approvedMrPatch`. To disable it, close open terminals and remove `substrateGeminiSession`. Docker terminals use the existing `session` operation. To allow Docker terminals alongside reviews, use `"operations":["review","session"]` only on deployments without `approvedMrPatch`.

#### Let AGY propose one line for approval

This optional workflow is off by default. It limits the adapter to review permissions on both backends. The server publishes the exact approved change. Add the following fields to the existing `addon-agy` entry in `CODING_AGENT_ADDONS`. Replace both synthetic project identifiers with the approved project's values.

```json
{
  "operations": ["review"],
  "approvedMrPatch": { "projectId": 17, "projectPath": "fixture/agy" }
}
```

Keep the API key binding and reviewed image digests. Configure the plan archive and leave integration variables unset. On Substrate, use the primary project with `allowMrFixPlan`, `approvedMrImplementation` and `substrateGeminiImage` already configured. Secondary review projects and grants for individual Codex MRs cannot enable this workflow. Preflight the registry and restart the server and workers together.

1. In an open same-project MR, request `/fix --agent addon-agy Fix sum.js to add the two arguments.` Docker uses a disposable copy of the fixed commit and mounts only the selected model credential, read-only. Substrate uses its existing review supervisor. Neither receives publication credentials or a previous session.
2. Open the plan archive. Verify the MR, branches, head, generation, file, line and complete diff against the plan hash in the task. Only one nonempty line in an existing regular UTF-8 file is supported. Hidden paths, tabs, trailing whitespace, extra fields and additional changes are rejected. The server reconstructs the tree independently of the adapter workspace.
3. A project member with approval and source-branch write access can use `/plan approve`. The server checks the archived plan hash, approving GitLab user, current branch and exact Git tree, then commits as the approver. Check the confirmed commit and plan hash in the receipt. A lost push response triggers a branch read before retry. A matching commit completes without another model call or push.

If the source, route or authorization changes, stop and inspect the task. Use a fresh explicit `/fix` for a new version. A direct `--no-plan` request, batch, revision or session cannot use this grant. To disable proposals, remove `approvedMrPatch` and keep `"operations":["review"]`. Removing the operations list would restore the adapter's default Docker capabilities.

### Compare two login methods before onboarding another agent

Use the [isolated addon workflow](https://github.com/linghaoSu/dev-agent/blob/main/.github/workflows/docker-coding-agent-addon.yml) to rehearse the integration without an account. Run it from a reviewed revision in GitHub Actions. The two jobs create separate copies of the same broken `sum.js`. Within each job, check that Docker and the native Substrate supervisor review the **same commit** and report the subtraction on line 1.

| Step | Interactive login · Ink | API key · Google Antigravity CLI |
| --- | --- | --- |
| Declare the method | Use `login: ["interactive"]` for this exercise. The [Ink adapter](https://github.com/linghaoSu/dev-agent/tree/main/fixtures/docker-coding-agent-addon) is a test double. | Use `login: ["apikey"]` for `addon-agy`. The job uses the packaged CLI with a local HTTPS test server. |
| Verify the Docker account | Start the selected credential's login session. The adapter writes its account file and verification runs automatically. | The fixture creates a credential through the API and verifies it with `auth check`. In the console, enter the key and choose **Verify**. |
| Check the native review | Use `substrateAnthropicImage`. The adapter must produce an `apiKey` for that gateway. | Use `substrateGeminiImage`. The fixture checks the selected Gemini model and gateway request. |

The AGY job uses the packaged CLI and synthetic Google endpoints in an offline container. It verifies sign-in, restoring the profile in a new home, refreshing it and rejecting revoked access. A manual run of the addon workflow also starts an isolated gVisor cluster. Docker and native Substrate use the same synthetic account to read files at the same commit. The job compares their read-only plans and checks Actor and lease cleanup. Real-account acceptance still requires the same task on both backends.

The AGY job also opens the packaged CLI in Docker WebTTY and in the native Session image with networking disabled. It checks that another user or invalid session cannot attach, reconnecting preserves the CLI process, and closing removes the temporary home. These checks send no model prompt.

The [Ink job](https://github.com/linghaoSu/dev-agent/actions/runs/51967314197/job/160673940997) took about 73 seconds from synthetic workspace setup to the second review result. The [AGY job](https://github.com/linghaoSu/dev-agent/actions/runs/51967314197/job/160673941293) took about 57 seconds over the same interval. These single-run timings include different image builds. Both jobs use a placeholder in the native runner. They exercise local containers without a live cluster, external sign-in or human interaction.

For a real onboarding, record hands-on minutes separately for reviewing the two image pins and configuration, verifying and binding the account, and checking the first review on each backend. Record build, queue and device approval wait times separately. Keep only elapsed times, task references and any missing adapter operations. Never save keys, device codes or login links in the record.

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
`review-index`, `playwright`, `codex-playwright`, `profile-checkout`, `claude-review`, `view-diff`, `dependency-scan`, `dependency-index`, `rebase-manager`, `view-hover`, `go-hover`, `vue-hover`, `go-hover-durable`, or `vue-hover-durable`.
Use the digest-pinned `view-hover` image in `viewHover.image` for TypeScript hover extraction. Use `go-hover` or `vue-hover` for the corresponding `viewHover.language` value (`go` or `vue`).
Use `dependency-scan` for Go references and `dependency-index` for TypeScript or mixed references. The workflow signs the two build targets independently.
Set `review.rebaseManagerImage` to the independently verified `rebase-manager` digest to enable
same-project rebases. Pair this role with a dual-ref `review.skillCheckoutImage` and the Codex OAuth gateway. The dedicated Actor runs Git in a private volume with read-only
repository access. The server verifies the signed candidate and publishes with the original
user's permissions and a lease on the recorded source commit. Only a conflict invokes Codex in the separate checkout. Unverified resolutions stop publication.

For Dev and Nightly releases, once `main` passes validation, the eight independent Substrate images build alongside the core images. The build jobs sign image digests and stage each receipt for seven days. Once the core release is published, each attachment job checks the release ID, tag, commit, role, digest and signed provenance. Retry failed attachment jobs within that window to reuse the staged receipts. Identical existing assets are kept and conflicting receipts stop the job. The Session image still requires the verified Codex base. Publication does not switch a running deployment.

Dev and Nightly also build and sign `vue-hover-durable` in parallel. Other roles do not wait for it.
For a persistent Vue store, verify `substrate-vue-hover-durable-<tag>-<recipeCommit>.json` with the command below.
Use the release tag for `IMAGE_VERSION` and the independently approved recipe commit and image digest.
Wait for the attachment job to finish. Run **Publish Substrate add-on image** manually only if the release still lacks a matching receipt.
Enabling the store still requires the verified image, an explicit package registry and `viewHover.durableVueCache.preparerDigest`.

The two Playwright images must come from the same release.
Verify both receipts below and match their `releaseTag`, `releaseCommit` and `recipeCommit`.
Set `review.playwright.image` from the verified `playwright` digest and
`review.playwright.codexImage` from the verified `codex-playwright` digest.
Keep the existing pair if either receipt is missing or fails verification.
[Project review rules](../guide/console#browser-visual-verification) still control browser use.

The `playwright` component builds the browser sidecar. The distinct `codex-playwright`
component includes the Codex CLI and browser client. New builds of `codex` and
`codex-playwright` resolve the latest Codex CLI from npm. For `codex-session`,
supply the CLI version from the approved base image receipt.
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
Session build checks that its CLI version matches the signed base.
The receipt adds `baseImage` and `baseRecipeCommit`. Pass those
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
  "$RELEASE_TAG" "$RELEASE_COMMIT" "$RECIPE_COMMIT" "$IMAGE_VERSION" "$SESSION_IMAGE" \
  "$CODEX_BASE" "$BASE_RECIPE_COMMIT"
```

The check requires the signed Session image to carry
`io.dev-agent.substrate.session-turn=v1`. Verify the mirror digest separately.
Current servers accept a previously valid `session.turnSelection.sessionImage`
pin for configuration compatibility. The terminal no longer offers turn
selection, and GitLab rejects the retired approval reference. Remove the old
pin before replacing the Session image. Keep the independently configured
private review questions if your deployment uses them.
