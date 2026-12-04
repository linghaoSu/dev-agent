# Standalone task connection

The Go 1.25.0 binary has no runtime dependency on Node, Go, Docker or kubectl.
When OAuth is enabled it obtains a task-scoped `task:watch` grant through browser
GitLab authorization. Existing Compose deployments with public read-only logs
connect directly without creating a pairing or user identity.
Grants remain in memory and never appear in command arguments, URLs or files.
That statement applies to browser watch/control grants; the existing Session
protocol uses its generated short-lived attach token as described below.

```sh
ci-agent attach TASK_ID --server https://ci-agent.example.com
```

`attach` without `--token` continuously reads task output. It does not read keyboard input, open an
interactive Session, create a control lease or stop/start the agent. Ctrl-C only
disconnects the watcher. `--no-browser` displays the approval URL without opening
it; `--once` reads one authorized page for diagnostics. Terminal task states exit
after all available pages are drained. Reattach after a blocked task is resumed.

Output control characters are displayed as escapes, so ANSI/OSC output cannot
change terminal state. Log sequence numbers use arbitrary-precision arithmetic;
pagination follows the explicit cursor and `hasMore`, without assuming contiguous
sequence numbers or a fixed page length. Read errors retry at most four times;
uncertain pairing replies require a fresh pairing because approval is single-use.

Build and test with the exact local toolchain (automatic downloads disabled):

```sh
cd cli
GOTOOLCHAIN=local go test ./...
./build.sh
```

Build produces macOS arm64/amd64 and Linux amd64/arm64 packages under ignored
`dist/`. `CI_AGENT_VERSION=0.1.0-COMMIT_SHA ./build.sh` binds the packages to a
safe version of at most 64 characters and writes it to `dist/VERSION` last, so
that file only exists after a complete build. The installer is version
independent (it reads `/cli/VERSION` from the server at install time) and is
also retained at `dist/releases/VERSION/install.sh`; release checksums cover it.
`CI_AGENT_SKIP_TESTS=1` skips the `go test` step (CI runs it in `validate:cli`).
Archives use a standard-library packager with fixed file ownership, permissions,
epoch timestamp and gzip metadata. Rebuilding an unchanged version with the same
fixed toolchain produces identical package and manifest hashes.
The Linux binary needs an actual Linux run before declaring that target verified.
CI web images always include the built CLI assets (`build:web` passes
`REQUIRE_CLI=1`, so a CI image without them fails to build). A source-built
Compose web image also builds without them and needs no Go toolchain; it then has
no `/cli/VERSION`, which is the signal not to offer an install command. To enable
its download endpoint, run `sh cli/build.sh` before building the web image.
The web image serves `dist/` at `/cli/` (`/cli/VERSION`, `/cli/install.sh`,
`/cli/releases/VERSION/…`). Install the server's current release with one command:

```sh
curl -fsSL "$SERVER/cli/install.sh" | sh -s -- --server "$SERVER"
```

Install and immediately watch or connect to an existing task:

```sh
curl -fsSL "$SERVER/cli/install.sh" | sh -s -- --server "$SERVER" --attach TASK_ID
curl -fsSL "$SERVER/cli/install.sh" | sh -s -- --server "$SERVER" --connect TASK_ID
```

The downloaded installer runs directly. It executes only the verified installed
binary with the chosen task id. `connect` reads from `/dev/tty` after installation;
without an interactive terminal it continues watching with no control request.
Neither command creates a new Task or Session.

For an already open writable Session, generate its CLI token in the console.
Pass it through the environment or a file, not as an argument: `--token` still
works but leaves the token in process listings and shell history.

```sh
read -rs CI_AGENT_SESSION_TOKEN && export CI_AGENT_SESSION_TOKEN   # paste, then Enter
ci-agent attach TASK_ID --url wss://ci-agent.example.com/api/tasks/TASK_ID/session
ci-agent attach TASK_ID --server "$SERVER" --token-file ~/.ci-agent-session-token
curl -fsSL "$SERVER/cli/install.sh" | sh -s -- --server "$SERVER" --attach TASK_ID
```

