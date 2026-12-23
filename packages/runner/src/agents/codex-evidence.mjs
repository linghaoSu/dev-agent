export const CODEX_EVIDENCE_MODEL = "gpt-6.2-sol";

/** A noninteractive evidence-only question, fed on stdin with no file or shell tool. */
export function buildCodexEvidenceCommand(input) {
  const config = input.config ?? [];
  const model = CODEX_EVIDENCE_MODEL;
  if (config.some(value => /^\s*model\s*=/.test(value) &&
      value !== `model="${model}"` && value !== `model=${model}`)) {
    throw new Error("AX evidence-only questions require the verified Codex model");
  }
  const overrides = config.filter(value => /^model_reasoning_effort=(?:"[A-Za-z0-9_./:-]+"|[A-Za-z0-9_./:-]+)$/.test(value))
    .flatMap(value => ["-c", value]);
  const gateway = (input.gatewayOverrides ?? []).flatMap(value => ["-c", value]);
  return [input.executable ?? "codex", "-a", "never", "-c", `model="${model}"`, ...overrides, ...gateway,
    "--disable", "shell_tool", "--disable", "unified_exec", "--disable", "view_image",
    "--disable", "image_generation",
    "--disable", "multi_agent", "--disable", "multi_agent_v2", "--disable", "skill_mcp_dependency_install",
    "--disable", "apps", "--disable", "plugins", "--disable", "in_app_browser",
    "-c", 'web_search="disabled"', "-c", "mcp_servers={}", "-c", "check_for_update_on_startup=false",
    "exec", "--sandbox", "danger-full-access", "--ephemeral", "--skip-git-repo-check",
    "--ignore-user-config", "--ignore-rules", "--json", "-C", input.workspace, "-"];
}
