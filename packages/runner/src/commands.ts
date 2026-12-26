import { isCodingAgentAddon, type AgentName } from "@ci-agent/shared";
import type { BatchExecutionContinuation } from "./agent-runner.ts";
import { buildClaudeCommand, claudeModelArgs } from "./agents/claude.ts";
import { buildCodexCommand, codexModelOverrides } from "./agents/codex.ts";
import { buildOpencodeCommand, opencodeModelArgs } from "./agents/opencode.ts";

export { buildCodexEvidenceCommand } from "./agents/codex.ts";

export const ADDON_EXECUTABLE = "/usr/local/bin/dev-agent-addon";

export type RunnerMode = "nonInteractive" | "interactive";

export interface AgentModelPreference {
  model?: string;
  effort?: string;
}

export type AgentCommandConfig = { agent: "codex"; overrides: string[] };

/** Project the selected preference into the concrete agent's launch arguments. */
export function modelInjection(agent: AgentName, choice: AgentModelPreference | undefined): {
  args: string[];
  codexConfigOverrides: string[];
} {
  if (!choice) return { args: [], codexConfigOverrides: [] };
  switch (agent) {
    case "codex": return { args: [], codexConfigOverrides: codexModelOverrides(choice) };
    case "claude": return { args: claudeModelArgs(choice), codexConfigOverrides: [] };
    case "opencode": return { args: opencodeModelArgs(choice), codexConfigOverrides: [] };
    default: return {
      args: [...(choice.model ? ["--model", choice.model] : []), ...(choice.effort ? ["--effort", choice.effort] : [])],
      codexConfigOverrides: [],
    };
  }
}

export interface RunnerCommandOptions {
  agent: AgentName;
  mode: RunnerMode;
  workspace: string;
  supportsYolo?: boolean;
  executable?: string;
  /** Keep the interactive agent and its session server in the process the runtime owns. */
  interactiveSingleProcess?: boolean;
  /** Explicit native TUI session ID, or the legacy batch resume alias. */
  codexResumeSessionId?: string;
  /** AX private HOME may have no conversation. Default keeps Docker resume-last. */
  codexInteractiveFresh?: boolean;
  continuation?: BatchExecutionContinuation;
  /** @deprecated Use the batch continuation intent. A resume command still takes precedence. */
  codexForkSessionId?: string;
  commandConfig?: AgentCommandConfig;
  /**
   * `-c key=value` config overrides appended to Codex invocations for
   * per-launch provider routing without
   * touching the shared mounted config.toml. Ignored for other agents.
   */
  codexConfigOverrides?: string[];
  /**
   * Extra CLI flags for Claude Code / opencode (e.g. `--model x`); Codex takes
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
  if (isCodingAgentAddon(options.agent)) {
    return [ADDON_EXECUTABLE, options.mode === "interactive" ? "session" : "run", ...(options.extraArgs ?? [])];
  }
  throw new Error("Unsupported runner agent");
}
