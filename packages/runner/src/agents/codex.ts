import type { BatchExecutionContinuation } from "../agent-runner.ts";
import type { RunnerCommandOptions } from "../commands.ts";

export type CodexPrivateEvidenceModel = "gpt-6.2-sol" | "gpt-5.5";

/** A noninteractive evidence-only question, fed on stdin with no file or shell tool. */
export function buildCodexEvidenceCommand(input: { executable?: string; workspace: string; config?: string[]; model?: CodexPrivateEvidenceModel }): string[] {
  const config = input.config ?? [];
  const model = input.model ?? "gpt-6.2-sol";
  if (config.some(value => /^\s*model\s*=/.test(value) &&
      value !== `model="${model}"` && value !== `model=${model}`)) {
    throw new Error("AX evidence-only questions require the verified Codex model");
  }
  const overrides = config.filter(value => /^model_reasoning_effort=(?:"[A-Za-z0-9_./:-]+"|[A-Za-z0-9_./:-]+)$/.test(value))
    .flatMap(value => ["-c", value]);
  return [input.executable ?? "codex", "-a", "never", "-c", `model="${model}"`, ...overrides,
    ...(model === "gpt-5.5" ? ["--disable", "code_mode", "--disable", "code_mode_only", "--disable", "goals",
      "--disable", "default_mode_request_user_input"] : []),
    "--disable", "shell_tool", "--disable", "unified_exec", "--disable", "view_image",
    "--disable", "image_generation",
    "--disable", "multi_agent", "--disable", "multi_agent_v2", "--disable", "skill_mcp_dependency_install",
    "--disable", "apps", "--disable", "plugins", "--disable", "in_app_browser",
    "-c", 'web_search="disabled"', "-c", "mcp_servers={}", "-c", "check_for_update_on_startup=false",
    "exec", "--sandbox", "read-only", "--ephemeral", "--skip-git-repo-check",
    "--ignore-user-config", "--ignore-rules", "--json", "-C", input.workspace, "-"];
}

export function buildCodexCommand(options: RunnerCommandOptions, continuation?: BatchExecutionContinuation): string[] {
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
  if (continuation) return [...exec, ...workspace, continuation.kind, continuation.id, "--json", "-"];
  return [...exec, "--json", ...workspace, "-"];
}
