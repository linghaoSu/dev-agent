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
