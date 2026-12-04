# Product design

Dev Agent keeps the GitLab merge request or issue at the center of the workflow. The console groups runs by that object. A task can provide its execution log, review view, approval status, and terminal controls.

## Design principles

- **Review stays tied to a revision.** A review view refers to the diff and findings for the reviewed commit. A comparison uses two recorded revisions.
- **Users own approvals and credentials.** GitLab identities determine repository access. Plans show their approval state before implementation begins. Agent credentials are selected at an authorized scope.
- **The backend is visible through its capabilities.** Docker and AX have different support for some task and session flows. Use the console and current deployment guidance to determine which operations are available.

## Planned console design

The console redesign tracks task grouping, project navigation, inherited settings, and how native sessions and review views fit into the same interface. See [Console redesign](https://github.com/linghaoSu/dev-agent/issues/8) and the [roadmap](../roadmap) for current status.
