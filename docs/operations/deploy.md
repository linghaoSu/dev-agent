# Deploy Dev Agent with Compose

## Release quickstart {#release-setup}

Use a dedicated Linux amd64 host with Docker Engine, Compose v2, Buildx, Git, Bash, curl, jq and OpenSSL. The server has access to the host Docker socket. Terminate TLS and forward WebSockets at a reverse proxy. The Web port defaults to host loopback. Prepare the [GitLab OAuth app and bot](../guide/getting-started.md#prepare-gitlab-access-and-deployment-settings) before starting.

Open an [official release](https://github.com/linghaoSu/dev-agent/releases) with `deployment-manifest.json`. Copy the `tag=…` assignment from its notes and use the manual linked from that same tag. For an older release, check which commands exist in its checkout. The guide uses Linux `flock` to coordinate with nightly updates. Run these commands in a fresh directory.

```bash
git clone --depth 1 --branch "${tag:?Set tag to a release tag}" https://github.com/linghaoSu/dev-agent.git dev-agent &&
  cd dev-agent &&
  bash deploy/release.sh guide "$tag"
```

1. Choose **Docker** to run task containers on the host or **existing Substrate** to connect an external Kubernetes cluster. Both use Compose to run the services. The guide leaves project routing to the administrator.
2. Type `new` for a fresh installation. For an official upgrade, follow the backup and drain steps below and enter the absolute path to the previous `deploy/.env` in the new checkout. Guided upgrades use [Compose config](https://docs.docker.com/reference/cli/docker/compose/config/) with `--no-path-resolution` to identify relative mounts before copying settings. Existing settings skip initialization. If a nightly update was interrupted, reconcile the running images, migrations and health before archiving the pending record.
3. Fill only the listed missing fields in a private editor on the host. Enter `check` to run preflight. For [external Substrate](./substrate-external), provide the Control address and private credential directory. Confirm the TLS name and authorized Atespace, then type `connect` to save a new connection after a read-only check. Review the [gateway and browser destinations](./substrate-egress). Signed callbacks need a real task after startup.
4. Review the four release pins and the separate Redis image. Pending Prisma migrations can change schema and stored data. Type `up` to start or press Enter to stop with your settings saved. Rerun the guide to resume. For optional parallel pulls, stop here and use the tagged `up` command with `--prepull` below.

The guide checks mounts again on resume. For custom images including runner overrides or add-ons, relative mounts and private Compose files, use the manual steps below. After startup, `bash deploy/release.sh targets` lists the configured Server and browser destinations offline.

### Run individual steps

For automation or a release without the guide, start with `bash deploy/release.sh init "$tag"` in the matching checkout.

Initialization checks the repository, release tag, checkout commit and four image digests, then generates a database password, webhook secret and token encryption key. It creates `deploy/.env` with mode 0600 and refuses to replace an existing file. Edit the file to set `PUBLIC_BASE_URL`, `GITLAB_URL`, the bot token and username, and the OAuth client ID and secret. The startup command uses the file’s core image, database, GitLab, site URL and port values even if the shell exports the same variables. Back up the keys privately.

For [external Substrate](./substrate-external), run `connect` once after filling in the GitLab fields. Skip this step for Docker alone.

```bash
bash deploy/release.sh up "$tag"
```

With a tag, `up` checks the effective Compose images against the published manifest before pulling images or migrating. This includes the Runner and the Server image used by `docker-capture`. Run `bash deploy/release.sh check "$tag"` for the same configuration and read-only connectivity checks without a rollout. Both commands check external Control when configured and review egress and issuer keys when review routes exist. The probe may pull the Server image.

Startup pulls images including the Runner, starts PostgreSQL and Redis, migrates the database, then starts all services. Both Server `/healthz` and Web `/` must return HTTP 200. Correct any error before retrying `up`. Reverting the images leaves database migrations in place. [Connect a project and check a review](../guide/getting-started.md#connect-project).

To check the full route, request `/healthz` on the Web port. Web forwards this path to Server. The home page can still load while Server is unavailable. On a Compose network Web refreshes the Server address through Docker DNS after a replacement. A single Server can still interrupt requests while it restarts.

## Upgrade an official installation

For a same-host upgrade, `guide` keeps existing values, including custom settings. If required bot or OAuth fields are missing, edit only the temporary copy shown in the new checkout. Exiting before preflight discards that copy. A successful preflight saves the updated configuration as `deploy/.env`. Missing database settings, token encryption keys or webhook secrets require recovery of the original settings before proceeding.

Use the same host and Compose project `dev-agent`. Set `tag` to the new release. In the parent of the current checkout, prepare a **new** checkout beside it. Leave the running installation intact.

```bash
previous="$PWD/dev-agent/deploy/.env"
git clone --depth 1 --branch "${tag:?Set tag to the new release}" https://github.com/linghaoSu/dev-agent.git dev-agent-next &&
  cd dev-agent-next &&
  bash deploy/release.sh upgrade "$tag" "$previous"
```

`upgrade` copies the previous settings, replaces the four official image pins written by `init`, and performs the tagged preflight before creating a new mode-0600 `deploy/.env`. It preserves keys, absolute mounts and external routes. It refuses to overwrite an existing file. For custom images, relative mounts or private Compose files, use the manual steps below. Untagged `check` and `up` honor custom images and skip the release comparison.

When you supply the previous settings file to `upgrade` or `guide`, the preview compares its four configured image digests with the verified release. It flags text changes outside those pins, including edits to a temporary copy. Compare changes to Compose defaults separately. The mount counts compare the existing Server container with the candidate Compose configuration. `unknown` means the old mount metadata was unavailable. Check the original paths privately before proceeding.

Keep a recovery record with the release references. The installer does not create or verify backups.

1. **Before switching**, pause traffic and drain work. Verify a PostgreSQL snapshot and record its time and SHA-256. Save the corresponding settings, keys and persistent directories.
2. **To roll back services**, verify the previous release can use the current schema and data before restoring its images, settings and mounts.
3. **After migration**, preserve a second snapshot before recovery. Switching images cannot reverse database changes. To restore the previous database state, rehearse the pre-upgrade backup in isolation. [Reconcile later writes and revoked access](./disk-and-images#confirm-the-recovery-point-and-scope) and verify service health and task receipts before reopening traffic.

Run `bash deploy/release.sh check "$tag"` on the deployment host to see counts of pending/running tasks, open sessions, pending hover backfills and unfinished Prisma migrations. This read-only check uses the bundled PostgreSQL service and prints no project or task details. Finish or resolve each item before switching. A migration that has already rolled back is excluded.

`upgrade` can stage settings while work drains. The guide, tagged `up` and `nightly` check again immediately before switching services. Keep new work paused throughout. A new installation with no existing database volume proceeds normally. For a stopped database with an existing volume, start the old PostgreSQL service and recheck. For an external or custom database, verify the same conditions manually before the untagged steps.

Use a separate checkout outside the previous one. When a Server container exists, the installer compares its credential and workspace bind mounts with the proposed Compose settings before running a probe or switching. A missing directory or changed mount stops the upgrade. Restore the original mount or review a planned relocation manually. Confirm that the expected credentials are present. The check reads mount metadata only.

After `docker compose down`, the original mount locations may be unavailable. When you supply the previous settings to `guide` or `upgrade`, the installer checks that each proposed credential and workspace directory exists before probing Control. Compare the locations privately against your backup. Restore missing mounts before retrying. Creating empty directories can hide missing credentials. A new installation can still initialize its directories.

Confirm the database and mount paths. Back up PostgreSQL, credentials and persistent directories, pause new work and drain tasks and sessions. From the new checkout run `bash deploy/release.sh up "$tag"`. Keep the previous checkout for rollback. Verify schema compatibility or restore the database backup before returning to the previous release. Manage external Substrate upgrades [separately](./substrate-external).

Keep historical copies offline. Normal startup can resume queued writes, reports and webhooks. [Check approved MR implementations and project access](./disk-and-images#inspect-an-archived-mr) before deciding what needs manual reconciliation.

### Rehearse a host migration on an isolated receiver

Use a dedicated host and leave the source instance unchanged. Keep its original Control address and Atespace until the original cluster operator reconciles all outstanding runs. Give the receiver its own database, volumes, test credentials, isolated Substrate environment and restricted callback. Never let the rehearsal claim work from the source.

| Item | Procedure |
| --- | --- |
| Copy | Bring the verified release tag, manifest, Compose template and non-secret settings. Review host addresses and callbacks. Substitute isolated projects for source projects. |
| Remount | Prepare the workspace, skill store, browser artifacts and any custom `PROVIDER_AUTH_DIR`. Mount dedicated agent and Substrate credentials and certificates as needed. Check absolute paths and read-only permissions. |
| Keep separate | Protect the source `deploy/.env`, token encryption key and database backup. Keep production credentials, queues and live volumes outside the rehearsal. [Inspect a recovery copy](./disk-and-images) separately. |

On a clean host run `bash deploy/release.sh guide "$tag"` from the target tag to start only the isolated services. For an existing receiver use a matching Server with receiver checks. Prepare the local release, add-on and Redis images, pause incoming work and back up the receiver. Run these checks.

```bash
bash deploy/release.sh targets --routes
bash deploy/release.sh check "$tag" --receiver
```

Preflight checks release metadata, local images, mounts, the Docker network and migration history. The temporary Server runs with image pulls disabled. It never applies migrations, creates Actors or changes routes. Resolve the single `NEXT` item first, then run `Recheck` to return to read-only preflight. The deployment operator handles configuration and mounts, the cluster operator handles grants, the network operator handles connectivity and the release operator handles versions and images. Outstanding work and migrations take priority with the database and original cluster operators.

To update an existing receiver, `bash deploy/release.sh up "$tag" --receiver` repeats the checks, migrates and starts services on that receiver. Traffic stays on the source. Missing required images, add-on receipts or migration files, outstanding work or migrations, and failed mandatory Control, issuer or review callback checks block startup.

**Traffic cutover**　Enable isolated test traffic on the receiver. Use the same synthetic commit in authorized temporary projects and run a new [draft MR review](../guide/onboarding) on each backend. While signed in to the receiver, read `GET /api/tasks/<id>?expectedBackend=docker` and `GET /api/tasks/<id>?expectedBackend=substrate` for the respective new tasks. Record those IDs and verify the project, MR, commit, actual backend, completion and GitLab writeback. Historical samples, hosted CI receipts, an anonymous 401 and health checks cannot establish that these reviews passed. Keep the source active on any failure or missing evidence. Only after both pass and original work has been reconciled should operators schedule a pause, backup and manual traffic cutover.

For configured review projects, compare the last ordinary Codex initial review's execution receipt with the route for new tasks. When permitted, the check reads the recorded Actor template to compare its images and callback. `CHANGE` can be expected during upgrades. A missing sample, retired template or restricted template access is `UNTESTED`. Control TLS, issuer keys and the anonymous callback are checked from Server only. The cluster operator still verifies worker caches, gateway egress and signed callbacks. Project maintainers confirm browser access and the next task's actual backend. [Inspect individual destinations or routes](./substrate-egress).

### Prepare core and add-on images together

Append `--prepull` to both tagged commands to pull up to four images concurrently.

```bash
bash deploy/release.sh upgrade "$tag" "$previous" --prepull
# Review the prepared settings, back up and drain the old stack first.
bash deploy/release.sh up "$tag" --prepull
```

The pull plan combines the four verified release digests with the approved agent overrides and Docker and Substrate images in `CODING_AGENT_ADDONS`. Put these settings in the environment file. This mode ignores shell overrides for these images. Verify [add-on receipts](./agent-addons) separately before updating their pins. A missing digest, mutable reference or failed pull stops before the new settings are installed or services change. Omit the flag to use the original pull sequence.

The Compose host prepares each distinct Docker pin once and reuses a local `linux/amd64` image at that exact digest on retry. Redis is a separate Compose dependency. At the same time the cluster operator can [prewarm every target worker](../development/ax-runtime#routing-and-sessions). After verifying the release and the exact role and digest on each worker, save the private receipt in `deploy/.substrate-prewarm.json` in the new checkout.

```json
{"tag":"v0.0.0-nightly.20270101","commit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","workers":{"worker-a":[{"addon":"addon-ink","role":"substrateAnthropicImage","image":"registry.example.invalid/ink-review@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}]}}
```

The receiver checks the release tag, commit and all addon IDs, role fields (`substrateAnthropicImage`, `substrateGeminiImage` or `substrateGeminiSession`) and digests for every listed worker. Single-role deployments also accept a legacy list of image references. If the receipt is missing, incomplete or changes before activation, the running version stays in place. Retry after the operator confirms readiness. The operator owns the worker inventory and receipt integrity. The Compose host never pulls cluster references. External Substrate role upgrades and routing remain separate.

If any addon has a `pilot` block, the installer prepares the verified Server image first. Its registry parser checks the approval in a read-only container with no network or host mounts. Only the addon list goes to standard input. Keep both sets of pins after setting `pilot.enabled=false` until the last pinned task has finished. The installer prepares both Docker images and reuses cached pins on retry.

For each distinct pilot review image, add a worker receipt entry with the same addon ID, the role `pilot.substrateGeminiImage` or `pilot.substrateAnthropicImage`, and its full image reference. Keep the stable entry. If both versions use the same review reference, the stable entry alone covers it. A failed approval check or incomplete worker receipt stops activation.

For the optional AGY terminal, record the exact `substrateGeminiSession.image` digest and these two verified image labels in each worker’s role entry. The terminal digest must differ from the stable and pilot Docker and review images.

```json
{"addon":"addon-agy","role":"substrateGeminiSession","image":"registry.example.org/agy-terminal@sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc","labels":{"io.dev-agent.agy-session":"v1","io.dev-agent.agy-cli.version":"1.6.4"}}
```

**Compose release installation** pairs five cold runs per strategy by shared layer digest on a synthetic loopback registry. The job summary reports total time, GET response bytes and failure rates. The `release-pulls-serial` and `release-pulls-parallel` artifacts include each shared-layer GET duration. Keep the existing strategy unless all five pairs succeed with faster pulls and no extra transfer, and the deployment network confirms the gain.

## Operator handbook

| Procedure | Short path | Evidence to check |
| --- | --- | --- |
| First installation | In the tagged checkout run `bash deploy/release.sh guide "$tag"`. Choose a backend, enter `new`, fill in missing fields privately, then enter `check` and `up`. | Server and Web both return HTTP 200. Verify a [draft MR review](../guide/onboarding.md) separately. |
| Same-host upgrade | Back up and drain, then run the guide from a separate checkout of the new tag. Enter the old settings path. If prompted, complete only the missing fields on the temporary copy. | Stop on an incompatible layout or interrupted rollout. Check that the original settings are unchanged and compare mounts before confirming `up`. |
| Failed deployment | Pause traffic. Preserve the original instance and any pending rollout record. Check images, migrations and outstanding work before retrying. | Reverting images cannot restore data. [Inspect an offline backup](./disk-and-images.md), get approval and rehearse in isolation before recovery. |
| Project routing | Run `bash deploy/release.sh targets --routes` from the installed checkout. Compare review, implementation and session routes. | Check the [actual backend on a new task](./substrate-egress.md). The route listing is a configuration preview. |

In **Compose release installation**, look for a successful `published-guide` job with the same nightly tag, commit and manifest digest. It exercises a clean Docker install with synthetic GitLab settings. The nightly receiver tests both review backends separately. **Compose release rollback** uses fixed releases and isolated snapshots. A skipped job leaves that path unverified. Independent manual walkthroughs need a separate record.

### Replace retired examples

| Older example | Current entry point |
| --- | --- |
| `GITLAB_TOKEN`, `BOT_USERNAME` | `GITLAB_FE_PR_TOKEN`, `GITLAB_FE_PR_TOKEN_NAME` |
| `MR_REVIEW_TRIGGER_FIELD`, `PLANNOTATOR_ANNOTATION_MODE` | `MR_REVIEW_TRIGGER`, `PLANNOTATOR_MODE` |
| `CODEX_BIN`, `CLAUDE_BIN`, `OPENCODE_BIN` | `CODEX_EXECUTABLE`, `CLAUDE_EXECUTABLE`, `OPENCODE_EXECUTABLE`. Replace each `_BIN_HOST` suffix with `_EXECUTABLE_HOST` too. |
| `REVIEW_VIEW_MAX_CHANGED_LINES`, `REVIEW_VIEW_MAX_FILES` | Use `REVIEW_VIEW_BATCH_MAX_CHANGED_LINES` and `REVIEW_VIEW_BATCH_MAX_FILES` to size batches. |
| AX routing and `TASK_CONTROL_ENABLED` | Remove the retired controls and configure Docker or [native Substrate](./substrate-external.md). Reconcile existing runs first. |
| Selenium sessions | [Migrate to Playwright](./browser-preview.md#migration). Existing sessions cannot resume. |
| Cursor selection | Choose a supported agent and reconcile Cursor records before migration. |
| API key or OAuth writes to `PUT /api/auth-sources/:agent` | Have the owner [verify and bind the credential](./auth.md) in the console. |

### Further reading

- [Authentication and credentials](./auth)
- [Disk, images, and rollback](./disk-and-images)
- [Tasks and sessions](./task-control)
- [Webhook deliveries](./webhook-inbox)
- [Browser preview](./browser-preview)
- [Connect an external Substrate control plane](./substrate-external)

## Project tool cache and private images {#project-tools}

Each project gets separate quotas for Docker images and Substrate ROOTFS snapshots. Each backend defaults to 20 GiB and 14 idle days, with platform caps of 100 GiB and 30 days. Use positive integers. Explicit defaults must fit the caps. Keep the Server’s `GITLAB_USER_TOKEN_ENCRYPTION_KEY` stable so it can read saved installation recipes.

Docker stores derived images on the Runner's Docker Engine. Tasks sharing the engine can reuse them. Docker counts each image at its full reported size, including shared layers. Tool images need `/bin/sh` and must avoid declared `VOLUME` paths because Docker commits omit those files.

Substrate estimates each snapshot from the change in free ROOTFS space during warmup plus any parent estimate. Physical storage usage can differ on either backend. The collector removes expired versions first, then the least recently used ones, and skips active versions. Usage may temporarily exceed the limit.

When Substrate only returns a volume snapshot or a restore fails, the task warms and verifies a clean Actor again. It records a cache miss and can continue without publishing the temporary Actor.

Merge these entries into the `server` service in your private Compose configuration. Recreate the service after changing the settings. Omit the credential entry and mount for public images.

```yaml
services:
  server:
    environment:
      CI_AGENT_PROJECT_TOOL_DEFAULT_MAX_BYTES: '21474836480'
      CI_AGENT_PROJECT_TOOL_MAX_BYTES: '107374182400'
      CI_AGENT_PROJECT_TOOL_DEFAULT_IDLE_DAYS: '14'
      CI_AGENT_PROJECT_TOOL_MAX_IDLE_DAYS: '30'
      CI_AGENT_PROJECT_TOOL_PULL_CREDENTIALS: >-
        [{"id":"team-pull","projectId":42,"repositoryPrefix":"registry.example.invalid/team","dockerConfigDir":"/run/secrets/team-pull"}]
    volumes:
      - /etc/dev-agent/team-pull:/run/secrets/team-pull:ro
```

Provision `config.json` in the mounted directory with a pull-only credential in `auths["registry.example.invalid"].auth`. Keep the directory outside task workspaces and images. On Substrate, grant the nodes pull access separately. A Maintainer of project 42 can bind `team-pull` to images under `registry.example.invalid/team`. The console shows the ID and repository prefix only.

### Substrate tool router

Update the Manager and Runner image digests together. Each enabled review route needs an `images.codex` image containing `/usr/local/bin/project-tool-host`. The task Runner must provide `project-run`, and its Manager must support the project tool socket.

To use tools without interactive Sessions, merge the following top-level field into the [Substrate deployment configuration](./substrate-external) alongside `review`. This mTLS router needs no Session images or capability key. When `projectToolRouter` is absent, tools use the configured Session router. Without either router, Substrate tools are unavailable.

```json
{
  "projectToolRouter": {
    "routerOrigin": "https://tools.example.invalid",
    "routerCaFile": "/run/secrets/substrate/router-ca.pem",
    "routerCertFile": "/run/secrets/substrate/router-client.pem",
    "routerKeyFile": "/run/secrets/substrate/router-key.pem"
  }
}
```

Mount the files read-only on the Server. Use the HTTPS origin without a path and absolute paths inside the Server container. The Server checks that the configured files are readable at startup and reloads them for each new Actor channel. An explicit binding takes priority. Unreadable files block startup. Allow the router to reach the tool Actor on port 80 and grant the platform permission to create and delete private ROOTFS tags.

## Task browser {#task-browser}

Task browsers use Playwright. For browser checks, [configure the Docker policy](./browser-preview) or a Playwright template on Substrate. Projects without a browser policy can still run static reviews. Configure the Docker browser HTTP proxy separately from model egress and the cluster gateway.

Before upgrading an existing browser deployment, [migrate the configuration and verify historical recordings](./browser-preview#migration).

## Check task routing before expanding Substrate

From the repository root, run the following against the deployment database
with a read-only account. The report uses the last 48 hours of task creation
time on the database clock. It emits project IDs, triggers, agents, task
statuses, evidence categories and counts. It does not print task content.

```sh
psql -X -v ON_ERROR_STOP=1 -c 'BEGIN READ ONLY' -c "SET LOCAL statement_timeout = '15s'" \
  -f scripts/substrate-route-audit.sql -c 'COMMIT'
```

Each task counts once. Interpret the categories before estimating coverage.

- `substrate_actor` joins the task and run IDs to a non-session Actor UID.
  `substrate_run` has only a review run ID, a receipt or a prewarm ledger.
  Neither proves a model response. Auxiliary indexing and independent
  terminal sessions do not determine the parent task's route.
- `docker_retained` identifies a Docker execution intent bound to this task.
  `docker_marker` and `substrate_marker` indicate a saved route marker.
  `legacy_ax` identifies an AX route or execution record. Inconsistent
  backend signals appear as `mixed`. Review those separately.
- `container_only` means the task has a container ID without backend proof.
  Unclaimed tasks without evidence appear as `pending`. Other missing records
  appear as `no_evidence`, including early failures or tasks needing no runner.
  Check status before treating an absence as a migration gap. Never count
  these groups as confirmed Docker execution.

## Deploy images from a release

The release job reads the OCI manifest for each image digest anonymously before it
attaches the deployment manifest. On the first publication of a GHCR package,
review its contents and make it public in Package settings, then rerun the
failed release job. [GitHub package visibility](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility#configuring-visibility-of-packages-for-your-personal-account)

When a GitHub release publishes `deployment-manifest.json`, verify the
repository, tag, source commit and immutable image references against that
release. Set `SERVER_IMAGE`, `WEB_IMAGE`, `RUNNER_IMAGE`, and `POSTGRES_IMAGE`
from the same manifest. Pull all four on the Compose host, including the
runner, which does not have a Compose service:

```bash
manifest=/path/to/verified/deployment-manifest.json
for component in server web runner postgres; do
  image=$(jq -er ".images.$component" "$manifest") || exit 1
  docker pull "$image" || exit 1
done
```

Use the [same database, migration and health-check steps as the source build](../guide/getting-started.md#start-and-check-the-stack).
Back up PostgreSQL, credentials and persistent directories before upgrades.
When upgrading a release that supported Cursor, select a supported default agent
before switching versions. Update any saved console selection as well as the
deployment default. The database migration reports an error and rolls back if Cursor tasks, sessions,
usage, credentials, bindings or preferences are still present. Archive and resolve
any such data explicitly before retrying the migration.
Keep the previous image references and check migration compatibility before
rolling back. Replacing application images alone does not undo a database
migration.

The `docker-capture` service uses the server image and keeps eligible Docker review executions attached while the `server` container restarts. When restarting only the API, restart the `server` service so the capture process can finish and write its private receipt. Both services share the existing workspace mount.

### Draining before a restart

Before changing the whole stack, let active tasks finish and ask terminal owners to close their sessions. Check that the deployment is idle before starting migrations or replacing `docker-capture`. A terminal connection does not move to the new API process.

On SIGTERM or SIGINT the server pauses both queue lanes, webhook replay and schedulers. New webhooks, API writes and terminal connections receive HTTP 503 with `Retry-After`. Existing runner callbacks, cancellation and terminal closure keep their usual access checks. Substrate observers detach for recovery. Docker jobs drain without a runner cancellation request. The worker has 50 seconds, including the 45-second GitLab write budget. The server deadline is 65 seconds and Compose allows 75 seconds.

Check the server log for `Server drain complete`. A timeout exits with an error and leaves unfinished claims for recovery. Check the task log and ownership before retrying a write. On startup the server reconciles old sessions, restores eligible tasks and schedules report retries for their remaining delay before it starts consuming jobs and listening for requests. Reopen a terminal only after checking its session state.

### Per-merge Dev builds

A product change merged into `main` publishes a `v0.0.0-dev.<full commit SHA>` prerelease after CI and image verification. Deploy a test instance using that exact tag and the immutable digests in its `deployment-manifest.json`. The manifest lists the same four core images as a stable release. Deploy [Substrate role images](agent-addons.md) separately by their verified digests. Documentation-only changes follow the documentation workflow.

If a newer commit changes workflow files before an older run reserves its Dev release, CI can mark the older run as superseded. The newer run publishes its own commit-specific release.

### Daily test images

GitHub Actions schedules a build from `main` at 02:17 Asia/Shanghai every day.
The resulting prerelease is identified by `v0.0.0-nightly.YYYYMMDD`, using that
run's creation date in Shanghai. A rerun keeps the original date and source
commit. Maintainers can run **CI and release images** from `main` with
**Publish the verified nightly from main** enabled to make up a missed run. The
release becomes public once CI verifies anonymous access to all four pinned images
in the manifest (`server`, `web`, `runner` and `postgres`). Older manifests may
also list `ci-tools`. You can omit that image when deploying or rolling back.

Nightlies are intended for test deployments and never become the latest stable
release. Selecting and deploying a build still requires the deployment
environment's normal approval.

#### Isolated nightly receiver

On an approved, idle **test host only**, initialize the installation as above. Keep the trusted Compose files and one persistent checkout. Schedule `bash deploy/release.sh nightly` from that checkout, for example at 05:00 and 07:00 Asia/Shanghai. This command updates image pins only. When a new release requires different Compose settings, upgrade the installation manually.

The command selects today's published prerelease from GitHub, verifies the tag commit, manifest SHA-256 and image pins, and uses the parallel pull gate. An empty public list or a complete list without the tag leaves the installation untouched. Access denial, an invalid response or an unexplained HTTP 404 fails the run. Check API visibility and connectivity before retrying.

The receiver uses Linux `flock` and records the tag, commit and manifest digest in `deploy/.nightly/pending` before startup. After both health checks pass it replaces `deploy/.env` and moves the record to `current`. A repeat that day skips the deployment. A pending record blocks further rollouts. Inspect the actual containers and database migration state, reconcile the configuration and archive the record manually before resuming.

When the scheduled run first publishes a nightly and its signed Substrate images, **CI and release images** calls **Compose release installation**. A fresh GitHub-hosted runner keeps the public baseline online while the candidate migrates an empty temporary database and runs the same synthetic review with the Docker Runner and signed Substrate Codex supervisor. A missing supervisor or failed review stops the rehearsal before rollout. After both pass, the job switches once, checks a same-day retry skips deployment and repeats both reviews on the activated stack. The receipt includes `previousImages`, the verified `candidate` and the post-switch `firstTasks`.

Use `bash deploy/release.sh nightly --expect-manifest "$digest"` to require the exact `sha256:…` manifest digest from a trusted successful rehearsal. A missing or changed release stops the update. This option adds a digest check to the normal release verification. Synthetic reviews run only on the hosted runner. Existing migration and interrupted-rollout precautions still apply after switching starts.

For three-day acceptance, collect one `nightly-receiver-schedule-*` artifact for each of three consecutive Shanghai dates. In each `nightly-receipt.json`, match `activatedAt` in Shanghai to the tag date and verify the commit, manifest digest, skipped retry and two successful first tasks. Artifacts expire after 30 days. A missing day breaks the sequence. For a rehearsal, run **Compose release installation** on `main` with a published `nightly-tag`. The replay uses that tag's date and produces a separate `nightly-receiver-workflow_dispatch-*` artifact. Exclude replays and simulated PR dates from acceptance.

## Add interactive annotations with Plannotator

The standard server supports built-in approval. For interactive annotations,
use the `server-with-plannotator` artifact from the main commit's successful
**CI and release images** run. Its JSON records the source commit, verified
server base digest and derived `serverWithPlannotator` digest. Confirm the
commit and base match your deployment manifest, then set `SERVER_IMAGE` to the
derived digest. The workflow checks the actual annotation process before publishing.

To publish the derived server to your own registry instead, build it from the
verified release digest. Check out the commit
named by the manifest in your build job:

```bash
manifest=/path/to/verified/deployment-manifest.json
test "$(git rev-parse HEAD)" = "$(jq -er .commit "$manifest")" || exit 1
base=$(jq -er .images.server "$manifest") || exit 1
derived=registry.example.com/team/dev-agent-server:with-annotations
bash scripts/build-server-with-plannotator.sh "$base" "$derived" &&
  bash scripts/verify-server-with-plannotator.sh "$derived" &&
  docker push "$derived" &&
  docker buildx imagetools inspect "$derived"
```

Use your registry and its normal authentication. Set `SERVER_IMAGE` to the
verified derived digest. The derived build downloads the pinned upstream Bun
release, Plannotator source, and npm dependencies. The public server base
contains neither Bun nor Plannotator.

### Ask about a pending plan

Deploy the matching editor image with the server. The Docker editor and the
Substrate Plannotator Actor use the same pinned [Ask AI](https://docs.plannotator.ai/open-source/workflows/ask-ai)
panel. With GitLab OAuth and a usable project Codex credential, a Developer can
open **问一问** for the whole Issue or MR plan, or select text, open **Comment**,
type a question and choose **问一问**. Only **Send Feedback** requests a revision.
The server reads the current plan directly. It never sends the question to a
local agent CLI, runs tools, posts to GitLab or enqueues an implementation.

Reloading restores completed turns for the signed-in viewer and plan version
without another model request. Restore saved annotations separately with
**Restore**. Starting a new chat leaves those annotations intact. Each server
process keeps up to 128 private editor records in memory, with up to eight
recent exchanges per chat. Records expire after 30 idle minutes, on eviction
or on server restart. Route the same editor to the same process for continuity.
Treat unsent drafts as temporary.

### Verify annotations in a disposable deployment

Use one authorized test project, a disposable database, and the derived digest
from the job above. Retain the base and derived digests in the private report.
The runtime smoke checks the actual Plannotator process with the network disabled.
For browser and lifecycle coverage, run the following from the deployed web
console, using two separate pending plans:

1. Open the first plan and choose the annotation action. Select a sentence in
   the document, add a unique comment, then submit it for revision. Verify that
   the plan's revision action was recorded exactly once and that its revision
   contains the selected text and comment.
2. Open the second pending plan, approve it from the annotation UI, and verify
   that its approval was recorded exactly once for the correct plan. Refresh
   both pages to verify the decisions persisted.
3. Record the build SHA, base/derived digests, browser result, and the two
   decision outcomes. Leave the test deployment intact until these results can
   be checked. Keep private links and reports off public release assets.

For direct Substrate execution, see the [environment variable reference](./environment-variables).

For a deployment that selects Claude Code, see
[operator-built agent images](agent-addons.md) before changing runner digests.


For integration tests, use a disposable GitLab project. Set both its numeric
`E2E_GITLAB_PROJECT_ID` and its full `E2E_GITLAB_PROJECT_PATH` in the test
environment. Test mutations and cleanup check the live project path before
changing branches, merge requests, or issues. The default workflow exercises
the application and browser contracts without a live GitLab project.
