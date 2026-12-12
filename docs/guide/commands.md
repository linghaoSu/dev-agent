# Command Reference (Users)

All commands are written in a **GitLab Issue or MR comment**, and must start with `/` on the first line of the comment, on its own. Comments posted by the bot itself and comments from ignored users (`IGNORED_USERS`) are not processed.

Conventions:

- **Context**: whether the command works in an Issue comment or an MR comment.
- **Permission**: project member = being able to comment is enough; Developer+ = GitLab project Developer and above, otherwise you get "write command rejected". If GitLab fails to answer the permission lookup (the server retries once first), you get "unable to verify permission right now" instead: that is not a refusal, so post the command again a little later.
- **Starts a task**: whether it creates a runner task (visible on the console "Tasks" page, consumes tokens). Commands marked "No" simply post a reply comment immediately.

::: warning Session availability
MR sessions for AX projects require the commenter to sign in to the console. See [AX differences](#differences-on-experimental-ax-deployments).
:::

::: tip A command got no reply at all?
In these cases the bot **does not reply** and does nothing:

- The command is malformed, for example `/review --integration --no-integration`, `/batch` without a list, `/ask` without a question, `/clear-context fix all`, or `--agent` on a command that does not accept it (such as `/plan`).
- An MR-only command (`/review`, `/fix`, `/batch`, `/ci-rebase`, `/session`, `/ask`, `/cancel`) is used on an Issue.
- The command is unknown, including the removed `/status` and `/skill`.

Check usage and where a command applies with `/help <command>` first. Missing permission is different: you get a "write command rejected" reply.
:::

When the MR was `/cancel`led, merged or closed, or the bot was removed, commands that start tasks or act on plans do not run; the bot replies with a comment giving the reason and how to resume (`/help` still replies), until the bot is requested for review again.

For native Substrate tasks, the console and GitLab status note show the failed stage when reported by the manager. An exit code appears only when the task recorded one. Failure messages omit raw model responses and process output.

## Overview

| Command | Context | Permission | Starts a task | Effect |
| --- | --- | --- | --- | --- |
| `/help [command] [action]` | Issue / MR | Member | No | Replies with the current-context index or Chinese details for one command |
| `/review [options]` | MR | Member | Yes `SLASH_REVIEW` | Re-review |
| `/fix [options] <request>` | MR | Developer+ | Yes `MR_FIX_PLAN` (`SLASH_FIX` with `--no-plan`) | Generate a fix plan, or fix directly |
| `/batch [options]` + list | MR | Developer+ | Yes `MR_FIX_PLAN` (`SLASH_BATCH` with `--no-plan`) | Multiple fix items |
| `/ci-rebase [options]` | MR | Developer+ | Yes `CI_REBASE` | Rebase the source branch onto the target branch and resolve conflicts; no approval needed |
| `/plan status` | Issue / MR | Member | No | Replies with the current plan status and links |
| `/plan revise <feedback>` | Issue / MR | Member | Yes `ISSUE_PLAN_REVISED` / `MR_FIX_PLAN_REVISED` | Generate or revise a plan |
| `/plan approve` | Issue / MR | Developer+ | Yes `ISSUE_PLAN_APPROVED_IMPLEMENTATION` / `MR_FIX_PLAN_APPROVED_IMPLEMENTATION` | Approve the latest plan and implement it |
| `/session open [--agent x]` | MR | On AX, signed-in Developer+ | `SESSION_OPEN` on Docker; AX uses an existing task | Post a WebTTY link. See [AX differences](#differences-on-experimental-ax-deployments). |
| `/session url` | MR | Member | No | Re-post the current session link. On AX, sign in as the session owner. |
| `/session close` | MR | Member | No | Close a Docker session. AX owners close sessions in the console. |
| `/ask <question>` | MR (not on Issues) | Member | Yes `SESSION_ASK` | Ask a question; read-only, no code changes |
| `/clear-context [fix\|all]` | Issue / MR | Member | No | Clear context inheritance for subsequent tasks |
| `/cancel` | MR | Member | No | End the bot lifecycle for this MR, cancel in-flight tasks, stop retained containers (no confirmation reply) |

> The legacy `/status` (without `plan`) and `/skill` have been removed; they are ignored as unknown commands and no longer start tasks. Use `/plan status` for plan status, the console for task status, and see [Skills](#skills-no-longer-managed-from-comments) below for skill management.

## Common options

### `--help`

Every command accepts `--help` in its options area to show its purpose, valid context, minimum permission, whether it starts a task, full usage, options, examples, and important side effects. The equivalent lookup form is `/help <command> [action]`, for example `/fix --help`, `/help plan approve`, or `/session open --help`.

Help can be queried across contexts and returns before Developer authorization or command execution: it never creates or enqueues a task, approves a plan, clears context, or opens/closes a session. Unknown topics return the list of queryable topics. For `/fix`, `/batch`, and `/ask`, `--help` after free text begins is literal text; a bare `--` ends option parsing, so `/fix -- --help` remains a fix request.

### `/help`

Bare `/help` returns the complete command index for the current Issue or MR and tells the user how to request details. `/session` details also show deployment limitations. Every help request writes exactly one note.

### `--agent codex|claude|opencode`

Selects which agent to use for this task. Available on `/review`, `/fix`, `/batch`, `/ci-rebase`, `/ask`, and `/session open`.

- Must be written in the **options area**: after the command name and before the body, in any order relative to other `--` options; `/session` allows the action word (`open`) to come first.
- An `--agent` appearing in the body is not recognized — for example `/fix fix the --agent claude example in the docs` treats the whole sentence as the request.
- A bare `--` ends the options area.
- `/plan approve` does not accept it; implementation always uses the agent that wrote the plan.
- In an MR with an active session, `/ask` and legacy Docker `/session open` reuse its agent and reject a different explicit choice.
- Ordinary new tasks and Docker sessions that need an agent selection use the configured preference in the order `project > group > system`.
- AX `/session open` uses the agent from the latest resumable AX task for the current MR HEAD. An explicit `--agent` must match that task.

### `--no-inherit-context`

Use with `/fix`, `/batch`, `/ci-rebase`, or `/plan revise`. It also works with `/plan approve` when retrying a failed Issue or MR implementation. The first approval needs no option. By default a subsequent task inherits the agent context of the previous task on the same MR / Issue (Codex can resume sessions natively); this option makes the task start from scratch.

To clear it once and stop inheriting from then on: `/clear-context` (everything) or `/clear-context fix` (only the plan / fix context, leaving reviews alone).

## Command by command

### `/review`

For projects and agents explicitly configured for native Substrate review, a new assignment or review command requires a verified MR commit. If the commit is missing or the execution context is unsupported, the task fails before starting a Docker workspace.

A first native `/review` also establishes the MR generation for review views, even when no reviewer was assigned before the command.

After a successful stateless Codex review, Substrate can keep the Actor identity suspended for up to an hour. A new commit on the same MR can reuse it when the requester, credential and template still match. Each run starts with a clean checkout, a new manager key and its own authorization. This does not reset a private terminal session or restore the previous review workspace.

An incremental re-review falls back to full review when a changed JSON file is outside the code index. This lets the review examine callers that load the JSON.

```text
/review
/review --scope full
/review --integration
/review --no-integration
/review --agent claude --scope diff
/review focus on permission checks and concurrent writes
/review --scope full -- is the --dry-run flag handled everywhere
```

- `--scope diff` (default) looks only at the MR diff; `--scope full` looks at the full repository context.
- Integration verification: if the runner environment or the Issue / MR description contains a non-empty parameter matching the deployment's `INTEGRATION_PARAM_PREFIXES`, the review automatically requires integration verification. `--integration` forces it on, `--no-integration` forces it off; the two cannot be written together. With no such parameters and no option, the agent decides based on risk.
- On Substrate, only Codex reviews using a Playwright template include browser commands. Installing a skill package alone does not attach a browser.
- Stack-specific validation — driving a browser, visual regression against design files — only happens when the review slot of your project or group is bound to a skill that provides it. Without one, the agent validates with static review and the project's own tests.
- Review focus (optional): text after the options (it may span several lines) becomes the focus of this review. The agent examines it first and in depth, and still reports other real problems in the diff. Without it, the review is the usual full review. Options must come before the focus: once the focus starts, a later `--scope` is just text. To start the focus with text beginning with `--`, write a standalone `--` first.
- Rerunning this review from the console keeps its focus.
- On projects using Substrate, the first unsigned `/review` must match a recent GitLab comment on the current MR diff. If verification fails, Dev Agent skips the review.
- Post a new `/review` comment to review an already reviewed commit. Redelivery of the same verified comment returns its original task. If the webhook has no shared secret, Dev Agent checks the comment, author and current commit with GitLab before allowing the repeat review.
- If a `/review` on the same agent is already queued or running on the MR, a new `/review` joins that task and its focus is not applied; send it again after that one finishes.

### `/fix`

```text
/fix change retries to exponential backoff, capped at 5
/fix --no-plan add boundary tests for utils/date.ts
/fix --agent codex --no-inherit-context rewrite the README install section
```

- By default it goes through **plan → approval → implementation**: it first generates a fix plan and a Plannotator annotation link, and only changes code after you `/plan approve`.
- `--no-plan` (Developer+) skips approval and implements directly. You are both the trigger and the approver; the commit author is you, with the bot's `Co-authored-by` by default. When the deployment forbids co-authors (`CI_AGENT_GIT_COAUTHOR_POLICY=forbid`), the commit keeps you as author/committer without a co-author, and commits carrying co-author metadata are rejected before push.
- When a plan task is already queued / running on the current MR head commit, `/fix` without `--no-plan` is deferred with a reply; when a plan or write task is already queued / running, `--no-plan` is rejected — wait for it to finish or run `/cancel`.
- With no request written, the agent devises the fix itself from the MR diff, the effective comments, and the failure context.
- Fixes are committed and pushed to the MR source branch, and the status comment gives the commit SHA and a summary of the changes.
- On native Substrate deployments, the agent prepares file changes without a GitLab write token. The server verifies the candidate and publishes under your GitLab OAuth identity. For `/fix --no-plan` and `/batch --no-plan`, it checks the original command and source commit before pushing to that MR branch. For `copilot/planned`, it checks the Issue and default branch before opening a Draft MR from a dedicated branch. These commits use your identity without a bot co-author.
- On Docker, repository-writing tasks (`/fix`, `/batch`, plan implementation, auto-fix, `CI_REBASE`, review-discussion follow-ups) call the GitLab API with the task's injected `GITLAB_TOKEN` as `Authorization: Bearer`, i.e. the task's GitLab user authorization; the account needs access to and write permission on the MR source project.

### `/batch`

```text
/batch --no-plan
- [ ] replace all console.log calls with logger
- [ ] add a timeout to api/client.ts
1. update the CHANGELOG
```

- After the first line, add a markdown checklist (`- [ ]`) or a numbered list; each entry is one fix item, and at least one is required.
- `--no-plan` and `--agent` are only effective in the first line's options area; the same words inside a list item stay as written.
- Exception: `--no-inherit-context` takes effect, and is removed, on **any line** of the body, list items included. To keep those words literally in a list item, put a line containing only `--` before it: options are no longer parsed after that line, and the `--` line itself is dropped.
- Everything else behaves like `/fix`.

### `/ci-rebase`

```text
/ci-rebase
/ci-rebase --no-inherit-context
```

Rebases the source branch onto the target branch, resolves conflicts, and pushes. No plan approval needed. Only `--no-inherit-context` and `--agent` are accepted; any other content is an error. The author of existing commits is preserved, while commits newly created or rewritten in this run use the current task identity.

On deployments using the native Substrate rebase manager, use a same-project MR with a linear source history. A dedicated Git process rebases against the pinned target. The server uses your GitLab authorization to update the source only if both branches still match. If Git encounters conflicts, Codex reproduces the rebase in a separate checkout and proposes replacements for the conflicting text. The Git process checks each original commit, file, blob and conflict before accepting replacements. A merge commit in the source-only history, an unresolved or ambiguous conflict, or a moved branch stops publication. Resolve remaining conflicts on your branch before retrying.

On AX, sign in with a GitLab account that can push to the source branch. Dev Agent records the target commit when it accepts the command. It publishes the rebase only while the source and target revisions still match. If either branch moves before publication, run the command again against the updated branches.

### `/plan`

```text
/plan status
/plan revise goal: switch pagination to the server; constraint: don't change API paths
/plan approve
/plan approve --no-inherit-context
```

For approved Issue implementations on Docker or ordinary AX where Playwright is enabled, open the live browser from the task detail. Ordinary AX supports direct native credentials, scoped Codex OAuth, and the Claude API-key gateway. The view is read-only and requires GitLab sign-in. Recordings remain subject to the project's usual task permissions.
Docker supports a bound native ChatGPT OAuth credential when the deployment allows direct model access. See [the browser deployment requirements](../operations/selenium-preview).

On an **Issue** it manages the Issue implementation plan; on an **MR** it manages the fix plan produced by `/fix` / `/batch`.

For an approved MR plan on Substrate, CI Agent checks the live source branch against the approved commit before dispatch and again before publishing. If the branch moved, request a new plan for the latest commit. The isolated agent verifies its local checkout against the supplied commit and leaves publishing to CI Agent.

- `status` (the default action): replies with the plan hash, approval state, head SHA, Plannotator link, archive link, and the implementation task id. The review link opens the Plannotator page where you can select text and annotate; if the annotation process of a pending plan has exited, opening the link restores it from the saved plan. The archive link shows the status, history, and plan source. If the MR head commit changed, it tells you the old plan is void.
- `revise`: generate or revise; it also creates a plan when there is none. With no feedback, the agent redoes it from the current context. It is deferred while a plan task is running. In AX, it is also deferred if an Issue implementation is active and there is no finished run to inherit. When an Issue has a saved prior plan, the revision verifies that the artifact belongs to the same Issue and matches its pinned hash before using its Markdown. The revision stops if the source is unavailable or fails verification. Docker can still resume a compatible native session.
- `approve`: approves the **latest approvable plan on the current head commit** and queues the implementation. After a successful Issue plan implementation it opens a Draft MR; an MR fix plan implementation pushes to the source branch. It replies with the reason and does nothing when:
  - there is no approvable plan, or the MR head commit changed (the old plan is void; run `/fix` or `/plan revise` again);
  - the Plannotator annotation link is still being generated;
  - the plan has already been approved;
  - the current head commit was already implemented directly via `--no-plan`;
  - a plan, implementation or write task is already running on the MR (deferred).
- After an MR fix plan implementation failed (including being cancelled), sending `approve` again retries the implementation.
- Clicking feedback / approve on the Plannotator page or the Dev Agent archive page goes through the same flow, except that the action is written back to a GitLab comment before it is executed.

### `/session`

```text
/session open
/session open --agent claude
/session url
/session close
```

See [Interactive sessions](session.md) for details. Key points: when OAuth is enabled, `open` posts a link and the process starts on first connect. In open-mode Docker without OAuth, `open` starts the process and publishes attach details containing the session token. In either case, the MR must have completed at least one task, otherwise you get "no recoverable context"; `url` (the default action) merely re-posts the link; `close` ends a Docker session and deletes its container. For an AX session, the owner closes it from the task’s Terminal tab while they still have Developer access or higher. With a session already open, `open` reuses it, and an `--agent` that differs from the session is rejected.

### `/ask`

```text
/ask why does this MR add tenant to the cache key?
```

Has the agent answer a question inside the MR workspace; read-only, it neither changes code nor pushes. With an active session it uses that session's agent, and an `--agent` that differs from the session is rejected.

An ordinary successful reply shows the answer first. Expand **Task details** below it to see run metadata, token usage, and the link to the full record.

On Docker, when the webhook or GitLab verifies the comment, redelivery reuses the original question task. Post a new comment to ask again, even if the question text is the same.

**`/ask` is not supported on Issues**: it gets no reply at all (see the top of this page). To investigate on an Issue you can:

- Use `/plan revise <question and what to investigate>` to have the agent read the code and write its analysis into the plan; nothing changes until the plan is approved. This starts a plan task and consumes tokens.
- If a related MR exists, use `/ask` on that MR.

### Skills (no longer managed from comments)

The `/skill` command was removed; `/skill …` in a comment is ignored. Skills are managed in the console:

1. Register a skill repository on the 技能包 page and sync it.
2. In 设置 → 项目设置 → 槽位技能, pick a skill for the review / fix / plan slots.

Slots with no bound skill use the built-in generic methodology. See [Skill packages](console.md#skill-packages).

### `/clear-context`

```text
/clear-context
/clear-context fix
```

Without an argument it is equivalent to `all`. It posts a confirmation comment immediately; afterwards new tasks no longer inherit the context from before the clear, and once a new task completes, inheritance resumes from the new context.

### `/cancel`

Ends the bot lifecycle for this MR: cancels queued / running tasks, closes the interactive session, and stops retained containers. It posts no confirmation reply (status comments of the cancelled tasks are updated as usual), and afterwards commands that start tasks or act on plans do not run on this MR (the bot replies with a comment giving the reason) until the bot is requested for review again. Merging or closing the MR, or removing the bot from the Reviewers, triggers the same cleanup. Review views already generated become read-only. They are retained for 15 days by default, capped by the merge request lifecycle retention.

## Idle Substrate terminals

A new Codex terminal waiting for folder approval can time out before the first
conversation starts. The server must confirm that no threads are loaded. After
15 idle minutes the terminal displays a warning. Another five uninterrupted
idle minutes close the session. This timeout never approves the folder.

## Public questions on Substrate

For projects with native Substrate sessions, use `/ask` on the current MR head after your own Codex OAuth review has been published. Close your terminal first. The answer is public and uses the published review, the verified MR diff and any previous public answer. A private terminal turn cannot be selected. If the source review or your authorization changes, run a new review before asking again.

## Differences on experimental AX deployments

Applies only when the deployment sets `RUNNER_BACKEND=ax`, or the operator has put your project on the AX rollout list (`RUNNER_AX_PROJECTS`); the default Docker Compose deployment works as described above. On AX the agent runs in a Kubernetes sandbox, some commands behave differently, and unsupported tasks fail outright: they are **never run on Docker instead**.

| Command / task | On AX |
| --- | --- |
| `/review`, review on assignment or update, replies to review discussions | Supported. A manual `/review` first reads and pins GitLab's current HEAD; automatic reviews use the commit recorded at enqueue |
| `/fix` (plan), `/plan revise`, `/plan approve` on an MR | Supported. Approval implements at the commit the plan pinned, with the approver's write credentials |
| `/fix --no-plan`, `/batch`, auto-fix | Supported. New commits are checked for attribution in the same sandbox before the MR writer lock is released; a failed check or a cancellation does not undo commits already pushed, so check the MR's actual changes |
| Issue plans (`kind/bug` assignment, `/plan revise`) | Supported. Use `/plan revise feedback` to inherit verified text from the same issue |
| Issue plan approval (`/plan approve`), `copilot/planned` label implementation | Supported. The approver (the triggering user for label implementation) must have OAuth write credentials connected; the bot's credentials are never used instead. The server commits and pushes the changes to a dedicated Issue branch and opens a Draft MR; if the create response is lost it finds the original MR by branch and commit instead of creating another. On retry, approval can use text from the prior run of the same plan. Add `--no-inherit-context` to skip it |
| `/session` | Developers and above can sign in with their own GitLab OAuth account, grant write access, and open WebTTY from a resumable AX task in the console. Developers can also post `/session open` on an MR. The owner closes the session in the console. |
| Review views (generated after a review, regenerated on the page, version comparisons) | Supported. A view resumes its review's session in its first round; for the differences from Docker see "Review views" below |
| `/ask` | On ordinary AX, ask about the current diff and your published Codex OAuth review. The answer appears on that MR. When the Codex OAuth gateway is enabled, the question uses a task token and can run alongside a review on the same binding. |
| `/ci-rebase` | Supported with the triggering user’s GitLab OAuth and permission to push the source branch. AX pins the source and target commits before publishing. |
| Automatic project profile harvests, interface change notices | Not supported (see below) |

**Asking about a published AX review.** Public AX questions continue to use the ordinary, read-only runner when task takeover is enabled.  Sign in with the GitLab account that ran the Codex OAuth review. Post `/ask your question` on that MR while its reviewed commit is current. If your terminal is open, close it in the console first. This command uses the current diff and your published findings. A follow-up can also use your latest published answer on the same review and commit with the same credential. If referenced evidence changes or is deleted while the task runs, the answer is withheld. To try again, post a new `/ask` comment on the MR. Without a webhook secret, GitLab must confirm the author and that the comment was posted for the current revision within the last 15 minutes. For private terminal history, keep asking in WebTTY. When your public review reported no findings, the first answer uses the current diff.

If GitLab loses the response to creating the queued status comment, the bot checks recent notes for the unique original comment before posting the answer. If it cannot confirm that comment, the answer is withheld to avoid duplicate posts.

If GitLab loses the response to creating the queued status comment, the bot checks recent notes for the unique original comment before posting the answer. If it cannot confirm that comment, the answer is withheld to avoid duplicate posts.

When several people reviewed the current commit, `/ask` uses the findings from your own qualifying review.

**Unsupported commands create no task.** When a task would run on AX and AX does not support that kind of task, the bot creates no task and replies on the MR or issue with an explanation (in Chinese) of why and what to use instead; launched from the console, it returns HTTP 409 with `reason` `runner_environment_unsupported` and the same explanation as `message`. A refused event-driven launch (for example a scheduled project profile harvest) posts no comment and logs one server line. A task already queued before that fails when it starts, with the same explanation as its error. A project on the rollout list is never run on Docker instead; if you need these commands, ask the operator to take the project off the list.

**Opening an interactive session on AX.** Sign in to the console with your own GitLab OAuth account and grant write access. Developers and above can open a session from a resumable AX task's **Terminal** tab. If the deployment has no webhook secret, the server verifies the comment and its author through GitLab. The comment must be no more than 15 minutes old and must have been posted on the current MR version. Each verified comment can start one opening attempt. Post a new comment after a code push or to retry opening. If the service is busy and no terminal link arrives, wait a minute before posting a new command. Sign in with the account you use to comment, grant write access, and post `/session open` to get a terminal link without a token. The signed-in owner can retrieve the link with `/session url` via a signed webhook and close the session in the console. Two limits apply under the rollout:

- When the server restarts, an AX session opened in the console but not yet connected to a terminal is closed; open it again from the task detail after the restart. Sessions already connected are not affected.
- While the server drains for shutdown (the few dozen seconds before a restart), Docker sessions are refused too, with a message that the server is restarting; reconnect shortly.
- After all server replicas are updated, a stock Codex Docker terminal opened with a signed-in personal OAuth credential stays open when another replica starts. Tasks using the same merge request checkout wait until the terminal is cleaned up. If the server process that owns the terminal exits, open a new terminal after the original session is cleaned up.

**Context inheritance.** Every AX task prepares its workspace in a new sandbox and never resumes an earlier native session. On MRs the default inheritance is **text**: `/plan revise` reads the saved full plan (ownership and hash are checked; the task stops if that fails), and `/fix`, `/batch` and approved implementations receive the previous task's recent log and GitLab context snapshot, logged as `Inherited context from task <old task id> as text`. On issues, `/plan revise` uses the verified plan artifact when available. Otherwise it can use the logs and snapshot from a finished run on the same issue. If an implementation is active and there is no usable finished run, revision is deferred. Add `--no-inherit-context` to start from the current issue.

**Serialized writes.** AX writes to the same MR wait until the previous execution is confirmed to have exited, so a task may show as running for a while. Neither cancellation nor an expired claim releases the lock directly; the next owner confirms the previous result first and never reruns its command.

**Recovery has a limit.** When AX cannot confirm a task's remote result, the task stays running and recovery is retried every 30 seconds; after 20 consecutive attempts (about 10 minutes) without any progress the task fails, and its explanation (in Chinese) says AX could not recover it 20 times in a row and gives the last reason. Before failing it the remote execution is stopped and the MR write lock or credential the task held is released, so later tasks on the same MR are no longer blocked; re-trigger if needed. If the release could not be confirmed, the explanation ends by saying so and the system keeps retrying the cleanup. An Issue implementation stuck at "branch pushed, Draft MR unconfirmed" says to check GitLab or create the Draft MR by hand. Progress (new output, for example) starts the count again; a normal server restart does not count, and neither does waiting for a credential or MR write lock another task holds (see "Serialized writes" above), so a long queue never fails a task. When AX finds that a retry cannot change the outcome (for example the deployment configuration or the credential binding changed while the task ran, the credential was deleted or unbound, or the deployment's public address is invalid) and no remote execution is still running, the task fails at once without retrying; the explanation (in Chinese) gives the reason and says the occupancy was released and the task should be re-triggered. Fix the cause and re-trigger.

**Review views.** Every view and every version comparison prepares a read-only workspace from the MR's commits in a sandbox of its own, holding no MR writer lock. Differences from Docker:

- **Continuation.** A view resumes its review's session in its first round (read from the review task's sandbox, which is resumed first and suspended again after the read when it was suspended). When it cannot, it is generated from scratch, and the view page's unit header shows「本次没有续接评审会话：&lt;reason&gt;」next to the view task, for example that the review and this run used different credentials, that the review's sandbox was reclaimed, or that the review did not run on AX (a project just added to the rollout list); reasons particular to the AX runtime say so. A view whose agent is not Codex says so too, and does not resume, as on Docker.
- **When the review's sandbox is busy or no longer available**, the view fails with an explanation instead of starting from scratch; regenerate it on the page later (a regeneration never resumes).
- **A view interrupted by a server restart or a release** fails with an explanation that it was interrupted (「审查视图在生成途中被中断」) and does not continue the rounds already started; regenerate it on the page.
- **A large MR's groups are generated one after another**, not in parallel, so it takes longer than on Docker.
- **Token usage.** View generation usage includes the rounds that ran, such as planning and group rounds. Automatic comparison runs in a separate round, and its extra tokens count toward comparison usage.
- **Known gap:** the comparison round at the end of a batched view continues the earlier rounds' session. When that session cannot be carried to it (for example on an old AX runner image that does not export session history), the round starts from scratch but keeps the prompt written for a continued session, so its result may be incomplete. The page does not show this; only the task log has a line "… was not carried to this round; it starts cold". Regenerate the view on the page if you meet it.
- For eligible TypeScript-only AX changes, hover extraction uses the pinned commit and TypeScript bundled in the runner. Some identifiers may lack type information if their dependencies cannot be resolved. The server still handles on-demand lookup in the definition preview and revision comparison diffs.

**The plan must be reachable.** An approved implementation reads the plan from `PUBLIC_BASE_URL`. If it cannot, the agent may report that it cannot fix safely and still exit normally; check the actual commits and pushes, not just the task status. Operators must allow that address in the AX egress policy, see [Deployment](../operations/deploy.md).

## Automatic bot behavior (no command needed)

| Event | Condition | Result |
| --- | --- | --- |
| Bot added to the configured MR review field | The default field is reviewer; deployments can configure assignee instead | Queues `MR_ASSIGNED_REVIEW` |
| A new MR is opened | The deployment has `AUTO_ASSIGN_BOT_REVIEWER` on and the trigger field is reviewer (optionally limited to projects by `AUTO_ASSIGN_BOT_REVIEWER_PROJECTS`) | Adds the bot as a Reviewer and queues a review |
| MR head commit changes | The bot is still in the configured Reviewer or Assignee field | Queues `MR_UPDATED_REVIEW`, superseding the old task |
| Only fields outside the configured review trigger change (for example title, labels or description) | The bot has already reviewed this MR automatically (including a failed review) | No new review. After a failed review or a missed push, push a new commit, click "Re-request review" for the bot in GitLab's Reviewer panel, or comment `/review` to rerun it. Like `/review`, "Re-request review" reruns even a commit that was already reviewed. It relies on GitLab sending the `re_requested` field on reviewers in the webhook; on versions without it, comment `/review` instead, or remove the bot from the configured reviewer or assignee field and add it back: this normally reviews the current commit again; if no new review appears after adding it back, comment `/review` (while it is removed the bot stops its work on the MR, see the "remove the bot" row below) |
| The bot's review was written back | The console's system → group → project settings leave review views on for the project (off by default) and neither the deployment nor the operator turned them off (no size limit; large MRs are organized in batches) | Queues `MR_REVIEW_VIEW` to build the review view; the status note gets a "审查视图" (review view) link on the line after the task record link |
| Reply in an MR discussion | **The MR was created by the bot**, the discussion is unresolved, and the deployment has a webhook secret | Generates a fix plan (`MR_FIX_PLAN`) that needs `/plan approve`; the bot does not reply in the discussion directly |
| MR merged / closed / bot removed | — | Same as `/cancel`. Adding a removed bot back to the configured reviewer or assignee field normally resumes it and reviews the current commit again; if no new review appears, comment `/review` |
| Issue assigned to the bot | No automation label | Only posts a "picked up" hint |
| Issue assigned + label `kind/bug` | Bot is assigned and the Issue is open | Queues `ISSUE_ASSIGNED_PLAN` to produce a plan |
| Issue assigned + label `copilot/planned` | Same as above | Queues `ISSUE_PLANNED_IMPLEMENTATION`, implementing directly from the Issue description |
| Ordinary MR comment, discussion reply or failed pipeline | The deployment has `MR_AUTO_FIX_ENABLED` on, and **the MR author or an assignee is the bot** | When a fix is judged necessary, generates a fix plan (`MR_FIX_PLAN`) that needs `/plan approve`; a failed pipeline is retried first, and no plan is generated when all failures are infrastructure-class |
| Issue implementation opens a Draft MR (`/plan approve` or the `copilot/planned` label) | The deployment has `ISSUE_IMPLEMENTATION_BOT_REVIEWER_ENABLED` on (off by default) and the MR review trigger field is reviewer | The bot is set as the Draft MR's reviewer when it is created, so **with this on, implementation MRs are reviewed by the bot automatically** (queued as `MR_ASSIGNED_REVIEW`, per the first row above). If the bot's account cannot be resolved the MR is still opened, without a reviewer, and the task log says why; with the assignee trigger field no reviewer is set. It reviews only; it does not go on to fix automatically |

Duplicate tasks with the same MR, the same trigger type, and the same head commit are deduplicated.

On an ordinary MR where the bot is only a Reviewer, discussion replies and ordinary comments start **no** task: use `/fix` to change code and `/review` to review again.

If a claimed task hits a database write conflict while recording its start, before any workspace is prepared or agent started, the service retries it after about a second, up to three times; a fourth conflict fails the task. A cancellation or another worker taking over stops the old worker from requeueing it. This retry never reruns an agent that has already started.
