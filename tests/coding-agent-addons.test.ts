import { execFileSync, spawnSync } from "node:child_process";
// @ts-expect-error the ws dependency ships no type declarations in this repo.
import WebSocket from "ws";
import { credentialsApp } from "./helpers/credentials-api.ts";
import { describe, expect, it, vi } from "vitest";
import { parseSlashCommand } from "../packages/shared/src/commands.ts";
import { ADDON_EXECUTABLE, DockerAgentRunner, agentProbeCommand, buildRunnerCommand } from "../packages/runner/src/index.ts";
import { resolveCredentialInjection } from "../apps/server/src/credential-injection.ts";
import { readAddonAuth } from "../apps/server/src/credential-storage.ts";
import { loadConfig } from "../apps/server/src/config.ts";
import { loginCommandFor } from "../apps/server/src/interactive-login-command.ts";
import { interactiveLoginEnv, interactiveLoginMounts, runnerEnvForIssue, runnerEnvForMergeRequest, runnerImageForAgent, runnerVolumeMounts } from "../apps/server/src/runner-options.ts";
import { getRunnerStatuses } from "../apps/server/src/runner-status.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { createEnforceSessionManager } from "./helpers/enforce-session.ts";

const agent = "addon-ink";
const image = "example.org/ink@sha256:" + "a".repeat(64);
const addon = { id: agent, image, displayName: "Ink", login: ["interactive", "json"] };
const config = loadConfig({ CODING_AGENT_ADDONS: JSON.stringify([addon]), DEFAULT_AGENT: agent });

