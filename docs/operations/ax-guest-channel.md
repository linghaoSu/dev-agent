# Verify AX connectivity

AX uses separate control and Guest connections. Set the deployment's AX endpoints, TLS settings, image and AteSpace following [Deployment](./deploy) and the [environment variable reference](./environment-variables).

Start with one authorized test project. Use its task history to verify each hop independently.

1. The control plane can provision or resume a remote sandbox with the configured image.
2. The Guest endpoint is reachable by the server. A task can stage inputs and confirm the expected revision.
3. The selected agent runs, reports its result and releases its task reservation.
4. An authorized user can attach a native session, reconnect and close it.
5. After completion the task and session records show whether resources were released or held for reconciliation.

Keep the exact image digest and the test task's outcome in the deployment record. For implementation and recovery semantics see [AX runtime](../development/ax-runtime).
