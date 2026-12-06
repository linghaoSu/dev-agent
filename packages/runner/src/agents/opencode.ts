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

/**
 * opencode has no "am I logged in" command. `auth list` (alias of `providers
 * list`) prints the credential store and ends with `N credentials`; it exits 0
 * even when N is 0, so the check reads the count and fails on zero. This
 * proves a credential is SAVED — the first thing a task would fail on — not
 * that the upstream accepts it; validating that would cost a model call
 * against whichever of the per-provider keys the task ends up using.
 */
export const OPENCODE_AUTH_CHECK_SCRIPT = [
  'out="$("$0" auth list 2>&1)" || { printf "%s\\n" "$out" >&2; exit 1; }',
  'printf "%s\\n" "$out"',
  // BRE only (BSD/GNU sed): match "N credential" and let "credentials" ride on the trailing .*
  'count="$(printf "%s\\n" "$out" | sed -n "s/.*[^0-9]\\([0-9][0-9]*\\) credential.*/\\1/p" | tail -n 1)"',
  '[ -n "$count" ] && [ "$count" -gt 0 ] || { echo "opencode: no credentials saved in auth.json" >&2; exit 1; }',
].join("\n");

export function buildOpencodeAuthCheckCommand(executable = "opencode"): string[] {
  // `sh -c SCRIPT NAME` makes `$0` the opencode executable inside the script.
  return ["sh", "-c", OPENCODE_AUTH_CHECK_SCRIPT, executable];
}

export function opencodeFailureHint(record: Record<string, unknown>): string | undefined {
  if (record.type !== "error" || !record.error || typeof record.error !== "object") return undefined;
  const { data, name } = record.error as Record<string, unknown>;
  const message = data && typeof data === "object" ? (data as Record<string, unknown>).message : undefined;
  if (typeof message === "string" && message.trim()) return message.trim();
  if (typeof name === "string" && name.trim()) return name.trim();
  return undefined;
}

export function buildOpencodeModelCatalogCommand(executable = "opencode"): string[] {
  return [executable, "models", "--verbose"];
}
