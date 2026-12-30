# Command Reference (Users)

All commands are written in a **GitLab Issue or MR comment**, and must start with `/` on the first line of the comment, on its own. Comments posted by the bot itself and comments from ignored users (`IGNORED_USERS`) are not processed.

Conventions:

- **Context**: whether the command works in an Issue comment or an MR comment.
- **Permission**: project member = being able to comment is enough; Developer+ = GitLab project Developer and above, otherwise you get "write command rejected". If GitLab fails to answer the permission lookup (the server retries once first), you get "unable to verify permission right now" instead: that is not a refusal, so post the command again a little later.
- **Starts a task**: whether it creates a runner task (visible on the console "Tasks" page, consumes tokens). Commands marked "No" simply post a reply comment immediately.

::: tip A command got no reply at all?
In these cases the bot **does not reply** and does nothing:

- The command is malformed, for example `/review --integration --no-integration`, `/batch` without a list, `/ask` without a question, `/clear-context fix all`, or `/plan --agent codex approve`.
- An MR-only command (`/review`, `/fix`, `/batch`, `/ci-rebase`, `/ci-commits`, `/session`, `/ask`, `/cancel`) is used on an Issue.
- The command is unknown, including the removed `/status` and `/skill`.

Check usage and where a command applies with `/help <command>` first. Missing permission is different: you get a "write command rejected" reply.
:::

When the MR was `/cancel`led, merged or closed, or the bot was removed, commands that start tasks or act on plans do not run; the bot replies with a comment giving the reason and how to resume (`/help` still replies), until the bot is requested for review again.

If your project uses intake-only checkout, assigned reviews and `/review` see the MR diff base and its changes through HEAD. If automatic update reviews are enabled in this mode, each push gets a full review of the current MR diff, including checks on existing discussions. Earlier history and direct GitLab access are unavailable in the task container. A fork, unrelated history or oversized source pack cannot be opened in this mode.

For native Substrate tasks, the console and GitLab status note show the failed stage when reported by the manager. An exit code appears only when the task recorded one. Failure messages omit raw model responses and process output.

## Trace a GitLab comment

Open `/api/projects/123/gitlab-notes/741` on the Dev Agent console host while signed in. Replace `123` with the GitLab project ID and `741` with the number after `#note_` in the comment link. With GitLab sign-in enabled, this requires Reporter access to that project. A 404 can mean insufficient access or no retained trace. Deliveries rejected for an invalid webhook token are never traced.

- `events` contains up to 60 recent entries. Check `createdAt` and `result` for `received`, a match such as `matched:plan_revise`, then `queued`. A parked delivery shows `accepted:deferred_transaction_conflict` and later `replayed`. Reasons such as `ignored:unknown_command` and `ignored:developer_access_required` explain why no task started.
- Follow `taskId` to the corresponding `tasks[].id`. The task's `status` describes execution. `statusNoteId` and `statusNoteState` track the GitLab status comment. `reportStatus` and `reportAttempts` track result delivery. `RETRY_SCHEDULED` means a retry is pending, while `REPORTED` confirms delivery. Fields appear as work progresses. The trace omits comment text and credentials.
- Verified `/review` comments can share an active task for the same MR revision and agent. Check `events[].gitlabUserId` for the requester of each comment. The original task owner stays the same. A new comment on a different known commit gets a separate task. Redelivering an existing comment still points to its original task.

For a plan command, `duplicate` means the original task already exists. Redelivering its comment cannot approve a later plan. After a failed implementation, resolve the error, check `/plan status` and review the current plan. For an MR, use **Rerun** on the implementation task to keep the original approval. A **new comment** with `/plan approve` is a new approval.

## Overview

