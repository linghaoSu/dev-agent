import type { AgentName } from "@ci-agent/shared";
import type { RunnerPlaywrightPolicy } from "./agent-runner.ts";

// Read the text in the container. It must not appear in Docker arguments or be parsed as shell syntax.
function sessionLaunch(command: string[], agent: AgentName): string[] {
  if (agent === "codex") {
    // The owned peer and direct CLI both accept root overrides immediately after --yolo.
    const at = command.indexOf("--yolo") + 1;
    return [`exec ${shellQuoteArgs(command.slice(0, at))} -c "$instructions" ${shellQuoteArgs(command.slice(at))}`];
  }
  if (agent === "claude") return [`exec ${shellQuoteArgs(command)} --append-system-prompt "$instructions"`];
  if (agent === "opencode") return [
    'CI_AGENT_SESSION_INSTRUCTIONS_FILE="$(mktemp /tmp/ci-agent-instructions.XXXXXXXXXX)"',
    'trap \'rm -f "$CI_AGENT_SESSION_INSTRUCTIONS_FILE"\' EXIT',
    'printf "%s" "$instructions" > "$CI_AGENT_SESSION_INSTRUCTIONS_FILE"',
    'export CI_AGENT_SESSION_INSTRUCTIONS_FILE',
    shellQuoteArgs(command),
  ];
  return [`exec ${shellQuoteArgs(command)}`];
}

export function buildGitLabAuthPreflightRunnerCommand(
  command: string[],
  options: {
    consumePromptStdin: boolean;
    workspace?: string;
    taskId?: string;
    /**
     * Run the CodeGraph preflight (default true). Auth and model probes pass
     * false: they never use the index, and a cold `codegraph init` there used
     * to burn its whole timeout before the real run started it again.
     */
    codegraph?: boolean;
    waitForCodeGraph?: boolean;
    foregroundOwner?: readonly string[];
    commandPrefix?: readonly string[];
    startupMarker?: string;
    instructionsFor?: AgentName;
    checkAgentExecutable?: boolean;
  },
): string[] {
  const taskPidFile = options.taskId ? runnerTaskPidFile(options.taskId) : undefined;
  const cleanupTargets = [
    options.consumePromptStdin ? '"$prompt_file"' : undefined,
    taskPidFile ? '"$task_pid_file"' : undefined,
  ].filter((target): target is string => Boolean(target));
  const promptRedirect = options.consumePromptStdin && !options.foregroundOwner ? ' < "$prompt_file"' : "";
  const ownerArgs = [...(options.foregroundOwner ?? []), ...(options.commandPrefix ?? [])];
  const commandInvocation = shellQuoteArgs([...ownerArgs, ...command]) + promptRedirect;
  const useCodeGraphStartup = options.waitForCodeGraph && !command.some(argument =>
    /^\s*(?:mcp_servers(?:\.|\s*=)|mcp_optional_startup_grace_ms\s*=)/.test(argument));
  const codegraphInvocation = useCodeGraphStartup ? shellQuoteArgs([
    ...ownerArgs, command[0]!, "-c", "mcp_optional_startup_grace_ms=0", "-c", "mcp_servers.codegraph.startup_timeout_sec=5",
    ...command.slice(1),
  ]) + promptRedirect : undefined;
  const launchCommand = options.instructionsFor ? sessionLaunch(command, options.instructionsFor) : [
    ...(codegraphInvocation ? [
      "if [ -r /opt/ci-agent/ax-native-codegraph-config.mjs ] &&",
      `  [ "$(timeout -k 1 5 node /opt/ci-agent/ax-native-codegraph-config.mjs ${shellQuote(command[0]!)})" = codegraph-only ]; then`,
      `  exec ${codegraphInvocation}`,
      "fi",
    ] : []),
    `exec ${commandInvocation}`,
  ];
  const preflightScript = [
    gitLabAuthPreflightScript(),
    ...(options.codegraph === false ? [] : codeGraphPreflightScript(options.workspace)),
  ];
  const script = [
    "set -e",
    ...(options.instructionsFor ? ['instructions="$CI_AGENT_SESSION_INSTRUCTIONS"', "unset CI_AGENT_SESSION_INSTRUCTIONS"] : []),
    // The image WORKDIR is an empty /work. Codex (-C) and opencode (--dir) take
    // the workspace as a flag, Claude Code does not — it works in cwd — so the
    // wrapper enters the workspace for every agent rather than trusting each
    // CLI's own option. The same command is used by Docker and AX.
    ...(options.workspace ? [`cd ${shellQuote(options.workspace)}`] : []),
    ...(options.startupMarker || options.checkAgentExecutable ? [
      `if ! executable="$(command -v ${shellQuote(command[0]!)})" || [ ! -f "$executable" ] || [ ! -x "$executable" ]; then`,
      options.startupMarker
        ? `  echo ${shellQuote(options.startupMarker + "_missing")}; exit 127`
        : "  printf '%s\\n' 'Runner 镜像找不到所选 Agent 的可执行文件。请联系管理员安装对应的 Agent，再重试任务。' >&2; exit 127",
      "fi",
      ...(options.startupMarker ? [`echo ${shellQuote(options.startupMarker + "_found")}`] : []),
    ] : []),
    ...(taskPidFile
      ? [
          `task_pid_file=${shellQuote(taskPidFile)}`,
          'rm -f "$task_pid_file"',
        ]
      : []),
    ...(options.consumePromptStdin
      ? [
          'prompt_file="$(mktemp)"',
        ]
      : []),
    ...(cleanupTargets.length > 0 ? [`trap 'rm -f ${cleanupTargets.join(" ")}' EXIT`] : []),
    ...(options.consumePromptStdin ? ['cat > "$prompt_file"'] : []),
    ...(taskPidFile
      ? taskScopedRunnerScript(launchCommand, cleanupTargets, preflightScript)
      : [
          ...preflightScript,
          ...(options.foregroundOwner ? ['exec < "$prompt_file"', 'rm -f "$prompt_file"'] : []),
          ...launchCommand,
        ]),
  ].join("\n");

  return ["sh", "-lc", script];
}

