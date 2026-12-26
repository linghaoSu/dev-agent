import { isCodingAgentAddon } from "@ci-agent/shared";
import { ADDON_EXECUTABLE } from "@ci-agent/runner";
import { codingAgentAddon } from "./coding-agent-addons.ts";
import type { AppConfig } from "./config.ts";
import type { AuthConfigurableAgent } from "./credential-storage.ts";
import { runnerExecutables } from "./runner-options.ts";

/**
 * Which subcommand logs each CLI in, inside a browser-less container (#82 P2-9).
 *
 * This table is the single landing point for P0-4 (「三 CLI 在无浏览器容器内的
 * 登录命令与 device-flow 可用性」, still open and handled manually). Until that
 * conclusion arrives the values are the most likely candidates, and a
 * deployment that finds one wrong overrides it with
 * `INTERACTIVE_LOGIN_COMMAND_<AGENT>` instead of waiting for a release.
 *
 * Codex uses `login --device-auth` (codex-cli ≥ 0.154 in the runner image):
 * plain `login` spins up a localhost OAuth callback the container can never
 * receive, whereas device auth prints a code the owner enters on another
 * device — the only flow that completes in a browser-less container.
 *
 * Claude's entry is `setup-token`, NOT `/login`: the latter is a slash command
 * typed *inside* the REPL, so passing it as an argv makes the CLI read it as a
 * prompt — the terminal comes up, nothing ever completes, and the owner pays a
 * full timeout before being told 验证失败. `setup-token` is the CLI's own
 * non-interactive token flow and is the only candidate that can work in a
 * browser-less container.
 */
const DEFAULT_LOGIN_COMMANDS: Record<AuthConfigurableAgent, readonly string[]> = {
  codex: ["login", "--device-auth"],
  claude: ["setup-token"],
  opencode: ["auth", "login"],
};

/**
 * Complete login argv, executable included. The executable follows
 * `runnerExecutables` so a deployment that installs the CLI under a custom path
 * logs in with the same binary its tasks run.
 */
export function loginCommandFor(agent: AuthConfigurableAgent, config: AppConfig): string[] {
  if (isCodingAgentAddon(agent)) {
    if (!codingAgentAddon(config, agent)?.login.includes("interactive")) throw new Error("Interactive login unavailable");
    return [ADDON_EXECUTABLE, "auth", "login"];
  }
  const executable = runnerExecutables(config)[agent] ?? agent;
  const args = config.interactiveLoginCommands?.[agent] ?? DEFAULT_LOGIN_COMMANDS[agent];
  return [executable, ...args];
}