describe("coding agent addons", () => {
  it("round-trips least-privilege login examples and flags changed service identity without disclosing inputs", () => {
    const cli = (args: string[], env: Record<string, string> = {}, input = "") =>
      spawnSync(process.execPath, ["--import", "tsx", "apps/server/src/check-coding-agent-addons.ts", ...args], { encoding: "utf8", env, input });
    const ink = cli(["--example", "interactive"]);
    expect(ink.status, ink.stderr).toBe(0);
    expect(ink.stderr).toContain("Do not deploy");
    const [entry] = JSON.parse(ink.stdout);
    expect(entry).toEqual({
      id: agent, serviceId: "ink-example", displayName: "Ink", login: ["interactive"], operations: ["review"],
      image: expect.stringMatching(/^registry\.example\.invalid\/ink@sha256:[0-9a-f]{64}$/),
    });
    const check = cli([], { CODING_AGENT_ADDONS: ink.stdout });
    expect(check.status, check.stderr).toBe(0);
    expect(check.stdout).toContain("Unsupported on Docker: implementation, session | Substrate: review, implementation, session");

    const native = image.replace("ink", "agy-review");
    const agy = cli(["--example", "apikey", "--substrate"], {
      ADDON_DOCKER_IMAGE: image, ADDON_SUBSTRATE_IMAGE: native, ADDON_SERVICE_ID: "gemini",
      GITLAB_FE_PR_TOKEN: "sensitive-token",
    });
    expect(agy.status, agy.stderr).toBe(0);
    expect(JSON.parse(agy.stdout)).toEqual([{ id: "addon-agy", displayName: "AGY", serviceId: "gemini",
      login: ["apikey"], operations: ["review"], image, substrateGeminiImage: native }]);
    const accepted = cli(["--previous-stdin"], { CODING_AGENT_ADDONS: agy.stdout }, agy.stdout);
    expect(accepted.status, accepted.stderr).toBe(0);
    expect(accepted.stdout).toContain("Unsupported on Docker: implementation, session | Substrate: implementation, session");
    const both = JSON.stringify([{ ...JSON.parse(agy.stdout)[0], login: ["apikey", "interactive"] }]);
    const upgrade = cli(["--previous-stdin"], { CODING_AGENT_ADDONS: both }, agy.stdout);
    expect(upgrade.status, upgrade.stderr).toBe(0);
    expect(cli(["--previous-stdin"]).status).toBe(1);
    const changed = cli(["--previous-stdin"], { CODING_AGENT_ADDONS: agy.stdout }, agy.stdout.replace("gemini", "sensitive-service"));
    expect(changed.status).toBe(1);
    expect(changed.stderr).toContain("addon_service_changed");
    const expanded = JSON.stringify([{ ...entry, login: ["json", "interactive"] }]);
    expect(cli(["--previous-stdin"], { CODING_AGENT_ADDONS: expanded }, ink.stdout).status).toBe(0);
    const removed = cli(["--previous-stdin"], { CODING_AGENT_ADDONS: ink.stdout }, expanded);
    expect(removed.status).toBe(1);
    expect(removed.stderr).toContain("addon_login_changed");
    const invalid = cli(["--example", "interactive"], { ADDON_SERVICE_ID: "https://sensitive.invalid", ADDON_DOCKER_IMAGE: "sensitive:latest" });
    expect(invalid.status).toBe(1);
    expect(invalid.stderr).toContain(".serviceId: invalid service identity");
    expect(invalid.stderr).toContain(".image: missing image");
    expect(invalid.stderr + changed.stderr + agy.stdout).not.toContain("sensitive");
  }, 20_000);

  it("preflights the registry without other deployment settings and reports all errors without input values", () => {
    const check = (entries: unknown[]) => spawnSync(process.execPath, ["--import", "tsx", "apps/server/src/check-coding-agent-addons.ts"], {
      encoding: "utf8", env: { CODING_AGENT_ADDONS: JSON.stringify(entries), DEFAULT_AGENT: agent },
    });
    const agy = { id: "addon-agy", displayName: "Antigravity", serviceId: "gemini", image, login: ["apikey"], substrateGeminiImage: image };
    const valid = check([addon, agy]);
    expect(valid.status, valid.stderr).toBe(0);
    expect(valid.stdout).toContain("[0] Docker only, legacy ID only");
    expect(valid.stdout).toContain("[1] Docker and Substrate review, explicit service ID");
    expect(valid.stdout).toContain("Docker: review, implementation, session | Substrate (requires native route): none | login: interactive, json");
    expect(valid.stdout).toContain("Substrate (requires native route): review | login: apikey");
    const invalid = check([{ ...addon, image: undefined, login: ["sensitive-login"], operations: ["sensitive-operation"] },
      { ...addon, "sensitive-extra": "value" }, { ...agy, login: ["json"], substrateGeminiImage: "sensitive-image" }]);
    expect(invalid.status).toBe(1);
    for (const error of ["[0].image: missing image", "[0].login:", "[0].operations:", "[1].id: duplicate ID", "[2].login:", "[2].substrateGeminiImage:"]) {
      expect(invalid.stderr).toContain(error);
    }
    expect(invalid.stdout + invalid.stderr + valid.stdout).not.toMatch(/sensitive|example\.org|sha256|addon-ink|\bgemini\b/i);
  });

  it("narrows the Docker contract and reports review support only for an active compatible native gateway", () => {
    const catalog = (operations: string[] | undefined, nativeReviewEnabled: boolean) => getRunnerStatuses(
      loadConfig({ CODING_AGENT_ADDONS: JSON.stringify([{ ...addon, substrateAnthropicImage: image, operations }]) }),
      [], { nativeReviewEnabled },
    ).runners.at(-1)?.capabilities;
    expect(catalog(undefined, false)).toEqual({ docker: ["review", "implementation", "session"], substrate: [] });
    expect(catalog(["review"], true)).toEqual({ docker: ["review"], substrate: ["review"] });
    expect(catalog(["session"], true)).toEqual({ docker: ["session"], substrate: [] });
    for (const invalid of [[], ["review", "review"], ["unknown"]]) {
      expect(() => catalog(invalid, true)).toThrow(/operations/);
    }
  });

  it("refuses the direct task terminal before creating a session after the adapter loses session support", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({ agent, trigger: "SLASH_REVIEW", project: { id: 42, pathWithNamespace: "org/ink" }, payload: {} });
    const startInteractive = vi.fn();
    const sessions = createEnforceSessionManager(store,
      loadConfig({ CODING_AGENT_ADDONS: JSON.stringify([{ ...addon, operations: ["review"] }]) }), { startInteractive });
    await expect(sessions.open(task)).rejects.toThrow(/Docker.*交互会话/);
    expect(await store.getSession(task.id)).toBeUndefined();
    expect(startInteractive).not.toHaveBeenCalled();
  });

  it("keeps Antigravity's Gemini key and review image separate from Anthropic addons", () => {
    const agy = { id: "addon-agy", displayName: "Antigravity", image, login: ["apikey"], substrateGeminiImage: image };
    const read = (entry: unknown) => loadConfig({ CODING_AGENT_ADDONS: JSON.stringify([entry]) });
    expect(read(agy).codingAgentAddons).toEqual([agy]);
    const gateway = { ...agy, dockerGeminiReview: true, operations: ["review"] };
    expect(read(gateway).codingAgentAddons).toEqual([gateway]);
    expect(() => read({ ...addon, dockerGeminiReview: true })).toThrow(/dockerGeminiReview/);
    expect(() => read({ ...gateway, operations: ["session"] })).toThrow(/dockerGeminiReview/);
    expect(parseSlashCommand("/review --agent addon-agy")).toMatchObject({ agent: agy.id });
    const deployment = { ...read(agy), integrationParams: { API_TEST_BASE_URL: "https://preview.example.test" } };
    for (const runnerEnv of [runnerEnvForIssue, runnerEnvForMergeRequest]) {
      const env = runnerEnv(deployment, { agent: "addon-agy", method: "apikey", credentialId: "test" });
      expect(env.CI_AGENT_INTEGRATION_KEYS).toBe('["API_TEST_BASE_URL"]');
      expect(env.API_TEST_BASE_URL).toBe(deployment.integrationParams.API_TEST_BASE_URL);
    }
    expect(() => loginCommandFor("addon-agy", deployment)).toThrow("Interactive login unavailable");
    for (const login of [["interactive"], ["apikey", "interactive"]]) {
      const enabled = read({ ...agy, login });
      expect(getRunnerStatuses(enabled).runners.at(-1)).toMatchObject({ login });
      expect(loginCommandFor("addon-agy", enabled)).toEqual([ADDON_EXECUTABLE, "auth", "login"]);
    }
    for (const invalid of [{ ...agy, id: agent }, { ...agy, login: ["interactive", "json"] },
      { ...agy, substrateAnthropicImage: image }, { ...agy, substrateGeminiImage: "agy:latest" }]) {
      expect(() => read(invalid)).toThrow(/CODING_AGENT_ADDONS/);
    }
  });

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
    expect(() => loadConfig({ DEFAULT_AGENT: "addon-removed" })).toThrow(/installed/);
    expect(() => runnerImageForAgent(config, "addon-removed")).toThrow(/not installed/);
    expect(() => loginCommandFor(agent, loadConfig({
      CODING_AGENT_ADDONS: JSON.stringify([{ ...addon, login: ["apikey"] }]),
    }))).toThrow(/unavailable/);
    for (const entries of [[addon, addon], [{ ...addon, id: "codex" }], [{ ...addon, image: "ink:latest" }],
      [{ ...addon, login: [] }], [{ ...addon, login: ["shell"] }], [{ ...addon, command: "unsolicited" }],
      [{ ...addon, login: ["json", "json"] }], [{ ...addon, serviceId: "https://invalid.example" }]]) {
      expect(() => loadConfig({ CODING_AGENT_ADDONS: JSON.stringify(entries) })).toThrow(/CODING_AGENT_ADDONS/);
    }
  });
});