function taskScopedRunnerScript(
  launchCommand: string[],
  cleanupTargets: string[],
  preflightScript: string[],
): string[] {
  const cleanupCommand = cleanupTargets.length > 0 ? `rm -f ${cleanupTargets.join(" ")}` : "true";
  return [
    'runner_pid=""',
    "cleanup_task() {",
    '  status="$?"',
    '  if [ -n "${runner_pid:-}" ]; then',
    '    kill -TERM "$runner_pid" 2>/dev/null || true',
    "  fi",
    `  ${cleanupCommand}`,
    '  exit "$status"',
    "}",
    "forward_task_signal() {",
    '  signal="$1"',
    '  if [ -n "${runner_pid:-}" ]; then',
    '    kill "-$signal" "$runner_pid" 2>/dev/null || true',
    "  fi",
    "}",
    "trap cleanup_task EXIT",
    "trap 'forward_task_signal TERM' TERM",
    "trap 'forward_task_signal INT' INT",
    "run_task() {",
    ...preflightScript,
    ...launchCommand,
    "}",
    "run_task &",
    'runner_pid="$!"',
    'printf "%s\\n" "$runner_pid" > "$task_pid_file"',
    "set +e",
    'wait "$runner_pid"',
    'exit_code="$?"',
    "set -e",
    'runner_pid=""',
    cleanupCommand,
    'exit "$exit_code"',
  ];
}

export function buildInteractiveRunnerCommand(
  command: string[],
  workspace?: string,
  startupMarker?: string,
  options?: { reportChildExit?: boolean; codegraph?: boolean; instructionsFor?: AgentName },
): string[] {
  const script = buildInteractiveTerminalScript(command, workspace, startupMarker, options?.codegraph, options?.instructionsFor);
  const flags = options?.reportChildExit ? "-qe" : "-q";
  return ["sh", "-lc", `script ${flags} /dev/null -c ${shellQuoteArgs([script])}`];
}

