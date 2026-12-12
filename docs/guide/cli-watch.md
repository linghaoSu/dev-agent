# Watching and taking over tasks from the command line

The standalone `ci-agent` command shows a task's execution log in your local terminal:

- `attach`: read-only watching; it never reads keyboard input;
- `attach` with a Session token: connects to a writable Session that is already open (see "Connecting to an open Session");
- `connect`: watches, and requests takeover of the original task on your first real input. **Takeover requires a deployment with the AX runtime enabled** (the controlled Codex runtime); without it `connect` only watches — see "Connecting and taking over".

Every command connects to an existing task. None creates a task or a Session, and none pauses the task.

## Installation

Install from the deployment's Dev Agent address:

```sh
SERVER=https://ci-agent.example.com
curl -fsSL "$SERVER/cli/install.sh" | sh -s -- --server "$SERVER"
```

- It installs to `~/.local/bin/ci-agent`; `CI_AGENT_INSTALL_DIR` picks another directory. No sudo, and no Node.js, Go, Docker or kubectl on your machine. If the command is not on PATH, run `~/.local/bin/ci-agent` directly.
- Supported: macOS (Apple silicon and Intel) and Linux (x86_64 and arm64). Other platforms get an explicit error.
- The installer reads the current version from the same server (`/cli/VERSION`), downloads that release, checks it against `SHA256SUMS`, accepts only a single regular file in the archive, confirms the binary's version, and only then replaces the old binary; any failure keeps the old one. `CI_AGENT_INSTALL_VERSION` pins a version the server still serves.
- The checksums come from the same server as the archives: they catch corrupted downloads but do not replace HTTPS. Use an HTTPS address for deployments reachable from outside.

You can also connect to an existing task right after installing:

```sh
curl -fsSL "$SERVER/cli/install.sh" | sh -s -- --server "$SERVER" --attach <task-id>
curl -fsSL "$SERVER/cli/install.sh" | sh -s -- --server "$SERVER" --connect <task-id>
```

`--connect` reads input from your terminal, never from the installer script; without an interactive terminal it only keeps watching.

### Does this deployment offer the CLI?

Web images built by CI include the CLI downloads under `/cli/` (public static files, no login). A web image built from source without running `sh cli/build.sh` first (which needs Go 1.25.0) has none: `$SERVER/cli/VERSION` returns 404 and the installer says the server does not offer the command line. The console does not show CLI install commands yet; use the commands on this page.

An npm package is published separately by the maintainers; this page names none. Follow the release notes when one exists.

## Configuring remotes

Save a server address to omit `--server` later:

```sh
ci-agent remote add test https://ci-agent.example.com
ci-agent remote use test
ci-agent remote list
ci-agent attach <task-id>
ci-agent connect <task-id> --remote test
```

The first remote added becomes current; `--remote <name>` selects another one for a single command, and an explicit `--server` wins. The file is `ci-agent/remotes.json` in your OS user configuration directory (`CI_AGENT_CONFIG` overrides it), mode 0600, and holds addresses only — no tokens, GitLab or model credentials.

## Watching

Copy the task ID from the task details in the console:

```sh
ci-agent attach <task-id> --server https://ci-agent.example.com
```

- **Deployments without GitLab OAuth** (for example a Docker Compose single host on its original configuration): the command reads the task log directly, no pairing.
- **Deployments with GitLab OAuth**: the command first tries to read directly; when the server asks for authentication it prints a verification URL (`Verification URL:`) and an approval code (`Approval code:`) and opens the approval page. Sign in with GitLab, check that the code matches, and click "允许只读观看" (allow read-only watching). The command then keeps showing the task log. If the server has received too many pairing requests in a short time it temporarily refuses new ones; run the command again a little later.

Watching needs Reporter or higher on the project. The grant covers this one task only; GitLab and model credentials stay on the server, and the command keeps the grant in memory, never on disk. When the task finishes, the command drains the remaining log and exits; Ctrl-C leaves at any time without affecting the task.

On a machine without a browser, add `--no-browser` and open the printed URL in a browser signed in to GitLab, checking the code:

```sh
ci-agent attach <task-id> --server https://ci-agent.example.com --no-browser
```

`--once` reads one authorized page and exits, for troubleshooting. Do not paste approval codes, verification URLs or grant details into comments or logs.

### Reconnecting

Pairing must be completed within 5 minutes; a watch grant lasts 15 minutes. After it expires, after a GitLab sign-out or a project permission change, run the command again and pair. Do the same if the pairing outcome is uncertain. Transient read failures are retried up to 4 times.

## Output format

`attach` and `connect` render Codex's JSONL log as readable text by default:

- a command starts with a grey `$ <command>` line followed by its output; a non-zero exit shows `exit N`;
- assistant replies are shown paragraph by paragraph;
- turns are delimited (`── 回合开始 ──`, `── 回合结束 ──`), errors show as `错误：<reason>`;
- control-mode changes get their own line: `… 正在申请接管（REQUESTING）`, `▶ 已接管（HUMAN）`, `… 正在交还（RETURNING）`, `◀ 已交还，恢复自动执行（AUTO）` (only seen in the takeover flow on deployments with the AX runtime);
- token-usage records are hidden; other platform lines carry prefixes such as `[system]`, `[gitlab]`, `[stderr]`; non-JSON output is shown unchanged.

Color is used only when stdout is a terminal; `NO_COLOR` or redirecting to a file disables it. Control characters in log content are always escaped, so the log cannot change your terminal's state.

For troubleshooting, `--raw` prints the server's original log lines:

```sh
ci-agent attach <task-id> --raw
```

## Connecting to an open Session

Generate a CLI token in the task's Session panel in the console, then copy the "CLI 接入" command. It carries the one-time token in an environment variable:

```sh
CI_AGENT_SESSION_TOKEN='<one-time-token>' ci-agent attach '<task-id>' --url 'wss://ci-agent.example.com/api/tasks/<task-id>/session'
```

- The token is valid for 5 minutes and for one connection; generate a new one when it expires or the connection fails.
- The command-line client sends the token in the WebSocket handshake's `Authorization: Bearer` header, never in the URL; a self-managed reverse proxy must forward that header.
- To keep the token out of shell history, paste it with `read -rs CI_AGENT_SESSION_TOKEN && export CI_AGENT_SESSION_TOKEN` first and run the command without it, or put it in a file only you can read and use `--token-file <file>`.
- The older `--token <token>` form still works, but it leaves the token in process listings and shell history, and the client warns about it.

No input is read or sent before the server confirms Ready; after that the terminal switches to raw mode and keys typed during preparation are discarded. Ctrl-] detaches only your terminal; the Session and its process keep running, and your terminal state is restored. EOF ends input only; output keeps showing.

## Connecting and taking over (requires the AX runtime)

```sh
ci-agent connect <task-id> --server https://ci-agent.example.com
```

`connect` first shows the original task's output, like `attach`. Blank lines, whitespace-only input and EOF never request takeover; the task keeps running automatically.

**Takeover requires a deployment with the AX runtime enabled**: only a deployment that assembles the controlled Codex runtime offers takeover pairing and the control routes. With Docker as the primary backend, takeover is available only for eligible Codex tasks in listed AX rollout projects that were claimed on AX. Without it (the default today), the first real input prints `ci-agent: control pairing unavailable`, that line is not sent, and watching continues; the CLI never starts a new execution instead.

On a deployment with the AX runtime:

- Your first real input prints a separate takeover approval code and opens the browser; check it and click "允许接管当前任务" (allow taking over this task). The task's output stays visible while you approve.
- Requirements: you are the task's original executing user, have Developer or higher on the project and a GitLab OAuth grant with write scope; the task is a Codex task with a usable controlled-runtime binding. A watch grant can never be promoted to control.
- After takeover is confirmed, your text runs in the original task's session and workspace.
- `/return` explicitly hands control back; the task continues automatically in the same session and workspace. Confirmation usually takes about a minute, during which the command shows `等待服务端确认交还…` (`等待服务端确认接管…` while taking over).
- If a takeover is still pending after the automatic turn ended on its own, `/return` can withdraw the original request from the same CLI connection. The CLI prints `Takeover withdrawn. Human input was never sent.` after the server confirms. While a send or interrupt is in doubt, the CLI keeps observing the original operation. If takeover already succeeded, use `/return` to hand control back normally.
- `/detach` or Ctrl-C disconnects the command line only; it neither stops the process nor returns control. Use `/return` before leaving if you have taken control.
- While an operation awaits confirmation, new input is not queued; the command asks you to enter it again afterwards. If a reply is lost, only the original operation is queried; text is never resent automatically. When the control grant expires or is revoked, the command stops waiting with `控制授权已过期或失效，操作未重发；请重新运行 connect 查看结果`; an explicitly rejected operation is reported and its input is not resent.
- Locally the command keeps only connection IDs, operation IDs and content hashes under `ci-agent/control/` in your OS user configuration directory (mode 0600) — never input text or grants.

## Other entry points

The browser WebTTY, the iTerm link and the original Node Session script (`pnpm attach`) work as described in [Interactive sessions](session.md). Watching from the command line opens no Session, does not pause the task and does not change its control mode.