it.runIf(process.env.AGY_LOGIN_FIXTURE_IMAGE)("AGY accepts a code and a plan selection through the login websocket and verifies the saved credential", async () => {
  const harness = await credentialsApp({ runner: new DockerAgentRunner() });
  const { app, headers, config, store } = harness;
  const agent = "addon-agy";
  try {
    config.codingAgentAddons = [{ id: agent, displayName: "AGY", serviceId: "gemini",
      image: process.env.AGY_LOGIN_FIXTURE_IMAGE!, login: ["apikey", "interactive"] }];
    config.credentialsRootHost = config.credentialsRoot;
    config.runnerDockerNetwork = "none";
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const created = await app.inject({ method: "POST", url: "/api/credentials", headers,
      payload: { agent, method: "oauth", label: "AGY", source: "interactive" } });
    expect(created.statusCode).toBe(201);
    const credentialId = created.json().id;
    const path = "/api/credentials/" + credentialId;
    const url = path + "/interactive-login";
    const started = await app.inject({ method: "POST", url, headers });
    expect(started.statusCode).toBe(201);
    const session = started.json();
    const resumeId = async () => (await app.inject({ url: "/api/credentials", headers })).json()
      .credentials.find((row: { id: string }) => row.id === credentialId)?.resumeLoginId;
    let transcript = "";
    const attach = () => {
      const peer = new WebSocket(address.replace("http", "ws") + session.websocketPath, { headers });
      peer.on("message", (chunk: Buffer) => { transcript += chunk.toString(); });
      peer.on("error", (error: Error) => { transcript += error.message; });
      return peer;
    };
    let socket = attach();
    try {
      // The CLI blocks for input without a trailing newline. Only answer once the user can read each prompt.
      await vi.waitFor(() => expect(transcript).toContain("Paste the code"), { timeout: 15_000 });
      expect(transcript).toContain("https://accounts.example.test/authorize");
      socket.send("synthetic-code\r");
      await vi.waitFor(() => expect(transcript).toContain("Enter plan number (1-1, or q to cancel):"), { timeout: 15_000 });
      expect(transcript).not.toContain("synthetic-code");
      expect(await resumeId()).toBe(session.sessionId);
      await new Promise<void>(resolve => {
        socket.once("close", () => resolve());
        socket.close();
      });
      expect(await resumeId()).toBe(session.sessionId);
      const current = await app.inject({ url, headers });
      expect(current.json().session).toMatchObject({ sessionId: session.sessionId, status: "running" });
      transcript = "";
      socket = attach();
      await vi.waitFor(() => expect(transcript).toContain("Enter plan number (1-1, or q to cancel):"), { timeout: 5_000 });
      socket.send("1\r");
      await vi.waitFor(async () => {
        const read = await app.inject({ url, headers });
        expect(read.json().session).toMatchObject({ status: "closed", verified: { ok: true } });
      }, { timeout: 20_000, interval: 250 });
      expect(transcript).not.toMatch(/synthetic-(code|access|refresh)/);
      expect(await resumeId()).toBeUndefined();
    } finally { socket.close(); }
    expect(await store.getCredential(credentialId)).toMatchObject({ method: "oauth", addonLoginMethod: "interactive", verifiedOk: true });
    const dir = config.credentialsRoot! + "/" + credentialId;
    const saved = await readAddonAuth(dir);
    expect(saved?.agyOAuth).toBeTruthy();
    const check = await app.inject({ method: "POST", url: path + "/verify", headers });
    expect(check.json().verified.ok).toBe(true);
    expect(await readAddonAuth(dir)).toEqual(saved);
  } finally {
    await harness.cleanup();
    vi.unstubAllGlobals();
  }
}, 60_000);