export function buildInteractiveTerminalScript(command: string[], workspace?: string, startupMarker?: string, codegraph = true, instructionsFor?: AgentName): string {
  const [, , preflightScript] = buildGitLabAuthPreflightRunnerCommand(command, {
    consumePromptStdin: false, codegraph, instructionsFor,
    ...(workspace ? { workspace } : {}),
    ...(startupMarker ? { startupMarker } : {}),
  });
  if (!preflightScript) {
    throw new Error("Failed to build interactive session runner command");
  }
  return interactiveTerminalScript(preflightScript);
}

function interactiveTerminalScript(commandScript: string): string {
  return [
    'term="${TERM:-xterm-256color}"',
    'columns="${COLUMNS:-120}"',
    'lines="${LINES:-40}"',
    'case "$columns" in ""|*[!0-9]*) columns=120 ;; esac',
    'case "$lines" in ""|*[!0-9]*) lines=40 ;; esac',
    'if [ "$columns" -lt 20 ] 2>/dev/null; then columns=120; fi',
    'if [ "$lines" -lt 5 ] 2>/dev/null; then lines=40; fi',
    'export TERM="$term" COLUMNS="$columns" LINES="$lines"',
    'stty cols "$columns" rows "$lines" 2>/dev/null || true',
    commandScript,
  ].join("\n");
}

export function sanitizeIdentifier(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "") || "unknown";
}

/**
 * GIT_ASKPASS for GitLab over HTTPS. A write task's launch-time GITLAB_TOKEN is
 * the actor's OAuth token, which can expire or be retired by a refresh before
 * the agent pushes. When the server handed the run a credential grant, ask it
 * for the actor's current token on every prompt; any failure (old server, no
 * curl/wget, task no longer running) falls back to the launch-time token, so
 * the worst case is today's behaviour.
 */
