import type { AgentName } from "@ci-agent/shared";
import type { BatchExecutionContinuation } from "./agent-runner.ts";
import { buildCodexCommand } from "./agents/codex.ts";

export { buildCodexEvidenceCommand, type CodexPrivateEvidenceModel } from "./agents/codex.ts";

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
    return buildCodexCommand(options, selectBatchContinuation(options));
  }
  if (options.agent === "claude") {
    return buildClaudeCommand(options.mode, options.executable, options.extraArgs ?? []);
  }
  if (options.agent === "opencode") {
    return buildOpencodeCommand(options.mode, options.workspace, options.executable, options.extraArgs ?? []);
  }
  return buildCursorCommand(options.mode, options.workspace, options.executable, options.extraArgs ?? []);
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
