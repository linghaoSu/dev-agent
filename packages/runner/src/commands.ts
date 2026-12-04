import type { AgentName } from "@ci-agent/shared";
import type { BatchExecutionContinuation } from "./agent-runner.ts";

export type RunnerMode = "nonInteractive" | "interactive";

export interface RunnerCommandOptions {
  agent: AgentName;
  mode: RunnerMode;
  workspace: string;
  supportsYolo?: boolean;
  executable?: string;
  /** Explicit native TUI session ID, or the legacy batch resume alias. */
  codexResumeSessionId?: string;
  /** AX private HOME may have no conversation. Default keeps Docker resume-last. */
  codexInteractiveFresh?: boolean;
  continuation?: BatchExecutionContinuation;
  /** @deprecated Use the batch continuation intent. A resume command still takes precedence. */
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

export function requestedBatchResumeId(options: Pick<RunnerCommandOptions, "continuation" | "codexResumeSessionId">): string | undefined {
  return options.continuation?.kind === "resume" ? options.continuation.id : options.codexResumeSessionId;
}

export function requestedBatchForkId(options: Pick<RunnerCommandOptions, "continuation" | "codexForkSessionId">): string | undefined {
  return options.continuation?.kind === "fork" ? options.continuation.id : options.codexForkSessionId;
}

type BatchContinuationInput = Pick<RunnerCommandOptions, "agent" | "continuation" | "codexResumeSessionId" | "codexForkSessionId">;

/** Resolve the concrete batch command and the continuation used by its accounting. */
export function selectBatchContinuation(options: BatchContinuationInput): BatchExecutionContinuation | undefined {
  if (options.agent !== "codex") return undefined;
  const resume = requestedBatchResumeId(options);
  if (resume) return { kind: "resume", id: resume };
  const fork = requestedBatchForkId(options);
  if (fork) return { kind: "fork", id: fork };
  return undefined;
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

export type CodexPrivateEvidenceModel = "gpt-6.2-sol" | "gpt-5.5";

/** A noninteractive evidence-only question, fed on stdin with no file or shell tool. */
export function buildCodexEvidenceCommand(input: {
  executable?: string; workspace: string; config?: string[]; model?: CodexPrivateEvidenceModel;
}): string[] {
  const config = input.config ?? [];
  const model = input.model ?? "gpt-6.2-sol";
  const direct = model === "gpt-5.5";
  if (config.some(value => /^\s*model\s*=/.test(value) &&
      value !== `model="${model}"` && value !== `model=${model}`)) {
    throw new Error("AX evidence-only questions require the verified Codex model");
  }
  const overrides = config.filter(value => /^model_reasoning_effort=(?:"[A-Za-z0-9_./:-]+"|[A-Za-z0-9_./:-]+)$/.test(value))
    .flatMap(value => ["-c", value]);
  return [input.executable ?? "codex", "-a", "never", "-c", `model="${model}"`, ...overrides,
    ...(direct ? ["--disable", "code_mode", "--disable", "code_mode_only", "--disable", "goals",
      "--disable", "default_mode_request_user_input"] : []),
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
  // Config overrides and --yolo are root-level flags.
  const overrides = (options.codexConfigOverrides ?? []).flatMap(pair => ["-c", pair]);
  const legacy = options.supportsYolo === false;
  const prefix = [executable, ...(legacy ? [] : ["--yolo"]), ...overrides];
  const bypass = legacy ? ["--dangerously-bypass-approvals-and-sandbox", "-s", "danger-full-access", "-a", "never"] : [];
  const workspace = ["-C", options.workspace];
  if (options.mode === "interactive") {
    if (options.codexInteractiveFresh) return [...prefix, ...bypass, ...workspace];
    return [...prefix, "resume", ...bypass, options.codexResumeSessionId || "--last", "--include-non-interactive", ...workspace];
  }

  const exec = [...prefix, "exec", ...bypass];
  // -C belongs to exec rather than resume/fork. A requested resume takes precedence over a fork.
  const continuation = selectBatchContinuation(options);
  if (continuation) return [...exec, ...workspace, continuation.kind, continuation.id, "--json", "-"];
  return [...exec, "--json", ...workspace, "-"];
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
