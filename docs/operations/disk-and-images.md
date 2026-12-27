# Disk usage, images, and rollback

Before upgrading, record the release tag, full source SHA, and the exact image references. Check free capacity on the deployment host before pulling a candidate. `docker system df` shows image, container, and volume usage separately.

## Persistent data

Back up PostgreSQL, credential storage, and the persistent directories or volumes configured in Compose. Confirm the database backup can be restored and keep the last known-good image references together. The [deployment guide](./deploy) shows how to select images from a single manifest.

A terminal task may outlive the configured retention period if it still references a retired AX sandbox or lacks proof that its controlled execution was released. The sweeper skips these tasks and continues with ordinary Docker and Substrate tasks. Keep the task and its TaskControl record together for manual verification. Log compaction, closed session expiry, and prompt expiry retain their own schedules.

## Maintenance

- Check for active tasks, interactive sessions, and containers still using an image before removing it.
- Retain the currently deployed images and the rollback set. Remove only images confirmed unused and unnecessary for rollback.
- If an upgrade fails, use the earlier verified references and check the health endpoint, console, and a test task. Image rollback does not undo a database migration. Confirm database compatibility or restore the appropriate backup as part of your recovery plan.

## Dependency and browser caches

The Docker review service groups Node dependencies by project, install root, package manager, lockfile and Runner image reference. Pin the image by digest so an update changes that reference. Each Server process protects the entries used by its active extractions and lookup sessions. The shared Node and Go budget defaults to 20 GiB. Below 15% free space the service removes idle entries and checks again before installing. Substrate uses separate private Tags with project, dependency and image digests in the cache key. A borrowed Tag stays in place until the Actor releases it.

Run **Verify Playwright runner image** in GitHub Actions and open the `isolated-browser-cache` artifact. On amd64 the job alternates five pairs of on-demand and prefetched Chromium starts against one loopback registry. Each cold trial starts with an empty OCI layout. The warm trial reuses the same files. Timing includes retrieval, verification, browser unpacking and the first HTTP 200 through a synthetic proxy. Both modes use the same local runtime image with the fetched browser directory mounted read-only.

`starts.jsonl` records registry GET bytes and the sampled peak of the trial directory, excluding the host Docker store. In a separate budget check, `budget.json` records the layout size before and after removal of an unreferenced blob. The job verifies the retained layers and runs a fresh browser from them. These are isolated measurements. Keep the deployed strategy unless repeated measurements show an overall gain on the intended network.

## Rehearse a rollback

Run **Compose release rollback** in GitHub Actions. It installs a pinned release on a fresh host, takes a synthetic PostgreSQL dump and upgrades through two migrations. A second Compose project restores the dump into a new database volume with an empty Redis queue. It checks the original completed task IDs and migration count before starting the earlier images again.

The recovery project uses fresh secrets and private directories, an internal network, a loopback callback address and a reserved invalid GitLab domain. The job checks that the upgraded containers stayed in place and that settings, completed task IDs, migration count and the fixture commit were preserved. The dump contains no real credentials. For an actual recovery, preserve the original encryption keys needed to decrypt the backup.

At each stage the installed Server claims and settles synthetic tasks against PostgreSQL. The Docker Runner and signed Substrate supervisor run the same adapter against the same Git commit with networking disabled. Both must find the subtraction on line 1 of `sum.js`. This checks the images and task lifecycle with a fixture handler. Check real authorization, webhook delivery, routing, signed callbacks and cluster cleanup separately on an approved test installation.