function gitAskPassScript(): string[] {
  return [
    "#!/bin/sh",
    // Git calls GIT_ASKPASS for every HTTPS host (private deps included). Only
    // the configured GitLab origin may get a GitLab token; others get nothing.
    "q=\"'\"",
    'target="${1#*$q}"; target="${target%%$q*}"',
    // Compare scheme + host + effective port, case-insensitively, so a
    // same-origin redirect that drops an explicit default port still matches.
    'origin_of() { o_scheme="$(printf "%s" "${1%%://*}" | tr "A-Z" "a-z")"; o_host="${1#*://}"; o_host="${o_host%%/*}"; o_host="$(printf "%s" "${o_host##*@}" | tr "A-Z" "a-z")"; case "$o_scheme:$o_host" in https:*:443) o_host="${o_host%:443}" ;; http:*:80) o_host="${o_host%:80}" ;; esac; printf "%s://%s" "$o_scheme" "$o_host"; }',
    'allowed="${GITLAB_URL:-}"',
    'case "$target" in *://*) ;; *) exit 0 ;; esac',
    'if [ -z "$allowed" ] || [ "$(origin_of "$target")" != "$(origin_of "$allowed")" ]; then exit 0; fi',
    'repo=""; scoped_session=false',
    'case "${CI_AGENT_GIT_CREDENTIAL_GRANT:-}" in ci-agent-session-git-*)',
    '  scoped_session=true; repo="${target#*://}"',
    '  case "$repo" in */*) repo="${repo#*/}" ;; *) exit 0 ;; esac',
    '  base_path="${allowed#*://}"',
    '  case "$base_path" in */?*) prefix="${base_path#*/}"; prefix="${prefix%/}/"; case "$repo" in "$prefix"*) repo="${repo#"$prefix"}" ;; *) exit 0 ;; esac ;; esac',
    '  repo="${repo%.git}"; case "$repo" in ""|*[!A-Za-z0-9_./-]*) exit 0 ;; esac',
    'esac',
    'case "$1" in *sername*) printf "%s" oauth2; exit 0 ;; esac',
    'if [ -n "${CI_AGENT_GIT_CREDENTIAL_URL:-}" ] && [ -n "${CI_AGENT_GIT_CREDENTIAL_GRANT:-}" ]; then',
    '  fresh=""',
    "  if command -v curl >/dev/null 2>&1; then",
    // A transfer cut off mid-body exits non-zero but may leave a token-shaped
    // prefix; discard it so git falls back to the launch-time token.
    // -q first ignores ~/.curlrc (which could enable --location); only a
    // direct 200 counts, so a 3xx with a short text body is never a password.
    '    set --; if [ "$scoped_session" = true ]; then set -- -H "X-CI-Agent-Git-Repository: $repo"; fi',
    '    fresh="$(curl -q -fsS --max-time 15 --max-redirs 0 -w " %{http_code}" "$@" -H "Authorization: Bearer $CI_AGENT_GIT_CREDENTIAL_GRANT" "$CI_AGENT_GIT_CREDENTIAL_URL" 2>/dev/null)" || fresh=""',
    '    case "$fresh" in *" 200") fresh="${fresh% 200}" ;; *) fresh="" ;; esac',
    // Never follow redirects: the grant rides in the Authorization header and
    // must reach only the exchange URL itself (curl does not follow without -L).
    "  elif command -v wget >/dev/null 2>&1; then",
    // Same rule as curl: only a direct 200 counts. -o pins the -S header log to
    // this call's file even if a wgetrc sets its own logfile; options precede the
    // URL (POSIXLY_CORRECT stops parsing there) and one try bounds the wait.
    '    wget_headers="$(mktemp)"',
    '    set --; if [ "$scoped_session" = true ]; then set -- "--header=X-CI-Agent-Git-Repository: $repo"; fi',
    '    fresh="$(wget -S -qO- -T 15 --tries=1 --max-redirect=0 -o "$wget_headers" --header="Authorization: Bearer $CI_AGENT_GIT_CREDENTIAL_GRANT" "$@" "$CI_AGENT_GIT_CREDENTIAL_URL" 2>/dev/null)" || fresh=""',
    '    grep -q "^ *HTTP/[0-9.]* 200" "$wget_headers" 2>/dev/null || fresh=""',
    '    rm -f "$wget_headers"',
    "  fi",
    // Only a token-shaped answer counts: a misrouted URL can return 200 HTML.
    '  case "$fresh" in ""|*[!A-Za-z0-9_.-]*) ;; *) printf "%s" "$fresh"; exit 0 ;; esac',
    "fi",
    '[ "$scoped_session" = false ] || exit 1',
    'printf "%s" "${GITLAB_TOKEN:-}"',
  ];
}

