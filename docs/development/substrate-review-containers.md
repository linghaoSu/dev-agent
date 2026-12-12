# Substrate review containers

The review manager and the read-only GitLab checkout run alongside the Coding Agent Runner in one Actor. Build each image separately. The checkout image contains Git, and the manager image contains the shared review payload parser.

Both containers take the HTTPS server origin from `CI_AGENT_REVIEW_ORIGIN`. They call `/internal/substrate/run/input`, where CI Agent resolves the injected Actor identity to its current run and returns `runId`, `targetSha`, `baseSha`, `targetBranch`, `repositoryUrl` and `prompt`. The EgressPolicy must replace their `Authorization` header to CI Agent with a bearer Actor JWT for audience `dev-agent-substrate-run-v1`. It must separately inject a read-only GitLab credential on the repository host. Git is configured to reject redirected URLs.

The checkout verifies that both commit objects exist and that the MR base is an ancestor of its head. It leaves HEAD detached at `targetSha` and creates `refs/remotes/origin/<targetBranch>` at the fixed MR base used by the prompt. The server must supply the GitLab diff base for `baseSha`.

| Path | Owners and consumers |
| --- | --- |
| `/workspace` | Checkout writes the Git workspace, then sets ownership to UID/GID 1000 for Codex. Checkout needs `CHOWN` to prepare the volume |
| `/run/ci-agent-checkout` | Checkout publishes an atomic `checkout.json`. Manager reads the matching run and SHAs before starting Codex |
| `/run/ci-agent-control` | Manager generates the Runner control token before waiting for readiness. Manager and Runner are the only containers needing this mount |
| `/run/ci-agent-output` | Runner records process state. Manager runs as UID 0/GID 1000 to read the final answer without additional filesystem capabilities |

The manager compares the Runner's HTTP and on-disk terminal receipts with the exact run, prompt digest and HEAD. It uploads structured review JSON after a zero exit and successful parse. It reports a bounded failure outcome when execution or validation fails. GitLab writeback remains a CI Agent server operation.