it.runIf(process.env.ADDON_FIXTURE_IMAGE)("Docker verifies an interactive login and runs with the same scoped credential", async () => {
  const runner = new DockerAgentRunner();
  const harness = await credentialsApp({ runner });
  const workspace = process.env.ADDON_FIXTURE_WORKSPACE!;
  const { app, headers, config, store } = harness;
  try {
    config.codingAgentAddons = [{ id: agent, displayName: "Ink", image: process.env.ADDON_FIXTURE_IMAGE!, login: ["interactive"] }];
    config.credentialsRootHost = config.credentialsRoot;
    config.runnerDockerNetwork = "none";
    const created = await app.inject({
      method: "POST", url: "/api/credentials", headers,
      payload: { agent, method: "oauth", label: "Ink", source: "interactive" },
    });
    expect(created.statusCode).toBe(201);
    const credentialId = created.json().id;
    const url = "/api/credentials/" + credentialId + "/interactive-login";
    const started = await app.inject({ method: "POST", url, headers });
    expect(started.statusCode).toBe(201);
    await vi.waitFor(async () => {
      const read = await app.inject({ url, headers });
      expect(read.json().session).toMatchObject({ status: "closed", verified: { ok: true } });
    }, { timeout: 30_000, interval: 250 });
    expect((await store.getCredential(credentialId))?.verifiedOk).toBe(true);
    const injection = await resolveCredentialInjection({
      config, agent, credentialId, getCredential: id => store.getCredential(id),
    });
    expect(injection?.hostDir).toBeTruthy();
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: workspace, encoding: "utf8" }).trim();
    const output: string[] = [];
    const exit = await runner.executePrompt({
      agent, taskId: "addon-ink-task", projectPath: "sample/ink", prompt: "Review sum.js", extraArgs: ["--model", "ink-model"],
      workspaceHostPath: workspace, dockerNetwork: "none", runnerImage: runnerImageForAgent(config, agent),
      env: runnerEnvForIssue(config, injection),
      volumeMounts: runnerVolumeMounts(config, { agent, credentialInjection: injection }),
    }, { onStdout: chunk => output.push(chunk), onStderr: chunk => output.push(chunk) });
    expect(exit, output.join("")).toBe(0);
    const result = output.join("").split("\n").find(line => line.startsWith('{"type":"result"'));
    const answer = JSON.parse(JSON.parse(result!).result);
    expect(answer.comments).toEqual([{ path: "sum.js", line: 1, title: "Sum subtracts" }]);
    console.log("Docker runner", head, answer.comments);
  } finally {
    await harness.cleanup();
    vi.unstubAllGlobals();
  }
}, 60_000);
