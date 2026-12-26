import { describe, expect, it } from "vitest";
import { parseSlashCommand } from "../packages/shared/src/commands.ts";
import { ADDON_EXECUTABLE, agentProbeCommand, buildRunnerCommand } from "../packages/runner/src/index.ts";
import { resolveCredentialInjection } from "../apps/server/src/credential-injection.ts";
import { loadConfig } from "../apps/server/src/config.ts";
import { loginCommandFor } from "../apps/server/src/interactive-login-command.ts";
import { interactiveLoginEnv, interactiveLoginMounts, runnerImageForAgent } from "../apps/server/src/runner-options.ts";
import { getRunnerStatuses } from "../apps/server/src/runner-status.ts";

const agent = "addon-ink";
const image = "example.org/ink@sha256:" + "a".repeat(64);
const addon = { id: agent, image, displayName: "Ink", login: ["interactive", "json"] };
const config = loadConfig({ CODING_AGENT_ADDONS: JSON.stringify([addon]), DEFAULT_AGENT: agent });

describe("coding agent addons", () => {
  it("uses one identity for selection, isolated login, verification and execution", () => {
    const catalog = getRunnerStatuses(config);
    expect(catalog.defaultAgent).toBe(agent);
    expect(catalog.runners.at(-1)).toMatchObject({ ...addon, isDefault: true });
    expect(parseSlashCommand("/review --agent addon-ink")).toMatchObject({ agent });
    expect(runnerImageForAgent(config, agent)).toBe(image);
    expect(loginCommandFor(agent, config)).toEqual([ADDON_EXECUTABLE, "auth", "login"]);
    expect(agentProbeCommand({ agent, kind: "auth" })).toEqual([ADDON_EXECUTABLE, "auth", "check"]);
    const options = { agent, workspace: "/work" } as const;
    expect(buildRunnerCommand({ ...options, mode: "nonInteractive" })).toEqual([ADDON_EXECUTABLE, "run"]);
    expect(buildRunnerCommand({ ...options, mode: "interactive" })).toEqual([ADDON_EXECUTABLE, "session"]);
    const env = interactiveLoginEnv(agent, config);
    expect(env.DEV_AGENT_AUTH_DIR).toBe("/run/secrets/dev-agent-addon");
    expect(env).not.toHaveProperty("GITLAB_TOKEN");
    expect(interactiveLoginMounts(agent, "/synthetic/owner", {
      ...config, codexExecutableHost: "/host/bin", codexExecutable: "/bin/codex",
    })).toHaveLength(1);
  });

  it("does not mount another agent's credential on a restored launch", async () => {
    for (const [requested, saved] of [["addon-ink", "codex"], ["codex", "addon-ink"], ["addon-ink", "addon-pen"]] as const) {
      expect(await resolveCredentialInjection({
        config, agent: requested, credentialId: "cred", getCredential: async () => ({ agent: saved, method: "oauth" }),
      })).toBeUndefined();
    }
  });

  it("never falls back to a built-in image or a login method that was not declared", () => {
    expect(() => runnerImageForAgent(config, "addon-removed")).toThrow(/not installed/);
    expect(() => loginCommandFor(agent, loadConfig({
      CODING_AGENT_ADDONS: JSON.stringify([{ ...addon, login: ["apikey"] }]),
    }))).toThrow(/unavailable/);
    for (const entries of [[addon, addon], [{ ...addon, id: "codex" }], [{ ...addon, image: "ink:latest" }],
      [{ ...addon, login: [] }], [{ ...addon, login: ["shell"] }], [{ ...addon, command: "unsolicited" }]]) {
      expect(() => loadConfig({ CODING_AGENT_ADDONS: JSON.stringify(entries) })).toThrow(/CODING_AGENT_ADDONS/);
    }
  });
});
