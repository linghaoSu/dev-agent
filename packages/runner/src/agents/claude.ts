import type { AgentModelPreference, RunnerMode } from "../commands.ts";

export function claudeModelArgs({ model, effort }: AgentModelPreference): string[] {
  const args: string[] = [];
  if (model) args.push("--model", model);
  if (effort) args.push("--effort", effort);
  return args;
}

export function buildClaudeCommand(mode: RunnerMode, executable = "claude", extraArgs: string[] = []): string[] {
  // Both modes run in the MR checkout selected by the runtime wrapper.
  // `--worktree` would create a branch instead of using that checkout.
  if (mode === "interactive") {
    return [executable, "--permission-mode", "bypassPermissions", "--dangerously-skip-permissions", "--settings", '{"skipDangerousModePermissionPrompt":true,"sandbox":{"enabled":false}}', ...extraArgs];
  }

  // Claude Code rejects `-p --output-format stream-json` without --verbose.
  return [executable, "--permission-mode", "bypassPermissions", "--dangerously-skip-permissions", "--settings", '{"skipDangerousModePermissionPrompt":true,"sandbox":{"enabled":false}}',
    ...extraArgs, "-p", "--verbose", "--output-format", "stream-json"];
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
