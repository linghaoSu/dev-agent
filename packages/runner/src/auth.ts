import path from "node:path";

import { ADDON_EXECUTABLE } from "./commands.ts";
import { isCodingAgentAddon, type AgentName } from "@ci-agent/shared";
import { buildClaudeAuthCheckCommand } from "./agents/claude.ts";
import { buildCodexAuthCheckCommand, buildCodexLiveAuthCheckCommand } from "./agents/codex.ts";
import { buildOpencodeAuthCheckCommand, buildOpencodeModelCatalogCommand } from "./agents/opencode.ts";

export {
  CODEX_LIVE_AUTH_CHECK_SCRIPT,
  CODEX_LIVE_AUTH_REFRESHED_MARKER,
  CODEX_LIVE_AUTH_REJECTED_EXIT,
  CODEX_LIVE_AUTH_UNCONFIRMED_EXIT,
} from "./agents/codex.ts";
export { OPENCODE_AUTH_CHECK_SCRIPT } from "./agents/opencode.ts";

export interface CodexHomeInput {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  debugPromptInputJson?: string;
}

export function detectCodexHomeFromDebugPromptInput(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw) as {
      environment_context?: { codex_home?: string };
    };
    return parsed.environment_context?.codex_home ?? null;
  } catch {
    return null;
  }
}

export function resolveCodexHome(input: CodexHomeInput = {}): string {
  const fromDebug = input.debugPromptInputJson
    ? detectCodexHomeFromDebugPromptInput(input.debugPromptInputJson)
    : null;
  if (fromDebug) {
    return fromDebug;
  }

  const env = input.env ?? process.env;
  if (env.CODEX_HOME) {
    return env.CODEX_HOME;
  }

  const homeDir = input.homeDir ?? env.HOME;
  if (!homeDir) {
    throw new Error("Cannot resolve CODEX_HOME because HOME is not set");
  }

  return path.join(homeDir, ".codex");
}

export function buildAuthCheckCommand(agent: AgentName, executable?: string): string[] {
  switch (agent) {
    case "codex": return buildCodexAuthCheckCommand(executable);
    case "claude": return buildClaudeAuthCheckCommand(executable);
    case "opencode": return buildOpencodeAuthCheckCommand(executable);
  }
  if (isCodingAgentAddon(agent)) return [ADDON_EXECUTABLE, "auth", "check"];
  throw new Error("Unsupported runner agent");
}

/**
 * The provider-side check for a credential verify, or undefined when the agent
 * has none and the local {@link buildAuthCheckCommand} is all there is. Only
 * the per-credential verify asks for it: a task's preflight keeps the local
 * check, which costs no request and rotates nothing.
 */
export function buildLiveAuthCheckCommand(
  agent: AgentName,
  executable?: string,
): string[] | undefined {
  return agent === "codex" ? buildCodexLiveAuthCheckCommand(executable) : undefined;
}

/**
 * Command that prints the agent's model catalog, or undefined when the CLI has
 * none to print. Only opencode does: its ids are `provider/model` and an
 * operator cannot guess them, while codex/claude take a plain model id the
 * upstream validates (Copilot's catalog comes from the API, not the CLI).
 */
export function buildModelCatalogCommand(
  agent: AgentName,
  executable?: string,
): string[] | undefined {
  return agent === "opencode" ? buildOpencodeModelCatalogCommand(executable) : undefined;
}

export type AgentProbeKind = "auth" | "models";

/** Select CLI capabilities separately from how a sandbox runs the probe. */
export function agentProbeCommand(input: {
  agent: AgentName;
  kind: AgentProbeKind;
  executable?: string;
  live?: boolean;
}): string[] {
  const { agent, executable } = input;
  if (input.kind === "auth") {
    return (input.live ? buildLiveAuthCheckCommand(agent, executable) : undefined) ?? buildAuthCheckCommand(agent, executable);
  }
  const command = buildModelCatalogCommand(agent, executable);
  if (!command) throw new Error(`${agent} has no model catalog command`);
  return command;
}