function gitLabAuthPreflightScript(): string {
  return [
    'session_git_grant="${CI_AGENT_GIT_CREDENTIAL_GRANT:-}"',
    'if [ -n "${GITLAB_TOKEN:-}" ] || [ "${session_git_grant#ci-agent-session-git-}" != "$session_git_grant" ]; then',
    '  git_askpass="$(mktemp)"',
    // Quoted heredoc: nothing below expands now; the askpass reads its env when git calls it.
    "  cat > \"$git_askpass\" <<'CI_AGENT_GIT_ASKPASS'",
    ...gitAskPassScript(),
    "CI_AGENT_GIT_ASKPASS",
    '  chmod 700 "$git_askpass"',
    '  export GIT_ASKPASS="$git_askpass" GIT_TERMINAL_PROMPT=0',
    'fi',
    'if command -v glab >/dev/null 2>&1; then',
    '  host="${GITLAB_HOST:-${GL_HOST:-}}"',
    '  if [ -z "$host" ] && [ -n "${GITLAB_URL:-}" ]; then',
    '    host="${GITLAB_URL#http://}"',
    '    host="${host#https://}"',
    '    host="${host%%/*}"',
    '  fi',
    '  if [ -n "$host" ] && [ -n "${CI_AGENT_GLAB_API_HOST:-}" ] && [ -n "${CI_AGENT_GLAB_TOKEN:-}" ]; then',
    '    glab_proto="${CI_AGENT_GLAB_API_PROTOCOL:-https}"',
    '    glab_dir="${GLAB_CONFIG_DIR:-${HOME:-/root}/.config/glab-cli}"',
    '    mkdir -p "$glab_dir" && chmod 700 "$glab_dir" 2>/dev/null || true',
    '    umask_prev="$(umask)"; umask 077',
    '    printf \'%s\\n\' "git_protocol: https" "check_update: false" "display_hyperlinks: false" "hosts:" "  $host:" "    token: $CI_AGENT_GLAB_TOKEN" "    api_host: $CI_AGENT_GLAB_API_HOST" "    api_protocol: $glab_proto" "    git_protocol: https" > "$glab_dir/config.yml"',
    '    umask "$umask_prev"',
    '    export GLAB_CONFIG_DIR="$glab_dir" CI_AGENT_GLAB_PROXY=1 GLAB_NO_PROMPT=true GITLAB_HOST="$host" GL_HOST="$host"',
    '    unset CI_AGENT_GLAB_TOKEN',
    '  elif [ -n "${GITLAB_TOKEN:-}" ]; then',
    '    host="${host%%:*}"',
    '    protocol="https"',
    '    case "${GITLAB_URL:-}" in http://*) protocol="http" ;; esac',
    '    if [ -n "$host" ] && ! glab auth status --hostname "$host" >/dev/null 2>&1; then',
    '      printf \'%s\' "$GITLAB_TOKEN" | glab auth login --hostname "$host" --api-protocol "$protocol" --git-protocol ssh --stdin >/dev/null 2>&1 || true',
    '    fi',
    '  fi',
    'fi',
  ].join("\n");
}

