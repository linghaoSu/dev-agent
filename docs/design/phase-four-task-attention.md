# Task queue attention sources

The task queue groups actionable items independently of the queue's status filter. A project-scoped queue uses only that project's items. The **与我有关** scope shows items assigned to the current user. **全部人** adds other users' items that the viewer has permission to handle. Each count is calculated from the displayed entries.

Plan approvals continue to use `/api/approvals` and its Reporter read boundary. Review actions require GitLab write scope and Developer access. The submitter or latest approval actor determines whether the item belongs to the viewer.

The same response can include **等待 GitLab 授权** entries from the signed-in actor's recorded task waits. It includes the task ID, project and title. A wait appears only after the Worker records a suspension and while the viewer still has project write access. Only that actor can reauthorize. A generic model credential failure has a separate cause and action in task details.

The subsequent sources need the following queries and permissions.

| Source | Query and action boundary |
| --- | --- |
| Profile candidates | Query candidates within authorized project scopes. Confirming or rejecting requires Maintainer access. Keep the existing stale-candidate query for maintenance. The stored proposer identifies who suggested a candidate. Use the scope action boundary for shared candidates where assignment is absent. |
| Change notice drafts | Query current draft notices by authorized project IDs. Use the existing publish action's access check. The recorded editor can identify an owned draft, and other publishable drafts can appear in the broader scope. |
| Skill package attention | Use the catalog's management and binding permissions. A sync failure can use current package status. An upgrade needs a pinned binding reference and a newer available revision. Neither version alone proves an upgrade is needed. |
