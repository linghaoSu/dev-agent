# Testing conventions

Verify the affected behavior before submitting a change. Run the smallest relevant regression first, then check the wider path when the change touches a shared contract, an execution backend, or stored data. Include the results and any prerequisites with your pull request.

| Layer | What to cover |
| --- | --- |
| Unit | Event decisions, command parsing, credential resolution, and transformations |
| Store contract | Equivalent observable behavior from the in-memory and PostgreSQL implementations |
| Database integration | Transactions, pagination, migrations, and interrupted work |
| Browser | Actual DOM, input, resize, and navigation behavior in Chromium |
| Execution integration | Started, failed, interrupted, and resumed tasks using synthetic runner inputs |
| End to end | GitLab event, server queue, isolated execution, and reporting as one workflow |

Vitest files live under `tests/`. Use a synthetic project, task, and agent response for reproducible checks. Schema changes should cover a clean database and a database with earlier migrations applied. For runtime recovery, observe the resulting task and remote identity, including the failure path. See [End-to-end verification](./e2e-testing) for fixture rules.

## Docker and Substrate parity

Use the same inputs and expected outcomes on both backends when changing a task feature. Check the actual runner and commit in the task record. A successful pipeline alone does not prove that a particular backend ran. Keep each backend's credential, network and workspace isolation intact.

After the task finishes, request `GET /api/tasks/:taskId?expectedBackend=docker` or `?expectedBackend=substrate` with project Reporter access. Check `task.id`, `task.headSha`, `task.execution.backend` and the opaque `task.execution.runId` before checking the outcome. Stop on HTTP 409, a missing run reference, or a different backend. A 200 response verifies placement only. Check the task status and publication separately.

Docker records a process exit under the current Worker claim or a recovered receipt digest. Substrate matches a verified result to the Actor identity for that task, run and commit. Without the query, a task with no evidence returns `unknown` and contradictory receipts return `mixed`. For failures, `task.execution.failure.stage` distinguishes `checkout`, `runner-start` and `model`. The category and optional exit code preserve available detail without including provider responses. Ordinary Substrate reviews may report only `model`, while view runs can identify access or availability failures.

| Step | Evidence to compare |
| --- | --- |
| Plan | The same synthetic Issue produces a plan without changing the repository. |
| Review | Two Draft MRs with identical fixture bytes produce the same actionable finding on the same changed line. |
| Repair | The task writes only the requested change to its own source branch. Check the new commit and job result. |
| Repeat | Re-run the review on the new commit. Confirm the original finding is gone and the affected behavior works. |
| Browser | Record the browser, entry point, observed values and artifacts. Distinguish a served app from an isolated file replay. A script-only check leaves browser verification open. |

For project tool environments, compare the `evidence` arrays from the **Verify Docker project tools** and **Verify Substrate project tools** workflow artifacts for the same revision. Both use `fixtures/project-tools/scenario.mts`. Compare command output, exit codes and file changes for MR-A, then check read-only MR-B and Issue with the package feed removed. The Go compiler and Helm run against synthetic inputs. The lint package is a small fixture with a shared library and configuration file. Docker also exercises the `project-run` CLI. Substrate records the native ROOTFS snapshots, offline verifications and cleanup of Actors and Tags. Check degraded snapshot handling separately in `tests/substrate-project-tools.test.ts`. A driver result alone does not attest to a deployed GitLab task.

For example, render the sum of 2 and 3 next to a refresh counter. Seed the sum with the counter to reproduce a defect. After changing the seed to zero, the sum must remain 5 while the counter advances from 0 to 3. Keep the fixture and both target branches isolated from releases. For an authorized live rehearsal, leave the MRs in Draft and retain private evidence with their tasks. Report any unsupported step, unexpected fallback or missing evidence separately.

For commit cleanup, verify that two iterative commits become one while the target advances separately. Check the original merge base, source tree, destination ref and final MR status note. The Docker workflow uses a synthetic GitLab webhook and a real fork receiver in `fixtures/docker-issue-plan`. The Substrate Worker test in `tests/worker.test.ts` uses a local candidate bundle and a simulated publisher. The Go supervisor checks candidate export independently. The workflow also makes each runner leave the two original commits untouched on its first attempt. Require the same task to recover, preserve the requested grouping and publish or export a single same-tree commit. Bound retries if every attempt leaves the original history unchanged. These checks do not exercise a live cluster.

