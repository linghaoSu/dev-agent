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

## Inspect an archived MR

Keep the old copy disconnected from application services. Use only your own trusted `pg_dump -Fc` backup with default COPY data, a previously verified deployment manifest and its `sha256:…` digest from an independent release receipt. The pinned PostgreSQL and Server images must already be present on the local Linux Docker host. Supply a complete, credential-free bare Git snapshot from an approved read-only source. Independently check the project ID, path, MR number, source and target against GitLab. A bare repository alone cannot identify the project or establish that its refs are current.

```bash
bash deploy/release.sh inspect-restore deployment-manifest.json --expect-manifest "$digest" \
  archive.dump 7 synthetic/rollback 21 feature/inspect main /srv/offline/rollback.git
```

Two temporary containers run without network access. `pg_restore` streams only `Task`, `MergeRequestPlanArtifact` and `CredentialBinding` metadata to the reader. It uses the Server libraries and the read-only Git snapshot. It executes no backup SQL, reads no stored credential or token tables and starts no service. No result queues work, issues tokens, pushes commits or sends comments. The command leaves the original archive unchanged. Never point a running stack at this copy.

### Confirm the recovery point and scope

1. Match `archiveDigest` against the SHA-256 and snapshot time in the independent backup inventory. `--expect-manifest` verifies the release used for inspection. It says nothing about the integrity or completeness of the backup. Without a verified backup and a successful restore rehearsal, keep recovery on hold. Reverting images leaves database data and migrations unchanged.
2. The scope is approved implementations of this project and MR. Review every `taskId` in `results`, newest known `createdAt` first. Check missing timestamps separately. Compare each `recordedRoute` with `bash deploy/release.sh targets --routes` on the intended receiver. A saved route describes the earlier task. Use task receipts to confirm actual execution. Investigate `unknown` before proceeding.
3. `bindingCandidates` counts archived candidates by project, ancestor group or system scope and runner. A null value means the scope or table could not be verified. An empty list means no matching rows were found. Check each scope against current access and effective bindings. Keep revoked access disabled.
4. Repeat for each affected MR. Separately inventory other tasks and writes since the snapshot. Get administrator confirmation of the point, projects and impact before a separate restore into an isolated environment. This command always reports `restoreExecuted: false`. After recovery, reconcile the project IDs and paths against the approved inventory, then verify routes, active bindings, approvals and recent task outcomes before enabling traffic.

- `history_matches` links `taskId`, `approvedHead` and `planHash` to the recorded approval and `mirrorHead`. `evidence` names the Substrate publication or the task's push confirmation from the preview flow. `fixPreviewRetry` can exist when preview tests failed. Leave the commit in place.
- `manual_review` or a failed inspection leaves publication unresolved. Check the MR commits, original approval comment, plan version and task history under current access. If an implementation is missing, `approvalNoteId` can help locate a comment linked to the original plan. Keep the item open without replaying the write. This command covers approved MR implementations only.
- `currentAuthorization: verify_project_access` applies to every result. Check current GitLab membership and the effective [Runner credential routing](./auth) in the active installation. Leave removed access revoked. If access is approved again, have the owner verify their credential and reconnect only the affected project.

## Rehearse a rollback

Run **Compose release rollback** in GitHub Actions. It installs a pinned release on a fresh host. A missing extension and a failed first review each interrupt a candidate upgrade. After each interruption the job checks both original services, the pending approval, project binding, task and execution records, and Git refs. A successful upgrade applies two migrations.

The job restores two synthetic PostgreSQL snapshots, taken before and after the upgrade. Each restore uses its matching release, a separate Compose project, new volumes, an empty Redis queue and fresh private directories. Its network is internal, callbacks use loopback and GitLab points to a reserved invalid domain. Each copy has independent secrets. The dedicated project binding stays disabled and contains no credential material.

The first snapshot predates revocation of a synthetic task token. Before starting the application, the rehearsal explicitly revokes that token in the restored database and checks that the installed token service rejects it. The second snapshot already contains the revocation. This is a rehearsal step. Starting a release does not reconcile permissions lost after a backup. For a real recovery preserve the required decryption keys, keep traffic disabled, invalidate outstanding temporary grants and verify current project access independently.

A separate synthetic dump includes interrupted writes, pending webhooks and access revoked after backup. The job checks both Docker and Substrate receipts against the same snapshot twice. That dump never starts an application.

The job summary gives separate times in milliseconds for database restore, migration checks through Server and Web health, and each backend's first synthetic task from creation to verified completion. Missing and extra rows compare the restored task, approval, binding and execution records with their own snapshot. Later tasks count work added after the backup. The older snapshot should lack two later reviews and the newer one should lack none.

Stop before switching if records differ from the snapshot, a revoked grant works, migration history differs, or either service or review fails. Keep the last verified instance available. If later work is missing, reconcile it from current records or select a newer backup before reopening traffic. Do not replay approvals, commits or publications. The job checks that only the two requested reviews were added and that the upgraded instance, settings and Git refs stayed unchanged.

At each stage the installed Server claims and settles synthetic tasks against PostgreSQL. The Docker Runner and signed Substrate supervisor run the same adapter against the same Git commit with networking disabled. Both must find the subtraction on line 1 of `sum.js`. This checks the images and task lifecycle with a fixture handler. Check real authorization, webhook delivery, routing, signed callbacks and cluster cleanup separately on an approved test installation.
