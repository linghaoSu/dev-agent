import type { AgentName } from "@ci-agent/shared";

export type RunnerMode = "nonInteractive" | "interactive";

export interface RunnerCommandOptions {
  agent: AgentName;
  mode: RunnerMode;
  workspace: string;
  supportsYolo?: boolean;
  executable?: string;
  codexResumeSessionId?: string;
  /** AX private HOME may have no conversation. Default keeps Docker resume-last. */
  codexInteractiveFresh?: boolean;
  /**
   * `codex exec fork <id>`: start a new session from a copy of `<id>`
   * (review-view-design §17.2). Ignored when `codexResumeSessionId` is set.
   */
  codexForkSessionId?: string;
  /**
   * `-c key=value` config overrides appended to Codex invocations for
   * per-launch provider routing without
   * touching the shared mounted config.toml. Ignored for other agents.
   */
  codexConfigOverrides?: string[];
  /**
   * Extra CLI flags for Claude Code / opencode / Cursor (e.g. `--model x`); Codex takes
   * its model through `codexConfigOverrides`. Appended after the fixed flags,
   * before any positional prompt marker.
   */
  extraArgs?: string[];
}

export function buildRunnerCommand(options: RunnerCommandOptions): string[] {
  if (options.agent === "codex") {
    return buildCodexCommand(options);
  }
  if (options.agent === "claude") {
    return buildClaudeCommand(options.mode, options.executable, options.extraArgs ?? []);
  }
  if (options.agent === "opencode") {
    return buildOpencodeCommand(options.mode, options.workspace, options.executable, options.extraArgs ?? []);
  }
  return buildCursorCommand(options.mode, options.workspace, options.executable, options.extraArgs ?? []);
}

/** A noninteractive evidence-only question, fed on stdin with no file or shell tool. */
export function buildCodexEvidenceCommand(input: { executable?: string; workspace: string; config?: string[] }): string[] {
  const config = input.config ?? [];
  const model = "gpt-6.2-sol";
  if (config.some(value => /^\s*model\s*=/.test(value) &&
      value !== `model="${model}"` && value !== `model=${model}`)) {
    throw new Error("AX evidence-only questions require the verified Codex model");
  }
  const overrides = config.filter(value => /^model_reasoning_effort=(?:"[A-Za-z0-9_./:-]+"|[A-Za-z0-9_./:-]+)$/.test(value))
    .flatMap(value => ["-c", value]);
  return [input.executable ?? "codex", "-a", "never", "-c", `model="${model}"`, ...overrides,
    "--disable", "shell_tool", "--disable", "unified_exec", "--disable", "view_image",
    "--disable", "image_generation",
    "--disable", "multi_agent", "--disable", "multi_agent_v2", "--disable", "skill_mcp_dependency_install",
    "--disable", "apps", "--disable", "plugins", "--disable", "in_app_browser",
    "-c", 'web_search="disabled"', "-c", "mcp_servers={}", "-c", "check_for_update_on_startup=false",
    "exec", "--sandbox", "read-only", "--ephemeral", "--skip-git-repo-check",
    "--ignore-user-config", "--ignore-rules", "--json", "-C", input.workspace, "-"];
}

