import type { AgentModelPreference, RunnerMode } from "../commands.ts";

export function cursorModelArgs({ model }: AgentModelPreference): string[] {
  return model ? ["--model", model] : [];
}

export function buildCursorCommand(mode: RunnerMode, workspace: string, executable = "agent", extraArgs: string[] = []): string[] {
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

export function buildCursorAuthCheckCommand(executable = "agent"): string[] {
  // `status` exits 0 for "Not logged in" and ignores CURSOR_API_KEY. The
  // model catalog validates login and API keys without making a model request.
  return [executable, "--disable-auto-update", "models"];
}
