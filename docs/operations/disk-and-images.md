# Disk usage, images, and rollback

Before upgrading, record the release tag, full source SHA, and the exact image references. Check free capacity on the deployment host before pulling a candidate. `docker system df` shows image, container, and volume usage separately.

## Persistent data

Back up PostgreSQL, credential storage, and the persistent directories or volumes configured in Compose. Confirm the database backup can be restored and keep the last known-good image references together. The [deployment guide](./deploy) shows how to select images from a single manifest.

## Maintenance

- Check for active tasks, interactive sessions, and containers still using an image before removing it.
- Retain the currently deployed images and the rollback set. Remove only images confirmed unused and unnecessary for rollback.
- If an upgrade fails, use the earlier verified references and check the health endpoint, console, and a test task. Image rollback does not undo a database migration. Confirm database compatibility or restore the appropriate backup as part of your recovery plan.

## AX worker cache evidence

Use the exact Runner digest from the verified deployment manifest to inspect a target worker's recent image-cache events.

```bash
bash scripts/read-ax-worker-cache-evidence.sh "$KUBECTL_CONTEXT" "$AX_RUNNER_DIGEST" 8h
```

Each line reports one worker's Ready status and the misses, completed pulls, hits and timeouts for that digest. An ordered pull and hit on the same worker appear as a positive `hit_after_pull` count. Zero events mean the log window has no matching evidence. Record the separate disposable Actor run to prove the agent process starts.