`CI_AGENT_SESSION_TOKEN` applies to a plain `attach` only (never `connect`,
`--once` or `--raw`); the installer hands it to the client through the
environment, not its argument list. The Session WebSocket itself still carries
the token as a URL query parameter, which a server access log can record.

This route connects to the existing Session through `ci-agent-terminal.v1`.
Only its Ready confirmation enables stdin; terminal input queued before Ready is
discarded. Session data is rendered as actual TTY output. On exit, the CLI clears
observed local mouse, alternate-buffer, paste, focus, and display modes, restores
the cursor and raw TTY state, and sends no repair sequences to the remote process.
Keyboard protocol stacks and pre-existing local settings remain outside this
recovery scope. Ctrl-] detaches without closing the Session or stopping its
process. EOF ends input only and keeps displaying output. A server without the
readiness protocol is refused before any input; upgrade that deployment or use
its existing Node Session script. Failed or expired connections need a newly
generated token; input is never automatically resent.

When both stdin and stdout are terminals, an AX server with resize support also
confirms the local window dimensions before enabling input and after each window
change. Output continues during confirmation. Older servers and piped input keep
the existing protocol. A lost resize acknowledgment ends the connection without
resending the request; reconnect with a new token.

Save server addresses to avoid repeating `--server`:

```sh
ci-agent remote add test https://ci-agent.example.com
ci-agent remote use test
ci-agent remote list
ci-agent attach TASK_ID
ci-agent connect TASK_ID --remote test
```

The first saved remote becomes current; `remote use` changes it. `--remote` selects
one saved address for a command and an explicit `--server` takes precedence.
Configuration lives in the OS user configuration directory at
`ci-agent/remotes.json`; `CI_AGENT_CONFIG` overrides the file path. The file has
permissions 0600 and contains addresses only, with no credentials or grants.

The npm distribution under [`npm/`](npm/README.md) packages these same independent
Go binaries with a zero-dependency Node launcher. Its preparation, packaging and
actual release checks are separate from the repository's older Node Session CLI.
The Go build pins Gorilla WebSocket and the Go terminal packages; users need no
extra runtime. Third-party notices are embedded and available with `--licenses`.

The installer detects the supported platform (macOS and Linux on arm64 and
x86_64), reads the release version from the same server, verifies `SHA256SUMS`,
checks the binary version and atomically replaces `~/.local/bin/ci-agent`. It
uses no sudo. `CI_AGENT_INSTALL_VERSION` pins a release that server still serves.
`CI_AGENT_INSTALL_DIR` overrides the destination; paths with spaces are supported.
The downloaded archive and manifest use the selected server's transport trust.

To exercise the real built installer and native binary against a loopback test
server (no authorization or model request), run:

```sh
CI_AGENT_TEST_RELEASE_DIR="$PWD/dist/releases/0.1.0" \
  GOTOOLCHAIN=local go test -run TestBuiltReleaseInstaller ./...
```

To watch and provide input to an existing task, use:

```sh
ci-agent connect TASK_ID --server https://ci-agent.example.com
```

Watching and command input run independently. Blank input and EOF do not request
control, so automatic execution continues and output remains visible. The first
nonblank line requests a separate `task:control` browser approval. It requires the
original task user, Developer access, write OAuth, and an enabled controlled Codex
runtime. Existing tasks and other agents keep watching when control is unavailable.
Control approval does not create a Session or rerun the task. Only after the
original task's native runtime confirms takeover is the line sent on its thread.

Use `/return` to restore automatic execution on the original task, thread and
workspace. `/detach`, EOF and Ctrl-C do not implicitly return or stop execution;
return explicitly before disconnecting if you have taken control. Uncertain
operation replies are observed by their original id without resending input.
Private local recovery metadata stores connection/operation ids and payload hashes,
never authorization or input text, and opens only on actual command input.

`attach` without `--token` remains the read-only command and never reads stdin. `connect` is a client
entry point; a deployed server must separately enable and verify its controlled
runtime before it can accept task input.
