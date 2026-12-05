import type { AgentName } from "@ci-agent/shared";
import type { BatchExecutionContinuation } from "./agent-runner.ts";
import { buildClaudeCommand } from "./agents/claude.ts";
import { buildCodexCommand } from "./agents/codex.ts";
import { buildCursorCommand } from "./agents/cursor.ts";
import { buildOpencodeCommand } from "./agents/opencode.ts";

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