For automatic MR repair, `tests/webhook-async-prepare.test.ts` starts without a lifecycle and sends either an unresolved discussion or a failed pipeline with its own IID. Both Worker routes must archive a pending plan for the same MR head, reject approval by a Reporter and accept a Developer's approval. Check the source ref, parent, author, corrected sum and unchanged target branch. The Docker runner double makes one local commit. The Substrate Actor double exports a Git bundle for the Worker to commit. Both use a server-side publisher and a synthetic Git receiver. Lose the Docker push response, read back the commit, and confirm one push. A second request to verify a preview must leave that ref untouched.

For interrupted approved MR tasks, run the same 17-file fixture through Docker recovery and the Substrate supervisor. Check the index separately from the working tree. The retained Docker workflow drops an Engine Start reply, checks the live Exec and verifies retirement after it stops. For the approved repair it kills a Worker, proves its replacement waits for the live process, removes the original container, and requires one HTTPS push to the synthetic fork. The native CodeGraph workflow runs the supervisor test inside a disposable gVisor Actor, including a persisted interrupted receipt, reuse of the checkout, the retry limit and candidate export. The Manager handoff and its signed server endpoint are exercised separately in the browser image and PostgreSQL jobs. A synthetic receipt does not exercise an actual host reboot. The [desktop recovery screens](https://github.com/linghaoSu/dev-agent/blob/main/docs/design/console/mr-implementation-recovery.html) use synthetic project data.

Apply the database migration before upgrading the server and Workers. Drain older Workers and upgrade the Substrate Runner and Manager together before enabling the new execution path. Old Docker jobs with write access lack the server publication record. Preserve their workspaces and check their remote branch before retrying.

For private review chat, use the same review revision, question, image and explicit parent on both routes. Verify that a second viewer can read a conversation only while it is shared and cannot continue it or change visibility. Request a file list, another file’s patch, a symbol search and a line from an unchanged dependency on both backends. Verify the second model input contains the requested lines and that neither read results nor prior references enter the next draft. Exercise the answer’s inline source previews, switching between code blocks and returning from the diff. Withdraw sharing and check the same source URL again. Change a public discussion during generation. The signed prompt must stay stable for that turn and pick up the edit on the next one. Compare completed, stopped and stale states. The [routing matrix](../zh/guide/commands.md#执行端能力对照) lists deployment and interaction differences.

For chat citations, keep the call, the query writer and the unchanged consumer in separate files. Put an unrelated statement beside the writer. Compare the exact lines delivered to both model inputs. A valid range alone cannot verify a claim. In desktop Chromium, cross the gap from a link to the card, select code, open the source and use Escape to return. Check that another hover reuses the read only while the conversation remains authorized.

For file references, check the same Vue and TypeScript imports from the file header and the import token. Start with a missing table and only the nested project's dependencies cached. Docker can query that project on demand. Substrate uses its published index. As a Developer, rebuild just the current index and check that the panel refreshes without changing the review or its discussions. Repeat as a Reporter and against a superseded view. Only a complete search can report zero matches.

For private question recovery, use a synthetic API key or OAuth credential and revoke its project binding after enqueueing the first question and a follow-up. On Docker, a refusal before the claim can schedule one fresh authorization check after 30 seconds. A duplicate delivery before then must leave the retry intact. On Substrate the signed Actor rechecks access before the model call. Neither backend may launch inference with revoked access or replay a claimed turn. Both private claims are capped at 220 seconds, including 20 seconds for cleanup. The recovery sweep can run later and must confirm Docker removal before settling an uncertain attempt. Check the owner’s failure hint and retry by copying the question, selecting the current context and sending a new turn.

Test a rejected model request on the initial question and a follow-up. Only a fixed failure category may reach the owner. A provider response body, an authorization header or a CLI transcript must never appear. Repeat an execution timeout and check removal and grant revocation separately from user cancellation. For Docker OAuth the host cannot read HTTP inside the TLS tunnel. An Actor disconnect alone also gives no reliable cause. Expect a generic failure in either case unless the server independently observed the deadline.

Use **重新编辑** to restore a failed turn into an empty composer. Compare the parent, both sides of the diff and any column ranges before resending. Verify that a draft blocks replacement, missing context requires manual selection, and an image from a failed turn is never sent again automatically.

### Trace each entry point

Run the same synthetic case on each enabled backend in GitHub Actions. For the counter example above, keep the fixture revision, actor role and response fixed. For a GitLab comment, use `GET /api/projects/:projectId/gitlab-notes/:noteId` to match the decision, task and status note. Replay the same delivery and check that no second task or publication appears. For other events, match the trigger and new task ID. Compare the execution evidence above only when a runner starts.

File names below omit `tests/` and `.test.ts`. Check `trigger-traits` for the classification and `task-create-launch-gate` for admission. Record which cases the selected jobs actually ran.

| Entry | Expected evidence on the configured routes | Test names |
| --- | --- | --- |
| MR assignment, `/review`, new commit, console retry | Match the commit and changed line. Compare language and tool counts on the first run and same-revision retry. A fresh request uses current settings. | `webhook-async-prepare`, `worker-preparation`, `operator-review-rerun` |
| `/fix`, `/batch`, eligible discussion or failed pipeline | Trace the source to a pending MR plan. The source ref stays unchanged until approval. Test authorized MR `--no-plan` separately. | `webhook-async-prepare`, `substrate-review-dispatch` |
| Issue assignment and labels | Distinguish a handoff from `kind/bug` planning and `copilot/planned` implementation. Check each label separately. | `webhook-async-prepare`, `substrate-review-dispatch` |
| MR or Issue `/plan revise` and `/plan approve` | Match the latest plan hash and approver to one commit or Draft MR. Reject stale approvals. | `webhook-async-prepare`, `worker`, `substrate-review-dispatch` |
| `/ci-commits` and `/ci-rebase` | Check commit count, tree and remote ref. A stale source must prevent publication. | `worker`, Docker workflow `docker-issue-plan.yml` |
| Public MR `/ask` | Docker checks the comment and any active session's agent. Substrate can bind a published answer by owner, credential, review and revision. A discussion ID alone selects no prior answer. | `webhook-async-prepare`, `substrate-public-mr-question`, `public-mr-ask-evidence` |
| Private question and reply | Use the same explicit parent. Compare instructions and cross-file context at the model boundary. Check private, shared and revoked access. | `prisma-store.integration`, `review-view-question-service` |
| `/session open`, `url`, reconnect and `close` | Verify ownership, the original terminal and cleanup. A link alone cannot prove a process started. | `session-manager`, `session-pty-startup`, `auth-boundary` |
| Review view, comparison and hover | Match the saved revisions and file. Check hover separately from model generation. | `review-view-task`, `review-view-compare-api`, `review-view-hover` |
| Playwright | Check the permitted origin, screenshot, recording and cleanup. With the browser off, verify zero browser tools and usage instructions. | Workflows `docker-playwright-task.yml` and `substrate-playwright.yml`, `worker-preparation` |
| Profile collection, dependency scan and change notice | Match the project revision and output. A manifest scan may read GitLab without a sandbox. | `profile-harvest-worker`, `dependency-scan-lane`, `profile-change-notice` |
| `/help`, `/plan status`, `/clear-context` and `/cancel` | Check the response or state change without a new inference. | `commands`, `webhook-async-prepare` |

The retired Selenium checks cover different boundaries. `runner-image` checks image definitions, `docker-runner-container-launch` detects inherited variables, `runner` checks container replacement and `prompts` checks tool instructions. Before removing a fixture, identify another case covering the same entry, backend, failure and observable result.

Record skipped or unsupported routes separately. With simulated GitLab, model or Actor calls, leave live publication, deployed inference and cluster cleanup unverified. Keep only redacted references, categories and counts in the comparison.

### Check notification recipients for a shared review (FS-01)

**The synthetic cases verified requesters and stored task state.** The [PostgreSQL concurrency cases](https://github.com/linghaoSu/dev-agent/actions/runs/52736713961/job/163219995764) distinguish verified `/review` comments by project and commit. In the [paired queue run](https://github.com/linghaoSu/dev-agent/actions/runs/52737235673/job/163221290995), match `concurrentReview.taskId` to `timings[].id` in each result. Docker and Substrate each recorded one waiting Redis job, requesters 22 and 23, and original owner 22. Both tasks moved from `PENDING` to `RUNNING` and remained `COMPLETED` after terminal redelivery. In a separate project, the running review shared by 7 and 8 ended as `CANCELLED` on each backend.

For the same project and task, select `gitlab_note` events from `gitlab` with result `queued` or `duplicate` and a verified numeric user ID. Count each `actor.gitlabUserId` once. Both a second requester and a replay can produce `duplicate`. Cross-check each comment against `events[].gitlabUserId` in the note trace. Read the current state from `task.status` and check GitLab publication separately via `reportStatus`. Console `rerun` audit events reference the original task and cannot establish who joined the new task.

**Feishu direct messages remain unverified.** Account linking, server-side delivery and receipts are missing. Browser notifications cover new approvals while the console is open. Use synthetic data for the following checks in order.

1. Verify ownership of the linked GitLab and Feishu accounts. With only 23 linked, only 23 should receive updates. With neither linked, expect zero deliveries. Skip anyone without a verified identity or task access. Approval, membership and credential ownership alone grant no subscription.
2. Persist requesters when they create or join a task and record state changes. The server writes the audit event with the requester ID after enqueueing a new task and only logs a warning on failure. The record can arrive late or be missing. Start a new requester's updates at the current state.
3. With both accounts linked, expect one task card in each private chat. Deduplicate by task, user and transition version so replays, restarts and stale events cannot repeat an alert or roll back a card. Alert once per required action. Keep the console usable on failure and retry only the notification.

### Hand off a minimal regression

In **CI and release images** at the revision under review, check that `validate` ran `pnpm test` and included `tests/webhook-async-prepare.test.ts`. A documentation-only run can skip that step. Use `slash_fix` under `automatic MR repair on docker` and `automatic MR repair on substrate` as the smallest paired example.

1. Both cases send `/fix` for `sum.js` with `a + b + count`. A pending plan and a Reporter's rejected approval must leave the source ref unchanged.
2. After a Developer approves, match the plan hash. On each route the plan and implementation must each pass the matching `expectedBackend` check and return 409 for the opposite route. Read back `a + b` from the local source ref. Its parent and `main` must still point to the original commit.
3. Keep `agy_proposal` separate. The server publishes the approved proposal without another model call. Check the single push and candidate tree. A 409 on the publication task supplies no runner evidence.

Hand over the revision, job link and observed result per backend. The fixture uses local Git and a simulated preview verifier. Leave each of the following open until independently observed, with an owner and next check for each gap.

- [ ] Read back the published source commit and status note from GitLab.
- [ ] Repeat the review on that commit and confirm the original finding is gone.
- [ ] Open the counter page and verify 5 at each count from 0 through 3.
- [ ] Confirm the task process has exited and its temporary grant has been revoked in the deployment.

### Credential gateway rehearsal

Use disposable credentials, a synthetic project and a simulated provider in GitHub Actions. Record the resolved provider, gateway, backend and binding ID for each task. Keep all bearer values out of the report. Check which paths the deployment actually enables.

| Credential | Docker | Substrate |
| --- | --- | --- |
| Codex OAuth | Ordinary MR review and repair, signed-in MR terminal | Configured native review, approved implementation and separately enabled session routes |
| Codex API key | Ordinary Worker review and repair through Responses. Check terminal credential delivery separately. | The OpenAI key fixture is for tests only. |
| Claude API key | Worker review and repair, signed-in terminal through Messages | Configured initial MR review only |
| Configured custom gateway | Compatible Worker and session requests through the bound OpenAI or Anthropic protocol | No general custom endpoint on the native review route |
| Extension credentials | Trusted adapter with its own credential directory | Initial MR review via the configured Anthropic adapter or the agy Gemini adapter |

1. In the PostgreSQL job, follow `tests/native-credential-reservation.integration.test.ts`. Start with one expired Codex OAuth row in its legacy directory. Make a Docker gateway request, retire the task grant, then use the Substrate route through a second database client. Force one provider rejection to check that renewal consumes the rotated refresh token. End the Actor lease and return to Docker with a new task grant. Require the same owner, binding and latest authorization throughout. Check the responses and server logs for leaked tokens.
2. In the validate job, compare `tests/claude-api-key-gateway.test.ts` and `tests/codex-api-key-gateway.test.ts`. Try another owner's credential, exchange task and Actor grants, and retry after revocation. The denied requests must stop before upstream inference. An independent active task must still work.
3. Check completion, cancelled reviews and repairs, session ownership changes and terminal close in `tests/proxy-task-token*.test.ts` and `tests/session-proxy-task-token.test.ts`. Inspect the runner launch for unexpected secret mounts or long-lived tokens. For a live rehearsal, repeat with the same fixture revision on each enabled backend and note skipped entry points. These HTTP tests simulate the Actor identity and lease.

## Console viewport scope

Use desktop browsers for console design, implementation and visual acceptance. A 1440 × 900 viewport matches the desktop fixtures. For the project picker, check the entire focus outline, error message spacing and retry button alignment. Narrow-screen and mobile layouts require no separate adaptation or screenshots. Existing narrow fixtures and historical designs do not define new acceptance criteria.

The GitHub validate job uploads synthetic Chromium screenshots under `console-visual-artifacts`. Fixtures using `tests/helpers/console-visual-capture.ts` can capture after a visible ready signal. Use a feature subdirectory and include the viewport and state in the PNG filename. The helper skips capture when CI has not set `CONSOLE_VISUAL_ARTIFACTS`.

## Runtime checks in GitHub Actions

Changes to Worker routing run the core checks and the affected Docker scenarios. The previous AX control-plane matrix has been retired. Changes to snapshot and guest code still exercise the Docker session lifecycle, fixed-revision workspace, guest routing and Substrate cache reuse. The Vue parity workflow compares Docker with gVisor. The worker cache workflow checks a synthetic OCI index against two disposable registries and a single Substrate worker. These checks use synthetic inputs and do not validate a production deployment.


### Measure a synthetic peak

Download `docker-pressure.json` from **Compare project queue and resource limits** and `substrate-pressure.json` from **Verify Substrate Playwright browser** for the same revision. Both run a browser read, a cold TypeScript index over 17 generated files and a loopback streaming model response. No model provider or project is contacted. Each operation runs alone first. The mixed stream then uses one, two and three concurrent operations and returns to one. Each burst records dispatch wait, time from arrival to first response, service time, failures and time until the burst drained. Browser and index responses count only after their checks pass. See `mixed.json` separately for Worker queue recovery against PostgreSQL.

Docker starts with one CPU and 1 GiB, verifies the cgroup limits and records sampled memory, lifetime peak, CPU use, throttling and remaining memory. Substrate uses one gVisor Actor with the browser fixture's template limits. Its process RSS samples may count shared pages twice. Worker cgroup headroom remains unmeasured. Compare each backend with its own baseline.

Use one concurrent operation as an **isolated** starting point only after its run passes with measured peaks and clean shutdown. `firstMiss` reports the first wrong result, failed request, service time above 30 seconds or observed OOM kill. A null value means no missed target at the tested levels. Stop increasing load on a miss. Keep current settings if evidence is missing, cleanup fails or the next normal request fails. Return to the verified single-operation baseline if a higher level regresses. These measurements do not set deployment limits or establish provider throughput.

After the Docker peak, `post-peak.json` checks a real terminal process with an in-memory session store. Its owner reconnects to the same process while another user is denied. The job waits through a shortened 15-second window, then checks both containers disappeared, the process and session closed, the temporary grant expired and no scratch indexes remained. This covers the hosted fixture only. The default two-hour window, persistent cache eviction and native terminal reconnect still need separate evidence.

### Task browser checks

**Verify Substrate Playwright browser** uses a disposable Kind cluster. One synthetic gVisor Actor serves a loopback page and runs the production Playwright owner, CLI and Manager artifact reader. The check rejects a foreign task and an unapproved origin, checks the element PNG and masked JPEG preview, and waits for browser and Actor cleanup. Open the `substrate-playwright` artifact to inspect the screenshot, preview and decoded WebM recording. The fixture packages the cooperating processes together. It grants no external browser endpoint.

On a private overlay whose root is owned by root:root with mode `0700`, the launcher grants the browser group directory search access. The fixture checks that the original UID 1000 process cannot start, then verifies that it can start and traverse the container root without listing or writing it. Keep the browser unprivileged and its Chromium sandbox enabled.

**Verify the disposable Docker task browser** checks the separate Runner, Manager and Chromium processes, signed previews, access revocation and protected WebM playback. Its decoder runs without network access.

### Private review chat in the PostgreSQL job

GitHub Actions runs a dedicated browser case with the pinned Codex executable already installed for the gateway suite. The real composer pastes a generated PNG and sends a synthetic code question. A loopback fixture supplies the test viewer to Fastify. PostgreSQL, the worker and signed callback routes handle the question. The synthetic Responses provider holds its first reply until the running Codex turn acknowledges the browser instruction. Both model requests must include the same PNG bytes. The Actor receives the digest only. Chrome must show the guided answer on the original question. The fixture uses no production login, external inference or GitLab writes.