export function codeGraphPreflightScript(workspace: string | undefined): string[] {
  if (!workspace) {
    return [];
  }
  return [
    'case "${CODEGRAPH_INIT_ENABLED:-1}" in',
    "  0|false|FALSE|False|no|NO|No|off|OFF|Off) codegraph_enabled=0 ;;",
    "  *) codegraph_enabled=1 ;;",
    "esac",
    'if [ "$codegraph_enabled" = "1" ]; then',
    // Best-effort: a stalled index/sync must not hold the task until its own
    // timeout. A timed-out step takes the existing "continuing without" path.
    "  codegraph_bounded() {",
    '    if command -v timeout >/dev/null 2>&1; then timeout -k 10 "${CODEGRAPH_TIMEOUT_SECONDS:-120}" codegraph "$@"; else codegraph "$@"; fi',
    "  }",
    // A failed step reports why, not its raw output: CodeGraph draws a colour
    // progress bar redrawn in place, and dumping that log tail filled the review
    // comment's 重要事件 with escape codes. Keep a few readable lines: strip
    // escape sequences, split redraws, drop control bytes, progress frames and
    // blank lines. GNU `timeout` exits 124 (137 once -k had to kill); busybox
    // `timeout` instead reports the signal it sent, SIGTERM: 143.
    "  codegraph_timed_out() {",
    '    case "$1" in 124|137|143) return 0 ;; *) return 1 ;; esac',
    "  }",
    "  codegraph_report_failure() {",
    '    if codegraph_timed_out "$1"; then',
    '      printf \'%s\\n\' "ci-agent runner: codegraph timed out after ${CODEGRAPH_TIMEOUT_SECONDS:-120}s" >&2',
    "    else",
    '      printf \'%s\\n\' "ci-agent runner: codegraph exited with status $1" >&2',
    "    fi",
    "    codegraph_esc=\"$(printf '\\033')\"",
    '    tr \'\\r\' \'\\n\' <"$codegraph_log" | LC_ALL=C sed -e "s|${codegraph_esc}\\[[0-9;?]*[ -/]*[@-~]||g" | LC_ALL=C tr -d \'\\000-\\010\\013-\\037\\177\' | grep -v -e \'█\' -e \'░\' -e \'^[[:space:]]*$\' | uniq | tail -n 5 >&2 || true',
    "  }",
    `  codegraph_workspace=${shellQuote(workspace)}`,
    '  if [ -d "$codegraph_workspace" ]; then',
    "    if ! command -v codegraph >/dev/null 2>&1; then",
    '      printf \'%s\\n\' "ci-agent runner: codegraph is not installed" >&2',
    "    else",
    '      codegraph_log="$(mktemp)"',
    // The ready marker says "the last CodeGraph step here finished": the server
    // seeds new workspaces only from indexes that carry it. It is dropped
    // before every step, so an index a timeout or crash interrupted never has
    // it, and written only after a step exits 0. Name shared with
    // CODEGRAPH_READY_MARKER in apps/server/src/codegraph-seed.ts.
    '      codegraph_ready="$codegraph_workspace/.codegraph/ci-agent-ready"',
    '      rm -f "$codegraph_ready"',
    '      if [ -f "$codegraph_workspace/.codegraph/codegraph.db" ]; then',
    "        codegraph_status=0",
    '        codegraph_bounded sync --quiet "$codegraph_workspace" >"$codegraph_log" 2>&1 || codegraph_status=$?',
    // A sync that failed outright may still be fixed by a full index; one
    // that ran out of time will not be, and a second bounded step only
    // doubles the wait.
    '        if [ "$codegraph_status" != "0" ] && ! codegraph_timed_out "$codegraph_status"; then',
    "          codegraph_status=0",
    '          codegraph_bounded index --quiet "$codegraph_workspace" >>"$codegraph_log" 2>&1 || codegraph_status=$?',
    "        fi",
    '        if [ "$codegraph_status" = "0" ]; then',
    '          printf \'%s\\n\' "ci-agent runner: codegraph refresh completed for $codegraph_workspace" >&2',
    '          date +%s >"$codegraph_ready" 2>/dev/null || true',
    "        else",
    '          printf \'%s\\n\' "ci-agent runner: codegraph refresh failed in $codegraph_workspace; continuing without refreshed index" >&2',
    '          codegraph_report_failure "$codegraph_status"',
    "        fi",
    "      else",
    "        codegraph_status=0",
    '        codegraph_bounded init "$codegraph_workspace" >"$codegraph_log" 2>&1 || codegraph_status=$?',
    '        if [ "$codegraph_status" = "0" ]; then',
    '          printf \'%s\\n\' "ci-agent runner: codegraph init completed for $codegraph_workspace" >&2',
    '          date +%s >"$codegraph_ready" 2>/dev/null || true',
    "        else",
    '          printf \'%s\\n\' "ci-agent runner: codegraph init failed in $codegraph_workspace; continuing without codegraph" >&2',
    '          codegraph_report_failure "$codegraph_status"',
    "        fi",
    "      fi",
    '      rm -f "$codegraph_log"',
    "    fi",
    "  fi",
    "fi",
  ];
}

export function shellQuoteArgs(args: string[]): string {
  return args.map(shellQuote).join(" ");
}

export function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:=@+-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function runnerTaskPidFile(taskId: string): string {
  return `/tmp/ci-agent-task-${sanitizeIdentifier(taskId)}.pid`;
}

export function playwrightTaskOwnerArgs(input: RunnerPlaywrightPolicy & {
  taskId: string;
  artifactRoot: string;
  createArtifactRoot?: true;
  relay?: true;
}): string[] {
  const serialized = input.relay ? { ...input, proxyUrl: undefined } : input;
  return ["/usr/local/bin/node", "/opt/ci-agent/playwright-task-owner.mjs", JSON.stringify(serialized), "--"];
}
