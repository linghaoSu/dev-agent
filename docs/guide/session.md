# Interactive Sessions (Users)

::: warning Availability
MR sessions for AX projects require the commenter to sign in to the console. Legacy Docker WebTTY behavior below depends on the deployment.
:::

Commenting `/session open` on an MR gets you a terminal connected to the agent container. This page explains how to connect, who can connect, and what you can change inside a session. For command options see [Command reference](commands.md#session).

Claude Code interactive sessions use the normal permission prompts. The selected model is available after the workspace setup.

## Opening a session

Comment `/session open` on a Merge Request. With GitLab OAuth enabled, the bot creates a protected WebTTY link. It does not start the process immediately or publish a shareable CLI token in the comment. An open-mode Docker deployment without OAuth starts the process during `/session open` and posts token-bearing WebTTY and CLI details. Anyone with the token can attach until the session expires or closes, so keep those details private.

In the task detail terminal, your current GitLab login connects sessions. For a
project with Substrate sessions enabled, opening Terminal from a completed
review and commenting `/session open` on that MR open the same session. Both
actions require GitLab Developer access, and only the session owner may attach.

On first attach, Codex may ask whether you trust the checked-out repository.
Select **Trust and continue** only if you trust that repository. The server
starts counting idle time after Codex finishes setup and it can confirm that the
main turn and all subagents are idle.

When a Substrate session has no active agent turn or subagents and the server
has accepted no PTY input for 15 minutes, the task terminal and the standalone
WebTTY linked from the MR show a five-minute countdown. The CLI prints the
server warning. Accepted terminal input clears the warning, including automatic
replies to terminal capability or cursor-position queries. Resize requests and
heartbeats do not reset the timer. A reconnect uses the same deadline.
If all terminals disconnect during the countdown, the Actor can release its
worker after saving the workspace and Codex thread. Reconnecting before the
deadline resumes that same Actor. Once the countdown expires, the session
closes even when no browser is connected.

If the server loses contact before the Actor actually suspends, it verifies
the same running Actor and Codex instance before resuming idle checks. It
starts a fresh 15-minute idle period after the gap. Reconnecting takes priority
over this background observer. A confirmed suspension keeps its original deadline.

Attachments without resize share that countdown, and a second resizing
attachment takes over terminal geometry from the first.

Docker checks the selected executable inside the actual container. AX checks for the selected Claude Code executable inside the session sandbox before starting it. If it is missing, configure the corresponding [agent add-on](../operations/agent-addons.md) or an executable available in that image, then open a new session. When OAuth delays startup until first connection, the GitLab comment supplies a link to start the session and WebTTY reports the missing executable.

On AX, sign in to the console with the same GitLab account you use to comment and hold Developer access or higher on the project. `/session open` posts a terminal link without a token in the MR comments for the latest resumable task at the current commit. Connecting requires signing in to GitLab as the session owner. If the deployment configures a webhook secret, the signed-in owner can retrieve the terminal link with `/session url`. The owner can close the session in the console while they have Developer access or higher.

For Docker sessions with OAuth, visitors first log in through the GitLab OAuth "Session / write operations" tier. The first user to attach is atomically bound as the session's actual user; the same user can reconnect, and other users are rejected. A session does not require the actual user to be the comment author, but every operation can be attributed to the actually logged-in user.

## Credential and container isolation

A Docker terminal opened with a session link can reuse a retained container only if its credential label matches the selected agent credential. For an older container without a credential label, Dev Agent opens a temporary container on the existing workspace. The workspace files remain available.

For Docker with OAuth, an isolated temporary runner container is started only on first attach; it does not reuse the retained container that holds the background bot token. The container receives only the current user's OAuth access token, the GitLab host, and the Git author/committer identity:

- the token is passed in via an env-file on an extra Docker file descriptor, and never appears in the Docker argv, logs, Git remote, or workspace;
- a temporary `GIT_ASKPASS` inside the container reads the token from the environment;
- bot credentials such as `GITLAB_FE_PR_TOKEN` do not exist in the session environment;
- the container and the askpass are deleted together when the session closes.

When a connection drops, the Terminal tab refreshes the session status. Reconnect manually if the session is still open. An expired session shows as closed.

A session lasts at most two hours. An AX session using a session-scoped Copilot or custom model gateway can keep its process when the same GitLab account refreshes OAuth and retains Developer access. Other signed-in sessions terminate when the original OAuth access token expires. After signing in again, use `/session open` to create a new session.

The two-hour window starts when you open the session, and reconnecting does not extend it.

When a session reaches its own deadline, the task audit records the expiry with the original session ID, opening time, and deadline. Manual closure and earlier credential expiry follow their existing close paths.

## Web, CLI, and iTerm

To only follow a task's log without a writable Session, use [command-line watching](cli-watch.md).

With OAuth enabled, the browser WebTTY connects to `/api/tasks/:id/session` using an HttpOnly OAuth cookie. A logged-in user can call `POST /api/tasks/:id/session/token` to generate a one-time CLI attach token valid for five minutes. Generating a new token invalidates the previous one. The server consumes the token as soon as it verifies that the token is valid, before checking the user and project access and attaching to the terminal. If attachment fails and the session is still open, generate a new CLI/iTerm token from the task’s Terminal tab and use the new command. iTerm uses the same one-time CLI command and needs no PAT.

The standalone Docker terminal uses the remote terminal’s 120 columns and 40 rows. An AX link opens at the current session’s last confirmed remote size, or uses the remote default of 120 columns and 40 rows when no size has been confirmed. Fixed-size terminals scroll in smaller windows, preserve your position when you scroll away or read history, and resume following the cursor when you scroll back to it or type.

After you generate a token on the Terminal tab, the CLI command has a Copy button that copies the exact command; when the browser refuses clipboard access it falls back to another copy method, and asks you to copy by hand if that also fails.

The CLI command shown in the console, the MR comment and the iTerm link carries the token in the `CI_AGENT_SESSION_TOKEN` environment variable instead of a `--token` argument, so the token does not appear in the CLI process's arguments (process listings):

```bash
CI_AGENT_SESSION_TOKEN='<one-time-token>' ci-agent attach '<task-id>' --url 'wss://robot.example.com/api/tasks/<task-id>/session'
```

The repository CLI works the same way:

```bash
CI_AGENT_SESSION_TOKEN='<one-time-token>' pnpm attach <task-id> --url wss://robot.example.com/api/tasks/<task-id>/session
```

The CLI sends the token in the WebSocket handshake's `Authorization: Bearer` header, never in the URL; a self-managed reverse proxy must forward that header. The older `--token <one-time-token>` form still works (it wins when both are given), so previously copied commands keep connecting. The whole command line still goes into shell history; to keep the token out of it, paste it with `read -rs CI_AGENT_SESSION_TOKEN && export CI_AGENT_SESSION_TOKEN` first and then run the command without it.

`/session url` re-publishes the current OAuth WebTTY link. On AX this command requires a webhook secret. `/session close` terminates the process and closes a Docker session. To close an AX session, use the task’s Terminal tab as the session owner with current Developer access or higher.

For a Substrate session, only the GitLab account that opened it can see its status, open its WebTTY link or close it. The owner can use `/session url` and `/session close` on deployments with signed GitLab webhooks, with GitLab write authorization and at least Developer project access. Turning off the Substrate rollout prevents new openings. Existing owners can still retrieve their link and close their session.

AX may still be clearing remote resources after the session shows as closed. In the Terminal tab, refresh the session status to check whether cleanup has finished. The owner can also retry confirmation of the close. The task can reopen a session once cleanup is confirmed.

On the console Terminal tab, the toolbar first shows that the connection is opening. Once connected, it shows that session verification and terminal preparation are still in progress. If preparation takes longer, keep waiting or try reconnecting to the same session. The terminal accepts input once ready and discards keys pressed during preparation. Older Docker servers fall back to the direct stream and accept input once connected.

The standalone terminal page linked from an MR reply shows preparation after the WebSocket connects and enables input once the session is ready. If startup fails, check the task's run log and session status. If a console session ends or access is revoked, refresh the task to check its status and reopen the session if needed.

When Docker starts a new terminal container, RTK and CodeGraph initialize without requiring keyboard input. The terminal still displays warnings when a tool fails and errors when startup is blocked.

Scrolling ordinary history in the web terminal moves only the local view. Inside an agent's full-screen interface, the wheel sends at most one navigation command per 50 ms, so scrolling stops when the gesture stops and a large wheel event does not expand into many arrow keys. Ctrl, Shift, and horizontal gestures stay with the browser. Keyboard arrows, paste, and mouse clicks keep their order. The CLI sends terminal input as unchanged bytes, so legacy mouse coordinates and Chinese input split across frames are not rewritten.

While task detail follows the cursor in a fixed-size terminal, it keeps more recent output in view above the cursor after an answer completes. Scrolling back through history preserves your reading position.

The task detail terminal requests size synchronization for signed-in Docker sessions. Images that include the Runner PTY helper confirm the new size before input resumes. Older images keep a fixed-size terminal, and the standalone terminal link also uses a fixed size.

When your signed-in Docker Codex terminal offers **选取轮次用于 MR /ask**, finish the turn and select it before starting another one. Review the input and answer shown in the preview, type your question, and choose **确认公开使用轮次** to approve using that turn in an MR reply. When **复制 MR 评论** appears, copy the command and paste it into a comment on the same MR. Keep the session open while the bot prepares its reply. If you reconnect before copying, select and confirm the turn again.

Projects routed to Docker can continue using selected-turn replies while other projects use a controlled AX rollout.

## Console sessions on AX deployments

Available when GitLab OAuth is enabled and the deployment sets `RUNNER_BACKEND=ax` or an AX rollout list (`RUNNER_AX_PROJECTS`); on any other deployment both endpoints below always return 503 with reason `oauth_ax_required`. Under the rollout only a task that ran on AX can get such a session; a task that ran on Docker returns 409 `task_not_resumable`.

On AX a Session runs in a remote sandbox and continues from the task's confirmed execution (a verified Codex history is resumed).

If you request control of an active AX Codex task, the workspace stays with the task while its subagents or tools may still write to it. You can follow the task output while you wait. When no takeover is pending, AX can report the automatic turn's result after confirming that its original execution stopped, even if Codex could not confirm delivery of a subagent message.

For Git over HTTPS in a signed-in AX session, fetch, pull, and push to the task repository or its recorded source fork use your current GitLab credential. Your session must still be open and you must still have Developer access or higher. Git reports an authorization failure if the credential cannot be renewed or your access is withdrawn.

When a signed-in AX Codex terminal offers **选取轮次用于 MR /ask**, finish the turn you want to use and select it before starting another turn. Enter your question, confirm public use of that turn, then paste and send the copied command as a comment on the same MR. Keep the original terminal open while it uses the selected turn’s question and answer to prepare a public reply.

On either backend, if the browser cannot write to the clipboard, select the command in **MR /ask 评论命令** and copy it manually.

On the task's Terminal tab in the console, a finished task with a confirmed AX execution shows an "open session" button. Once open, the terminal connects with your current GitLab login, with no token to paste; the button becomes "close session", and a closed session can be reopened. Close is disabled when the session belongs to another user. When remote cleanup after a close is not yet confirmed, the page says so and offers to retry the close or refresh the session state; after an uncertain result the page never replays an action by itself, so refresh the state before acting again.

When the console terminal supports size synchronization, it shows "syncing terminal size" after connecting and enables input after the remote side confirms. When no resize is awaiting confirmation, a fixed-size connection uses the last confirmed remote size, or 120 columns by 40 rows if none is saved. On AX, when you sign in with GitLab in a browser and the first probe verifies that the native process has no controlling terminal, the server rechecks session ownership and the input state, then continues directly at a fixed size. Reconnecting does not replay a resize whose result is still uncertain.

If the AX console terminal fails before it is ready and offers **Reconnect at a fixed size**, use it to reconnect to the current session with the same GitLab login. The terminal uses the last confirmed remote size, or 120 columns by 40 rows if the session has no confirmed size. Input is enabled once the server confirms readiness. If another connection changes the remote size, the fixed-size connection asks you to reconnect.

On first connecting from task details, the browser uses a fixed size if this session has no confirmed remote size. Once the fixed terminal is ready, **Try size synchronization** reconnects to the same session and attempts to negotiate size. Input waits for the remote size acknowledgment. If negotiation fails, you can use **Reconnect at a fixed size**.

The console buttons call these endpoints:

- `POST /api/tasks/:id/session/open`: empty body. Requires Developer or higher on the project. The server re-checks, with your own GitLab identity, that the MR is still open and its branches and head match the task; your existing OPEN Session is reused. Returns `{ "session": { "id", "status", "expiresAt", "gitlabUsername" } }`.
- `POST /api/tasks/:id/session/close`: the body must be `{"sessionId": "<id returned by open>"}`. Closing requires both Session ownership and current Developer access or higher; a sessionId that no longer matches is refused, so a newer Session is never closed by mistake.

A refusal carries a `reason`:

| reason | Status | Meaning |
| --- | --- | --- |
| `oauth_ax_required` | 503 | Neither an AX deployment nor one with an AX rollout list, or OAuth is not enabled |
| `invalid_request` | 400 | The body does not have the format above |
| `merge_request_changed` | 409 | The MR closed or its branches/head changed; refresh the task |
| `gitlab_unavailable` | 503 | The MR could not be re-checked with GitLab; retry later |
| `task_not_resumable` / `task_retiring` | 409 | The task has not finished, has no confirmed AX execution to continue, or its sandbox is being retired |
| `session_busy` | 409 | A previous startup or cleanup is still in progress |
| `session_changed` | 409 | The Session was closed or replaced; refresh the task |
| `session_owned_by_other_user` | 403 | The Session belongs to another GitLab user |
| `cleanup_pending` | 409 | Closed, but sandbox, history archive or credential release is not yet confirmed; cleanup continues in the background |
| `server_draining` | 503 | The server is restarting; reconnect shortly |

A server restart does **not** close AX Sessions: the process stays in its remote sandbox and reconnecting after the restart resumes it; the WebSocket closes with 1012 "Server is restarting; reconnect". Closed or expired AX Sessions are stopped, archived, released and deleted by the server's reconciliation every 30 seconds. Under the rollout list (Docker still the main backend) there is one exception: an AX Session opened but not yet connected to a terminal is closed by the restart (it has no remote process yet); open it again afterwards.

When a Claude Copilot session on AX closes or expires, the server can finish cleanup if it confirms the original process exited, even if the exit result file is missing. You can still view the saved, redacted terminal logs. Any final output that was still unsaved when the process exited may be unavailable.

## Write boundaries

New, explicit requests within a session can authorize modifications, Conventional Commits, and ordinary pushes under the current MR rules. Before pushing, it must confirm the remote source branch has not moved; force pushes and writes to the target branch or protected branches are forbidden. The MR description, historical comments, and `/ask` only provide context and grant no write permission.
