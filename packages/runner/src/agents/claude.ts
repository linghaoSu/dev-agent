import type { AgentModelPreference, RunnerMode } from "../commands.ts";

export function claudeModelArgs({ model, effort }: AgentModelPreference): string[] {
  const args: string[] = [];
  if (model) args.push("--model", model);
  if (effort) args.push("--effort", effort);
  return args;
}

export function buildClaudeCommand(mode: RunnerMode, executable = "claude", extraArgs: string[] = []): string[] {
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

export function buildClaudeAuthCheckCommand(executable = "claude"): string[] {
  return [executable, "doctor"];
}

/** A Claude stream-json result can carry the error in its result or assistant turn. */
export function claudeFailureHint(record: Record<string, unknown>): string | undefined {
  if (record.type === "result" && record.is_error === true && typeof record.result === "string" && record.result.trim()) {
    return record.result.trim();
  }
  if (record.type !== "assistant") return undefined;
  const message = record.message;
  const content = message && typeof message === "object" ? (message as Record<string, unknown>).content : undefined;
  if (!Array.isArray(content)) return undefined;
  for (const block of content) {
    if (block && typeof block === "object" && (block as Record<string, unknown>).type === "text") {
      const text = (block as Record<string, unknown>).text;
      if (typeof text === "string" && text.trim()) {
        const trimmed = text.trim();
        return trimmed.startsWith("API Error:") ? trimmed : undefined;
      }
    }
  }
  return undefined;
}