| Command | Context | Permission | Starts a task | Effect |
| --- | --- | --- | --- | --- |
| `/help [command] [action]` | Issue / MR | Member | No | Replies with the current-context index or Chinese details for one command |
| `/review [options]` | MR | Member | Yes `SLASH_REVIEW` | Re-review |
| `/fix [options] <request>` | MR | Developer+ | Yes `MR_FIX_PLAN` (`SLASH_FIX` with `--no-plan`) | Generate a fix plan, or fix directly |
| `/batch [options]` + list | MR | Developer+ | Yes `MR_FIX_PLAN` (`SLASH_BATCH` with `--no-plan`) | Multiple fix items |
| `/ci-rebase [options]` | MR | Developer+ | Yes `CI_REBASE` | Rebase the source branch onto the target branch and resolve conflicts; no approval needed |
| `/ci-commits [options] [instruction]` | MR | Developer+ | Yes `CI_COMMITS` | Reorganize MR commits into clean atomic commits with clear messages, preserving the final tree, and force-push |
| `/plan status` | Issue / MR | Member | No | Replies with the current plan status and links |
| `/plan --agent addon-agy [focus]` | Issue | Member | Yes `ISSUE_ASSIGNED_PLAN` | Create a read-only first plan with a Google account. View or archive it. |
| `/plan revise <feedback>` | Issue / MR | Member | Yes `ISSUE_PLAN_REVISED` / `MR_FIX_PLAN_REVISED` | Generate or revise a plan |
| `/plan approve` | Issue / MR | Developer+ | Yes `ISSUE_PLAN_APPROVED_IMPLEMENTATION` / `MR_FIX_PLAN_APPROVED_IMPLEMENTATION` | Approve the latest plan and implement it |
| `/session open [--agent x]` | MR | Substrate requires write authorization and Developer+ | Docker creates `SESSION_OPEN` | Open the [interactive session](session.md) and post its link. |
| `/session url` | MR | Substrate requires the session owner, write authorization, Developer+ and signed webhooks | No | Re-post the current terminal link. |
| `/session close` | MR | Substrate requires the session owner, write authorization, Developer+ and signed webhooks | No | Close the session. |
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

Selects which agent to use for this task. Available on `/review`, `/fix`, `/batch`, `/ci-rebase`, `/ci-commits`, `/ask`, and `/session open`.

- Must be written in the **options area**: after the command name and before the body, in any order relative to other `--` options; `/session` allows the action word (`open`) to come first.
- An `--agent` appearing in the body is not recognized — for example `/fix fix the --agent claude example in the docs` treats the whole sentence as the request.
- A bare `--` ends the options area.
- For Issue plans, use `/plan --agent codex revise <requirements>` to select Codex. A revision keeps the original plan's agent. `/plan approve` always uses that agent.
- On an open Issue with no plan or pending planning task, `/plan --agent addon-agy` selects AGY for that request without changing project defaults.
- In an MR with an active session, `/ask` and legacy Docker `/session open` reuse its agent and reject a different explicit choice.
- Ordinary new tasks and Docker sessions that need an agent selection use the configured preference in the order `project > group > system`.

### `--no-inherit-context`

Use with `/fix`, `/batch`, `/ci-rebase`, `/ci-commits`, or `/plan revise`. It also works with `/plan approve` when retrying a failed Issue or MR implementation. The first approval needs no option. By default a subsequent task inherits the agent context of the previous task on the same MR / Issue (Codex can resume sessions natively); this option makes the task start from scratch.

To clear it once and stop inheriting from then on: `/clear-context` (everything) or `/clear-context fix` (only the plan / fix context, leaving reviews alone).

## Command by command

### `/review`

To ignore a finding, resolve the thread individually or in bulk. No reply is required. Automatic reviews and `/review` use the current GitLab discussion to distinguish a named human resolver from the configured bot, explicitly flagged automation or an unknown resolver. A reply declining the finding also counts. Changing the title or moving the line does not make the same risk new. Reopened discussions, regressions and distinct risks can be assessed again. Deleted or omitted threads cannot be reconstructed from a bulk event.

Write `/fix address A, defer B` in an MR comment or a reply to the original finding. Later automatic reviews and `/review` omit B and the direct consequences of that choice from new comments and summaries. Writing `/fix address A first` only sets the order. Reopening a thread alone does not revoke an explicit decision.

The reviewer checks the current public comments on this MR and the author's current Developer or higher access to the project. A decision still counts if the fix never started or failed. The author can withdraw it in the original thread or a new MR comment. Edits replace the old wording and deleted comments no longer count. The reviewer never executes a command from the discussion.

MR reviews read up to ten pages each of comments and discussion threads. Verified `/fix` notes, their original findings and later replies take priority within the context budget, followed by recent comments. Replies in resolved threads are eligible. The context indicates when more pages remain. Decisions that exceed the budget or cannot be verified may be missed.

A recent reply brings its original comment forward within the same budget. If that comment is excluded or too large, the thread is marked incomplete. Comments without a known thread stay separate.

For projects and agents explicitly configured for native Substrate review, a new assignment or review command requires a verified MR commit. If the commit is missing or the execution context is unsupported, the task fails before starting a Docker workspace.

