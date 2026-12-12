# Glossary

| Term | Meaning |
| --- | --- |
| Task | One recorded unit of agent work, with an input, trigger, execution state, and reporting outcome. |
| Claim | Ownership of a queued task for the current execution attempt. |
| Head | The Git commit currently selected for a merge request or review. |
| Review view | The console view of a specific review's diff and feedback. |
| Workspace | Files prepared for a task or session, sometimes retained across executions. |
| Snapshot | A workspace or artifact tied to a fixed revision or state. |
| Session | A durable interaction that can accept a terminal attachment while it is open. |
| Runtime backend | The infrastructure that supplies the execution environment, such as Docker or Substrate. |
| Actor | A Substrate workload with a unique identity. An ActorTemplate defines its containers and resource budget. |
| WorkerPool | A group of Substrate Workers that host Actors. Each Worker's resource budget limits concurrent placement. |
| Manager | The review container that starts a run through the Runner, validates its output and signs the result. |
| Credential binding | Selection of a credential for a particular agent and scope. |
| Report state | The separate state of publishing a result back to GitLab. |
