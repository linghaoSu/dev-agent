# Interactive Sessions (Users)

Open the **Terminal** tab on a completed MR task or comment `/session open` on the MR to connect to an agent. This page explains how to connect, who can connect, and what you can change inside a session. For command options see [Command reference](commands.md#session).

Claude Code interactive sessions use the normal permission prompts. The selected model is available after the workspace setup.

## Opening a session

Comment `/session open` on a Merge Request. With GitLab OAuth enabled, the bot creates a protected WebTTY link. It does not start the process immediately or publish a shareable CLI token in the comment. An open-mode Docker deployment without OAuth starts the process during `/session open` and posts token-bearing WebTTY and CLI details. Anyone with the token can attach until the session expires or closes, so keep those details private.

With GitLab OAuth, select **Terminal → Open session** on a completed MR task.
You need write authorization and at least Developer access. Docker requires the
same open MR, commit and retained workspace. Substrate requires a completed
review with sessions enabled. If the MR has changed, run a new review first.

The session belongs to the account that opened it. Choose **Reconnect** to
resume the same process, or **Close session** to end it. Reopening creates a
new session. Terminal output stays out of the shared task log. A signed
`/session open` or `/session url` from the owner can retrieve the existing
link, and a signed `/session close` can end the session.

A project enabled only for additional native MR reviews has no interactive access to those review tasks. Its Terminal tab shows that access is unavailable. A separate Runner session opened from an MR cannot attach to that review.

An administrator can separately enable an isolated terminal for completed Codex MR reviews in an additional project. This terminal opens the reviewed commit with history limited to the MR diff base. It has no GitLab remote. If access is revoked or the MR changes before checkout, reopen from a current review after confirming access.

On first attach, Codex may ask whether you trust the checked-out repository.
Select **Trust and continue** only if you trust that repository. The server
counts idle time even at this prompt once it confirms that no turn or subagent is running.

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

Docker checks the selected executable inside the actual container. If it is missing, configure the corresponding [agent add-on](../operations/agent-addons.md) or an executable available in that image, then open a new session. When OAuth delays startup until first connection, the GitLab comment supplies a link to start the session and WebTTY reports the missing executable.

For a separate Docker session created by an MR comment, visitors first log in through the GitLab OAuth "Session / write operations" tier. The first user to attach is atomically bound as the session's actual user; the same user can reconnect, and other users are rejected. A session does not require the actual user to be the comment author, but every operation can be attributed to the actually logged-in user.

When a connection drops, the Terminal tab refreshes the session status. Reconnect manually if the session is still open. An expired session shows as closed.

## Credential and container isolation

A Docker terminal opened with a session link can reuse a retained container only if its credential label matches the selected agent credential. For an older container without a credential label, Dev Agent opens a temporary container on the existing workspace. The workspace files remain available.

For Docker with OAuth, an isolated temporary runner container is started only on first attach; it does not reuse the retained container that holds the background bot token. The container receives only the current user's OAuth access token, the GitLab host, and the Git author/committer identity:

- the token is passed in via an env-file on an extra Docker file descriptor, and never appears in the Docker argv, logs, Git remote, or workspace;
- a temporary `GIT_ASKPASS` inside the container reads the token from the environment;
- bot credentials such as `GITLAB_FE_PR_TOKEN` do not exist in the session environment;
- the container and the askpass are deleted together when the session closes.

A session lasts at most two hours. If your GitLab authorization expires, sign in again before opening a new session.

The two-hour window starts when you open the session, and reconnecting does not extend it.

When a session reaches its own deadline, the task audit records the expiry with the original session ID, opening time, and deadline. Manual closure and earlier credential expiry follow their existing close paths.

## Web, CLI, and iTerm

To only follow a task's log without a writable Session, use [command-line watching](cli-watch.md).

With OAuth enabled, the browser WebTTY connects to `/api/tasks/:id/session` using an HttpOnly OAuth cookie. A logged-in user can call `POST /api/tasks/:id/session/token` to generate a one-time CLI attach token valid for five minutes. Generating a new token invalidates the previous one. The server consumes the token as soon as it verifies that the token is valid, before checking the user and project access and attaching to the terminal. If attachment fails and the session is still open, generate a new CLI/iTerm token from the task’s Terminal tab and use the new command. iTerm uses the same one-time CLI command and needs no PAT.

The standalone Docker terminal uses 120 columns and 40 rows. Scroll back to read history or return to the cursor to follow the output.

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

`/session url` re-publishes the current OAuth WebTTY link. `/session close` terminates the process and closes a Docker session. A Docker session opened from task details requires the owner’s signed command.

For a Substrate session, only the GitLab account that opened it can see its status, open its WebTTY link or close it. The owner can use `/session url` and `/session close` on deployments with signed GitLab webhooks, with GitLab write authorization and at least Developer project access. Turning off the Substrate rollout prevents new openings. Existing owners can still retrieve their link and close their session.

On the console Terminal tab, the toolbar first shows that the connection is opening. Once connected, it shows that session verification and terminal preparation are still in progress. If preparation takes longer, keep waiting or try reconnecting to the same session. The terminal accepts input once ready and discards keys pressed during preparation. Older Docker servers fall back to the direct stream and accept input once connected.

The standalone terminal page linked from an MR reply shows preparation after the WebSocket connects and enables input once the session is ready. If startup fails, check the task's run log and session status. If a console session ends or access is revoked, refresh the task to check its status and reopen the session if needed.

When Docker starts a new terminal container, RTK and CodeGraph initialize without requiring keyboard input. The terminal still displays warnings when a tool fails and errors when startup is blocked.

Scrolling ordinary history in the web terminal moves only the local view. Inside an agent's full-screen interface, the wheel sends at most one navigation command per 50 ms, so scrolling stops when the gesture stops and a large wheel event does not expand into many arrow keys. Ctrl, Shift, and horizontal gestures stay with the browser. Keyboard arrows, paste, and mouse clicks keep their order. The CLI sends terminal input as unchanged bytes, so legacy mouse coordinates and Chinese input split across frames are not rewritten.

While task detail follows the cursor in a fixed-size terminal, it keeps more recent output in view above the cursor after an answer completes. Scrolling back through history preserves your reading position.

The task detail terminal requests size synchronization for signed-in Docker sessions. Images that include the Runner PTY helper confirm the new size before input resumes. Older images keep a fixed-size terminal, and the standalone terminal link also uses a fixed size.

In task detail, the Terminal tab shows session status and expiration above the action buttons. Choose **重新连接** to reconnect to the existing session. Public questions can no longer reference a terminal turn. Regular MR `/ask` remains available.

## Write boundaries

New, explicit requests within a session can authorize modifications, Conventional Commits, and ordinary pushes under the current MR rules. Before pushing, it must confirm the remote source branch has not moved; force pushes and writes to the target branch or protected branches are forbidden. The MR description, historical comments, and `/ask` only provide context and grant no write permission.