When the selected agent is Codex, `/review --agent codex` uses the same commit verification as `/review`. The same applies to `/review --agent claude` when Claude is selected and enabled for native review. Choosing an agent alone does not override the model or credential.

A first native `/review` also establishes the MR generation for review views, even when no reviewer was assigned before the command.

For intake-only checkouts, a Git object above 64 MiB or an estimated checkout above 256 MiB stops source delivery. Multiple paths to the same file each count toward the checkout size. See [bounded transfer limits](../development/substrate-review-containers.md#bounded-source-preparation-opt-in).

After a successful stateless Codex review, Substrate can keep the Actor identity suspended for up to an hour. A new commit on the same MR can reuse it when the requester, credential and template still match. Each run starts with a clean checkout, a new manager key and its own authorization. This does not reset a private terminal session or restore the previous review workspace.

When the Substrate indexer cannot verify all callers, the task log shows which stage failed. For example, an archived project containing Vue components receives a full review because the isolated indexer cannot resolve Vue callers.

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
- On Substrate, only Codex reviews using a Playwright template include browser commands. Installing a skill package alone does not attach a browser. The review prompt includes the exact preview origin permitted by the template. Local previews must use its loopback address and port.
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
- On Docker, the container uses the task's `GITLAB_TOKEN` as `Authorization: Bearer` for GitLab API calls during an approved implementation, a direct fix or a rebase. The user needs write access to the MR source project.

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

Native Substrate retries accept the previous task's text context and verify the source and target commits pinned by the new request. They do not resume a previous native session.

On deployments using the native Substrate rebase manager, use a same-project MR with a linear source history. A dedicated Git process rebases against the pinned target. The server uses your GitLab authorization to update the source only if both branches still match. If Git encounters conflicts, Codex reproduces the rebase in a separate checkout and proposes replacements for the conflicting text. The Git process checks each original commit, file, blob and conflict before accepting replacements. A merge commit in the source-only history, an unresolved or ambiguous conflict, or a moved branch stops publication. Resolve remaining conflicts on your branch before retrying.

### `/ci-commits`

Add a new comment to an open MR. Start the first line with the command. Check that the source branch permits history rewrites.

```text
/ci-commits
/ci-commits Split the implementation and tests into two commits
/ci-commits --rebase --no-inherit-context
```

By default, preserve the original merge base and the final file tree. Only `--rebase` brings in upstream changes. Both Docker and Substrate prepare local commits. The Worker verifies the candidate, records its commit and tree, then uses the original user's GitLab authorization to push with a lease on the source branch. Docker can target a writable fork. Native Substrate requires rebase support, a same-project source branch and Codex authorization.

If the agent exits successfully with the original source commit, the task retries local work up to twice with the original grouping instructions. An explicit refusal, changed branch or lost authorization stops the rewrite.

After an interruption during publication, the Worker checks the original task, authorization, MR, branch and exact remote commit before completing the task and updating its existing status note. It never pushes a recorded candidate again. If the project, branch or commit changed, inspect the current MR and send a new `/ci-commits` comment to start a new rewrite.

If no task appears, check the GitLab comment webhook delivery, response and note ID. Verify membership, bot assignment and source branch access. Use `/ci-commits --help` to check the command path without rewriting history. If the remote branch moved, inspect its current head before retrying.

### `/plan`

When an agent declines to submit changes for an approved MR or Issue plan, a compatible Substrate deployment shows any reported reason category in the task log. For example, a required check may have failed or been unavailable. Older Managers may report only the failure stage.

Use `/plan revise <requirements>` for the first plan on a new Issue. To select Codex, put `--agent codex` before `revise`. After `revise`, the same words become feedback. Later revisions use the saved plan or, when no plan exists, the context of a previous Issue task. Native Substrate verifies the source before using it as text. Use `/plan revise --no-inherit-context <requirements>` to start without that history.

For a read-only AGY analysis, comment `/plan --agent addon-agy Trace how export fields are generated and suggest verification steps` on a new Issue. Bind a verified interactive Google credential first. The project must support planning on Docker or native Substrate. Check the result with `/plan status`. You can view and archive the plan. Revision, approval and pushing changes are unavailable. Retry a failed task from the console.

```text
/plan status
/plan revise goal: switch pagination to the server; constraint: don't change API paths
/plan approve
/plan approve --no-inherit-context
```

For approved Docker Issue implementations with Playwright enabled, sign in with GitLab to open the read-only live browser in the task detail. The usual task permissions apply to recordings.
Docker supports a bound native ChatGPT OAuth credential when the deployment allows direct model access. See [the browser deployment requirements](../operations/browser-preview).

On an **Issue** it manages the Issue implementation plan; on an **MR** it manages the fix plan produced by `/fix` / `/batch`.

For an approved MR plan on Substrate, CI Agent checks the live source branch against the approved commit before dispatch and again before publishing. If the branch moved, request a new plan for the latest commit. The isolated agent verifies its local checkout against the supplied commit and leaves publishing to CI Agent.

- `status` (the default action): replies with the plan hash, approval state, head SHA, Plannotator link, archive link, and the implementation task id. The review link opens the Plannotator page where you can select text and annotate; if the annotation process of a pending plan has exited, opening the link restores it from the saved plan. The archive link shows the status, history, and plan source. If the MR head commit changed, it tells you the old plan is void.
- `revise`: generate or revise; it also creates a plan when there is none. With no feedback, the agent redoes it from the current context. It is deferred while a plan task is running. When an Issue has a saved prior plan, the revision verifies that the artifact belongs to the same Issue and matches its pinned hash before using its Markdown. The revision stops if the source is unavailable or fails verification. Docker can still resume a compatible native session.
- `approve`: approves the **latest approvable plan on the current head commit** and queues the implementation. After a successful Issue plan implementation it opens a Draft MR; an MR fix plan implementation pushes to the source branch. It replies with the reason and does nothing when:
  - there is no approvable plan, or the MR head commit changed (the old plan is void; run `/fix` or `/plan revise` again);
  - the Plannotator annotation link is still being generated;
  - the plan has already been approved;
  - the current head commit was already implemented directly via `--no-plan`;
  - a plan, implementation or write task is already running on the MR (deferred).
- After a failed or cancelled MR implementation, open the approved plan from the GitLab status note or task details. The archive links to the current implementation. The version code on older tasks keeps pointing to the approved text they used.
- To keep the approver and approval comment, rerun the current implementation in the console. **Resume work** starts a new session with verified staged, unstaged, deleted and untracked project files. Choose **Start over** to use the approved commit. A confirmed missing workspace also starts over. The console shows who requested the retry and how it started.
- An interrupted task can restart automatically once after the original process stops. A running process is observed. Unknown ownership, a changed source branch, a revoked grant or an unconfirmed push prevents a new implementation. A manual cancellation never triggers automatic recovery.
- For approved MR fixes, Docker makes a local commit and Substrate exports a candidate. The server checks the original approval and publishes to the MR source branch. Once publication starts, CI Agent checks the remote result before any further action. Use **Retry preview** if only verification failed.
- Clicking feedback / approve on the Plannotator page or the Dev Agent archive page goes through the same flow, except that the action is written back to a GitLab comment before it is executed.

### `/session`

```text
/session open
/session open --agent claude
/session url
/session close
```

See [Interactive sessions](session.md) for details. Key points: when OAuth is enabled, `open` posts a link and the process starts on first connect. In open-mode Docker without OAuth, `open` starts the process and publishes attach details containing the session token. In either case, the MR must have completed at least one task, otherwise you get "no recoverable context"; `url` (the default action) merely re-posts the link; `close` ends a Docker session and deletes its container. On Docker and Substrate, only the task terminal owner can close it from the Terminal tab or with a signed webhook command. With a session already open, `open` reuses it, and an `--agent` that differs from the session is rejected.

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
2. Open **项目 → 管理项目与群组**, select the project or group, then choose a skill for each review, fix or plan slot.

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

Both backends use `MR_FIX_PLAN` for eligible review follow-ups and pipeline failures. The follow-up records the reply author. Automatic pipeline planning uses system credentials. Check the discussion or failed job and the MR source commit before approval.

On the primary Substrate project, enable `allowMrFixPlan` with Codex OAuth for planning and configure `approvedMrImplementation` separately for implementation. After approval, the Worker checks the candidate and publishes to the same project's source branch using the approver's GitLab authorization. On Docker, the container pushes the approved fix.

Duplicate tasks with the same MR, the same trigger type, and the same head commit are deduplicated.

On an ordinary MR where the bot is only a Reviewer, discussion replies and ordinary comments start **no** task: use `/fix` to change code and `/review` to review again.

If a claimed task hits a database write conflict while recording its start, before any workspace is prepared or agent started, the service retries it after about a second, up to three times; a fourth conflict fails the task. A cancellation or another worker taking over stops the old worker from requeueing it. This retry never reruns an agent that has already started.