function buildCodexCommand(options: RunnerCommandOptions): string[] {
  const executable = options.executable ?? "codex";
  // -c flags are root-level (like --yolo) and valid before any subcommand.
  const overrides = (options.codexConfigOverrides ?? []).flatMap((pair) => ["-c", pair]);
  if (options.supportsYolo !== false) {
    if (options.mode === "nonInteractive" && options.codexResumeSessionId) {
      // -C must precede the `resume` subcommand: it is an `exec`-level flag, not a
      // `resume` flag. Without it the resumed agent runs in the image WORKDIR (/work)
      // instead of the MR/issue workspace, since docker exec passes no -w / cd.
      return [executable, "--yolo", ...overrides, "exec", "-C", options.workspace, "resume", options.codexResumeSessionId, "--json", "-"];
    }
    if (options.mode === "nonInteractive" && options.codexForkSessionId) {
      // Same placement as `resume`: -C is an `exec`-level flag.
      return [executable, "--yolo", ...overrides, "exec", "-C", options.workspace, "fork", options.codexForkSessionId, "--json", "-"];
    }
    if (options.mode === "interactive") {
      if (options.codexInteractiveFresh) return [executable, "--yolo", ...overrides, "-C", options.workspace];
      return [executable, "--yolo", ...overrides, "resume", ...(options.codexResumeSessionId ? [options.codexResumeSessionId] : ["--last"]), "--include-non-interactive", "-C", options.workspace];
    }
    return [executable, "--yolo", ...overrides, "exec", "--json", "-C", options.workspace, "-"];
  }

  const bypass = [
    "--dangerously-bypass-approvals-and-sandbox",
    "-s",
    "danger-full-access",
    "-a",
    "never",
  ];

  if (options.mode === "interactive") {
    if (options.codexInteractiveFresh) return [executable, ...overrides, ...bypass, "-C", options.workspace];
    return [executable, ...overrides, "resume", ...bypass, ...(options.codexResumeSessionId ? [options.codexResumeSessionId] : ["--last"]), "--include-non-interactive", "-C", options.workspace];
  }

  if (options.codexResumeSessionId) {
    // Same as the yolo branch: bypass flags and -C are `exec`-level and must precede
    // the `resume` subcommand. The previous order put them after `resume`, which codex
    // rejects (they are not `resume` flags), and dropped -C entirely.
    return [executable, ...overrides, "exec", ...bypass, "-C", options.workspace, "resume", options.codexResumeSessionId, "--json", "-"];
  }

  if (options.codexForkSessionId) {
    return [executable, ...overrides, "exec", ...bypass, "-C", options.workspace, "fork", options.codexForkSessionId, "--json", "-"];
  }

  return [executable, ...overrides, "exec", ...bypass, "--json", "-C", options.workspace, "-"];
}

function buildClaudeCommand(mode: RunnerMode, executable = "claude", extraArgs: string[] = []): string[] {
  const base = [
    executable,
    "--permission-mode",
    "bypassPermissions",
    "--dangerously-skip-permissions",
    ...extraArgs,
  ];

  // Claude Code has no workspace flag; it works in cwd, which the runner
  // wrapper (buildGitLabAuthPreflightRunnerCommand) sets to `workspace` for
  // both modes. `--worktree <path>` is NOT that: it creates a new git worktree
  // branched from the default branch, which would move an interactive fix
  // session off the MR source branch.
  if (mode === "interactive") {
    return base;
  }

  // Claude Code rejects `-p --output-format stream-json` without --verbose.
  return [...base, "-p", "--verbose", "--output-format", "stream-json"];
}

function buildOpencodeCommand(mode: RunnerMode, workspace: string, executable = "opencode", extraArgs: string[] = []): string[] {
  if (mode === "interactive") {
    // The TUI entrypoint accepts --model but not --variant (only `opencode run`
    // does; the TUI prints usage and exits 1). The reasoning tier is therefore
    // a non-interactive-only knob; a WebTTY session keeps the model pin.
    return [executable, workspace, "--dangerously-skip-permissions", ...withoutFlag(extraArgs, "--variant")];
  }

  return [
    executable,
    "run",
    "--dangerously-skip-permissions",
    ...extraArgs,
    "--format",
    "json",
    // `--format json` frames never name the model; the INFO log line
    // `message=stream providerID=… modelID=…` on stderr is the only place
    // opencode reports which model actually served a step.
    "--print-logs",
    "--log-level",
    "INFO",
    "--dir",
    workspace,
  ];
}

function buildCursorCommand(mode: RunnerMode, workspace: string, executable = "agent", extraArgs: string[] = []): string[] {
  const base = [executable, "--disable-auto-update", "--workspace", workspace, ...extraArgs];
  if (mode === "interactive") {
    return base;
  }
  return [
    ...base,
    "--print",
    "--force",
    "--trust",
    "--sandbox",
    "disabled",
    "--output-format",
    "stream-json",
  ];
}

/** Drops `flag` and the value that follows it from a `[--flag, value, …]` list. */
function withoutFlag(args: string[], flag: string): string[] {
  const result: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag) {
      i += 1;
      continue;
    }
    result.push(args[i]!);
  }
  return result;
}
