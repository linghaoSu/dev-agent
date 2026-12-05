import type { AgentModelPreference, RunnerMode } from "../commands.ts";

export function opencodeModelArgs({ model, effort }: AgentModelPreference): string[] {
  const args: string[] = [];
  if (model) args.push("--model", model);
  if (effort) args.push("--variant", effort);
  return args;
}

export function buildOpencodeCommand(mode: RunnerMode, workspace: string, executable = "opencode", extraArgs: string[] = []): string[] {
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
