# Task queue attention sources

The task queue groups actionable items independently of the queue's status filter. A project-scoped queue uses only that project's items. The **与我有关** scope shows items assigned to the current user. **全部人** adds other users' items that the viewer has permission to handle. Each count is calculated from the available entries. If a source still needs checking or is incomplete, a plus marks a known minimum and a dash marks an unknown total.

Plan approvals continue to use `/api/approvals` and its Reporter read boundary. Review actions require GitLab write scope and Developer access. The submitter or latest approval actor determines whether the item belongs to the viewer.

The same response can include **等待 GitLab 授权** entries from the signed-in actor's recorded task waits. It includes the task ID, project and title. A wait appears only after the Worker records a suspension and while the viewer still has project write access. Only that actor can reauthorize. A generic model credential failure has a separate cause and action in task details.

The project-profile module lists candidates and notice drafts when the drawer opens. It applies Maintainer project membership or the existing system manager allowlist before reading project data. A project-specific queue checks only that project. For a global queue, the OAuth user's Maintainer membership listing is bounded and the drawer marks partial results. It makes no per-candidate GitLab request.

Personal scope uses the rule proposer and the draft's recorded editor. Shared candidates and drafts appear under **全部人**. The links open the candidate editor and the exact draft card.

The sources and their action boundaries are:

| Source | Query and action boundary |
| --- | --- |
| Profile candidates | Query candidates within authorized project scopes. Confirming or rejecting requires Maintainer access. The existing stale-candidate query remains dedicated to maintenance. |
| Change notice drafts | Query current draft notices by authorized project IDs. Publishing uses the existing Maintainer or system manager access check. |
| Skill package attention | The global drawer lists active packages with a recorded sync failure and package management access. Personal scope follows package ownership. Version upgrades still need pinned references scoped to bindings the viewer can write. The catalog aggregate includes hidden scopes. |
