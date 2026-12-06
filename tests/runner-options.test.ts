import { describe, expect, it } from "vitest";

import { codexHistoryDirForRun } from "../apps/server/src/runtime/docker/codex-history-dir.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import type { CredentialInjection } from "../apps/server/src/credential-injection.ts";
import {
  artifactBlobsVolumeMount,
  artifactCapabilitiesEnv,
  artifactSessionInjection,
  credentialContainerDir,
  credentialMounts,
  globalCredentialHostDir,
  managedMountDestinations,
  runnerEnvForIssue,
  runnerEnvForMergeRequest,
  runnerEnvForSession,
  runnerEnvForTask,
  runnerImageForAgent,
  runnerVolumeMounts,
  runnerVolumeMountsForMergeRequestLifecycle,
  runnerVolumeMountsForTask,
} from "../apps/server/src/runner-options.ts";

describe("server runner options", () => {
  it("keeps GitLab and deployment integration credentials out of AX asks during a mixed rollout", () => {
    const askConfig: Partial<AppConfig> = {
      gitlabUrl: "https://gitlab.example", publicBaseUrl: "https://ci-agent.example",
      gitlabToken: "fixture-bot-token", botUsername: "fixture-bot",
      agentGitUserName: "Fixture", agentGitUserEmail: "fixture@example.com",
      runnerBackend: "docker", integrationParams: { INTEGRATION_TOKEN: "fixture-integration-token" },
    };
    const config = askConfig as AppConfig;
    const ask = {
      id: "ask", agent: "codex", trigger: "SESSION_ASK",
      project: { id: 1, pathWithNamespace: "test/project" }, mergeRequest: { iid: 3 },
    } as Parameters<typeof runnerEnvForTask>[0];
    const axAsk = runnerEnvForTask(ask, config, undefined, true);
    for (const name of ["GITLAB_TOKEN", "GITLAB_FE_PR_TOKEN", "GITLAB_FE_PR_TOKEN_NAME", "INTEGRATION_TOKEN"]) {
      expect(axAsk).not.toHaveProperty(name);
    }
    expect(runnerEnvForTask(ask, config, undefined, false)).toHaveProperty("GITLAB_TOKEN", "fixture-bot-token");
    expect(runnerEnvForTask({ ...ask, trigger: "SLASH_REVIEW" }, config, undefined, true))
      .toHaveProperty("GITLAB_TOKEN", "fixture-bot-token");
  });

  it("passes the explicit AX CONNECT gateway to task and user launches while bypassing GitLab and the public console", () => {
    const config = { gitlabUrl: "https://gitlab.example", publicBaseUrl: "https://ci-agent.example:30880", runnerBackend: "ax",
      ax: { httpProxy: "http://proxy:3128" } } as AppConfig;
    for (const result of [runnerEnvForMergeRequest(config), runnerEnvForIssue(config),
      runnerEnvForSession(config, { username: "u", accessToken: "user-token" })]) {
      expect(result).toMatchObject({ HTTP_PROXY: "http://proxy:3128", HTTPS_PROXY: "http://proxy:3128",
        https_proxy: "http://proxy:3128", NO_PROXY: "localhost,127.0.0.1,.svc,.cluster.local,gitlab.example,ci-agent.example",
        no_proxy: "localhost,127.0.0.1,.svc,.cluster.local,gitlab.example,ci-agent.example" });
    }
    // 2.9 R4a: under the rollout (docker main backend) a task routed to AX gets the gateway; a Docker task does not.
    const rollout = { ...config, runnerBackend: "docker", axProjects: ["123"] } as AppConfig;
    for (const result of [runnerEnvForMergeRequest(rollout, undefined, true), runnerEnvForIssue(rollout, undefined, true)]) {
      expect(result).toMatchObject({ HTTP_PROXY: "http://proxy:3128", NO_PROXY: "localhost,127.0.0.1,.svc,.cluster.local,gitlab.example,ci-agent.example" });
    }
    for (const result of [runnerEnvForMergeRequest(rollout), runnerEnvForIssue(rollout)]) expect(result).not.toHaveProperty("HTTP_PROXY");
    // 2.9 R5: the console Session of a task routed to AX gets it too (session.ts passes onAx); a Docker Session does not.
    const user = { username: "u", accessToken: "user-token" };
    expect(runnerEnvForSession(rollout, user, undefined, true)).toMatchObject({ HTTP_PROXY: "http://proxy:3128",
      HTTPS_PROXY: "http://proxy:3128", ALL_PROXY: "http://proxy:3128",
      NO_PROXY: "localhost,127.0.0.1,.svc,.cluster.local,gitlab.example,ci-agent.example",
      no_proxy: "localhost,127.0.0.1,.svc,.cluster.local,gitlab.example,ci-agent.example" });
    for (const key of ["HTTP_PROXY", "NO_PROXY"]) expect(runnerEnvForSession(rollout, user), key).not.toHaveProperty(key);
    // SOCKS only: no proxy URL in the environment (the URL goes to the execution as a private input), but the bypass list does.
    const socksRollout = { ...rollout, ax: { socksProxyFile: "/private/network/socks-proxy-url" } } as AppConfig;
    for (const result of [runnerEnvForSession(socksRollout, user, undefined, true), runnerEnvForMergeRequest(socksRollout, undefined, true)]) {
      expect(result.NO_PROXY).toBe("localhost,127.0.0.1,.svc,.cluster.local,gitlab.example,ci-agent.example");
      expect(result.no_proxy).toBe(result.NO_PROXY);
      for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) expect(result).not.toHaveProperty(key);
    }
    expect(runnerEnvForSession(socksRollout, user)).not.toHaveProperty("NO_PROXY");
    for (const withoutProxy of [{ ...config, runnerBackend: "docker" } as AppConfig, { ...config, ax: undefined }]) {
      for (const result of [runnerEnvForMergeRequest(withoutProxy), runnerEnvForIssue(withoutProxy),
        runnerEnvForSession(withoutProxy, { username: "u", accessToken: "user-token" })]) {
        for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy", "NO_PROXY", "no_proxy"]) {
          expect(result).not.toHaveProperty(key);
        }
      }
    }
  });

  it("bypasses the public console IP without its port for every AX launch", () => {
    const config = { gitlabUrl: "https://gitlab.example", publicBaseUrl: "http://192.0.2.140:30880/", runnerBackend: "ax",
      ax: { httpProxy: "http://proxy:3128" } } as AppConfig;
    for (const result of [runnerEnvForMergeRequest(config), runnerEnvForIssue(config),
      runnerEnvForSession(config, { username: "u", accessToken: "user-token" })]) {
      expect(result.NO_PROXY).toBe("localhost,127.0.0.1,.svc,.cluster.local,gitlab.example,192.0.2.140");
      expect(result.no_proxy).toBe(result.NO_PROXY);
      expect(result.NO_PROXY).not.toContain(":30880");
    }
  });

  it("preserves the public console bypass for SOCKS-only AX launches without injecting proxy URLs", () => {
    const config = { gitlabUrl: "https://gitlab.example", publicBaseUrl: "http://192.0.2.140:30880/", runnerBackend: "ax",
      ax: { socksProxyFile: "/private/network/socks-proxy-url" } } as AppConfig;
    for (const result of [runnerEnvForMergeRequest(config), runnerEnvForIssue(config),
      runnerEnvForSession(config, { username: "u", accessToken: "user-token" })]) {
      expect(result.NO_PROXY).toBe("localhost,127.0.0.1,.svc,.cluster.local,gitlab.example,192.0.2.140");
      expect(result.no_proxy).toBe(result.NO_PROXY);
      for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
        expect(result).not.toHaveProperty(key);
      }
    }
  });

  it("does not add proxy environment for Docker with a SOCKS setting or AX without a proxy", () => {
    for (const config of [{ gitlabUrl: "https://gitlab.example", publicBaseUrl: "http://192.0.2.140:30880/",
      runnerBackend: "docker", ax: { socksProxyFile: "/private/network/socks-proxy-url" } } as AppConfig,
    { gitlabUrl: "https://gitlab.example", publicBaseUrl: "http://192.0.2.140:30880/", runnerBackend: "ax", ax: {} } as AppConfig]) {
      for (const result of [runnerEnvForMergeRequest(config), runnerEnvForIssue(config),
        runnerEnvForSession(config, { username: "u", accessToken: "user-token" })]) {
        for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy", "NO_PROXY", "no_proxy"]) {
          expect(result).not.toHaveProperty(key);
        }
      }
    }
  });

  it("launches each agent from its own image override, else the shared runner image", () => {
    const config = {
      runnerImage: "shared:1",
      runnerImages: { claude: "ci/claude-runner:2.1.260" },
    } as unknown as AppConfig;

    expect(runnerImageForAgent(config, "claude")).toBe("ci/claude-runner:2.1.260");
    expect(runnerImageForAgent(config, "codex")).toBe("shared:1");
    expect(runnerImageForAgent(config, "opencode")).toBe("shared:1");
    expect(runnerImageForAgent({ runnerImage: "shared:1" } as unknown as AppConfig, "claude")).toBe("shared:1");
  });

  it("keeps MR lifecycle mounts stable across sequential task ids", () => {
    const config: AppConfig = {
      port: 8787,
      publicBaseUrl: "http://localhost:8787",
      gitlabUrl: "https://gitlab.example",
      gitlabToken: "token",
      botUsername: "labmate",
      agentGitUserName: "dev-agent-bot",
      agentGitUserEmail: "dev-agent@users.noreply.github.com",
      ignoredUsers: [],
      mrAutoFixEnabled: true,
      defaultAgent: "codex",
      runnerImage: "runner:latest",
      workspaceRoot: "/tmp/ci-agent",
      defaultBranch: "main",
      browserArtifactRoot: "/opt/fe-agent/browser-artifacts",
      artifactRoot: "/opt/fe-agent/artifacts",
    };
    const taskA = {
      id: "task-a",
      project: { id: 42, pathWithNamespace: "g/p" },
      mergeRequest: { iid: 7, sourceBranch: "feat" },
    };
    const taskB = {
      id: "task-b",
      project: { id: 42, pathWithNamespace: "g/p" },
      mergeRequest: { iid: 7, sourceBranch: "feat" },
    };
    const mountsA = runnerVolumeMountsForMergeRequestLifecycle(taskA as never, config, [], { agent: "codex" });
    const mountsB = runnerVolumeMountsForMergeRequestLifecycle(taskB as never, config, [], { agent: "codex" });
    // Mount list must not depend on task id (otherwise ensurePersistentContainer recreates).
    expect(mountsA).toEqual(mountsB);
    expect(mountsA).toEqual(
      expect.arrayContaining([
        {
          source: "/opt/fe-agent/browser-artifacts/mr/42/7",
          destination: "/opt/fe-agent/browser-artifacts/mr/42/7",
          readOnly: false,
        },
        {
          source: "/opt/fe-agent/artifacts/private-task-caps",
          destination: "/run/ci-agent/artifact-caps",
        },
        // Blob names are digests, so this destination is constant across tasks
        // and the retained container survives a change of pinned sources.
        {
          source: "/opt/fe-agent/artifacts/blobs",
          destination: "/run/ci-agent/artifact-blobs",
        },
      ]),
    );
    // Full browser root still not mounted.
    expect(mountsA.some((m) => m.source === "/opt/fe-agent/browser-artifacts")).toBe(false);
    // Per-task browser env still points at a subdir under the MR parent.
    expect(runnerEnvForTask({
      id: "task-a",
      project: { id: 42, pathWithNamespace: "g/p" },
      mergeRequest: { iid: 7 },
    } as never, config)).toMatchObject({
      BROWSER_TASK_ARTIFACT_DIR: "/opt/fe-agent/browser-artifacts/mr/42/7/task-a",
    });
  });

  it("builds session artifact injection paths under the shared caps parent", () => {
    const config: AppConfig = {
      port: 8787,
      publicBaseUrl: "http://localhost:8787",
      gitlabUrl: "https://gitlab.example",
      gitlabToken: "token",
      botUsername: "labmate",
      agentGitUserName: "dev-agent-bot",
      agentGitUserEmail: "dev-agent@users.noreply.github.com",
      ignoredUsers: [],
      mrAutoFixEnabled: false,
      defaultAgent: "codex",
      runnerImage: "runner:latest",
      workspaceRoot: "/tmp/ci-agent",
      defaultBranch: "main",
      artifactRoot: "/opt/fe-agent/artifacts",
    };
    const injection = artifactSessionInjection({ id: "task-1" }, config);
    expect(injection.hostFile).toBe("/opt/fe-agent/artifacts/private-task-caps/task-1/agent-capabilities.json");
    expect(injection.containerFile).toBe("/run/ci-agent/artifact-caps/task-1/agent-capabilities.json");
    expect(injection.env).toEqual({
      AGENT_CAPABILITIES_FILE: "/run/ci-agent/artifact-caps/task-1/agent-capabilities.json",
    });
    expect(injection.volumeMounts).toEqual([
      {
        source: "/opt/fe-agent/artifacts/private-task-caps",
        destination: "/run/ci-agent/artifact-caps",
      },
      {
        source: "/opt/fe-agent/artifacts/blobs",
        destination: "/run/ci-agent/artifact-blobs",
      },
    ]);
    expect(artifactSessionInjection({ id: "task-1" }, config, { includeMount: false }).volumeMounts).toEqual([]);
  });

  it("omits both artifact mounts when ARTIFACT_ROOT is unset", () => {
    const config: AppConfig = {
      port: 8787,
      publicBaseUrl: "http://localhost:8787",
      gitlabUrl: "https://gitlab.example",
      gitlabToken: "token",
      botUsername: "labmate",
      agentGitUserName: "dev-agent-bot",
      agentGitUserEmail: "dev-agent@users.noreply.github.com",
      ignoredUsers: [],
      mrAutoFixEnabled: false,
      defaultAgent: "codex",
      runnerImage: "runner:latest",
      workspaceRoot: "/tmp/ci-agent",
      defaultBranch: "main",
    };
    const mounts = runnerVolumeMountsForTask(
      { id: "task-1", project: { id: 1, pathWithNamespace: "g/p" } } as never,
      config,
      [],
      { agent: "codex" },
    );
    expect(mounts.some((mount) => mount.destination.startsWith("/run/ci-agent/artifact"))).toBe(false);
    expect(artifactBlobsVolumeMount(config)).toBeUndefined();
  });

  it("does not duplicate codex home mounts when no compatibility target is needed", () => {
    const config: AppConfig = {
      port: 8787,
      publicBaseUrl: "http://localhost:8787",
      gitlabUrl: "https://gitlab.example",
      gitlabToken: "token",
      botUsername: "labmate",
      agentGitUserName: "dev-agent-bot",
      agentGitUserEmail: "dev-agent@users.noreply.github.com",
      ignoredUsers: [],
      mrAutoFixEnabled: true,
      defaultAgent: "codex",
      runnerImage: "runner:latest",
      workspaceRoot: "/tmp/ci-agent",
      defaultBranch: "main",
      codexHomeHost: "/run/secrets/codex-home",
      codexHome: "/run/secrets/codex-home",
    };

    expect(runnerVolumeMounts(config, { agent: "codex" })).toEqual([
      { source: "/run/secrets/codex-home", destination: "/run/secrets/codex-home", readOnly: false },
    ]);
    expect(runnerVolumeMounts({ ...config, codexHomeHost: "codex-home" }, { agent: "codex" })).toEqual([
      { source: "codex-home", destination: "/run/secrets/codex-home", readOnly: false },
    ]);
    expect(runnerVolumeMounts({ ...config, codexHomeHost: undefined }, { agent: "codex" })).toEqual([]);
  });

  it("does not mount pnpm store cache when the host path is unset", () => {
    const config: AppConfig = {
      port: 8787,
      publicBaseUrl: "http://localhost:8787",
      gitlabUrl: "https://gitlab.example",
      gitlabToken: "token",
      botUsername: "labmate",
      agentGitUserName: "dev-agent-bot",
      agentGitUserEmail: "dev-agent@users.noreply.github.com",
      ignoredUsers: [],
      mrAutoFixEnabled: true,
      defaultAgent: "codex",
      runnerImage: "runner:latest",
      workspaceRoot: "/tmp/ci-agent",
      defaultBranch: "main",
      pnpmStoreDir: "/pnpm-store",
    };

    expect(runnerEnvForMergeRequest(config)).not.toHaveProperty("PNPM_STORE_DIR");
    expect(runnerEnvForMergeRequest(config)).not.toHaveProperty("NPM_CONFIG_STORE_DIR");
    expect(runnerEnvForMergeRequest({ ...config, codegraphInstallEnabled: false, codegraphInitEnabled: false }))
      .toMatchObject({
        CODEGRAPH_TELEMETRY: "0",
        CODEGRAPH_INSTALL_ENABLED: "0",
        CODEGRAPH_INIT_ENABLED: "0",
      });
    expect(runnerEnvForIssue(config)).not.toHaveProperty("PNPM_STORE_DIR");
    expect(runnerEnvForIssue(config)).not.toHaveProperty("NPM_CONFIG_STORE_DIR");
    expect(runnerVolumeMounts(config, { agent: "codex" })).toEqual([]);
  });

  it("adds a per-task browser artifact directory only for task runner env", () => {
    const config: AppConfig = {
      port: 8787,
      publicBaseUrl: "http://localhost:8787",
      gitlabUrl: "https://gitlab.example",
      gitlabToken: "token",
      botUsername: "labmate",
      agentGitUserName: "dev-agent-bot",
      agentGitUserEmail: "dev-agent@users.noreply.github.com",
      ignoredUsers: [],
      mrAutoFixEnabled: true,
      defaultAgent: "codex",
      runnerImage: "runner:latest",
      workspaceRoot: "/tmp/ci-agent",
      defaultBranch: "main",
      browserArtifactRoot: "/artifacts",
    };

    expect(runnerEnvForIssue(config)).not.toHaveProperty("BROWSER_TASK_ARTIFACT_DIR");
    expect(runnerEnvForTask({
      id: "task-1",
      issue: { iid: 33 },
      project: { id: 1, pathWithNamespace: "group/project" },
    } as never, config)).toMatchObject({
      BROWSER_TASK_ARTIFACT_DIR: "/artifacts/task-1",
    });
  });

  it("injects only the manifest path, never artifact credentials", () => {
    const config: AppConfig = {
      port: 8787,
      publicBaseUrl: "http://localhost:8787",
      gitlabUrl: "https://gitlab.example",
      gitlabToken: "token",
      botUsername: "labmate",
      agentGitUserName: "dev-agent-bot",
      agentGitUserEmail: "dev-agent@users.noreply.github.com",
      ignoredUsers: [],
      mrAutoFixEnabled: false,
      defaultAgent: "codex",
      runnerImage: "runner:latest",
      workspaceRoot: "/tmp/ci-agent",
      defaultBranch: "main",
      artifactRoot: "/opt/fe-agent/artifacts",
    };
    const env = runnerEnvForTask({
      id: "task-1",
      trigger: "MERGE_REQUEST_REVIEW",
      status: "RUNNING",
      project: { id: 1, pathWithNamespace: "g/p" },
      agent: "codex",
      dedupeKey: "d",
      payload: {},
      createdAt: new Date().toISOString(),
    } as never, config);
    expect(env.AGENT_CAPABILITIES_FILE).toBeUndefined();

    // Design sources arrive via the read-only blob mount, so no bearer token or
    // service URL should ever reach a runner.
    const withPins = artifactCapabilitiesEnv("/caps/agent-capabilities.json");
    expect(withPins).toEqual({ AGENT_CAPABILITIES_FILE: "/caps/agent-capabilities.json" });
    expect(artifactCapabilitiesEnv(undefined)).toEqual({});
  });
});

describe("credential scope mounts", () => {
  const baseConfig: AppConfig = {
    port: 8787,
    publicBaseUrl: "http://localhost:8787",
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "token",
    botUsername: "labmate",
    agentGitUserName: "dev-agent-bot",
    agentGitUserEmail: "dev-agent@users.noreply.github.com",
    ignoredUsers: [],
    mrAutoFixEnabled: true,
    defaultAgent: "codex",
    runnerImage: "runner:latest",
    workspaceRoot: "/tmp/ci-agent",
    defaultBranch: "main",
    codexHomeHost: "/opt/fe-agent/secrets/codex-home",
    claudeConfigHost: "/opt/fe-agent/secrets/claude",
    opencodeConfigHost: "/opt/fe-agent/secrets/opencode",
    cursorConfigHost: "/opt/fe-agent/secrets/cursor",
    codexExecutableHost: "/host/bin/codex",
    codexExecutable: "/usr/local/bin/codex",
    pnpmStoreHost: "/opt/fe-agent/pnpm-store",
    pnpmStoreDir: "/pnpm-store",
  };

  // The global mount set: four credential dirs plus the codex host-path alias.
  // Every unwired retained path must match it byte for byte.
  const globalMounts = [
    { source: "/opt/fe-agent/secrets/codex-home", destination: "/run/secrets/codex-home", readOnly: false },
    {
      source: "/opt/fe-agent/secrets/codex-home",
      destination: "/opt/fe-agent/secrets/codex-home",
      readOnly: false,
    },
    { source: "/opt/fe-agent/secrets/claude", destination: "/run/secrets/claude", readOnly: false },
    { source: "/opt/fe-agent/secrets/opencode", destination: "/run/secrets/opencode", readOnly: false },
    { source: "/opt/fe-agent/secrets/cursor", destination: "/run/secrets/cursor", readOnly: false },
    { source: "/host/bin/codex", destination: "/usr/local/bin/codex" },
    { source: "/opt/fe-agent/pnpm-store", destination: "/pnpm-store", readOnly: false },
  ];

  it("maps each agent to one RW credential mount", () => {
    expect(credentialMounts("codex", "/hosts/codex", baseConfig)).toEqual([
      { source: "/hosts/codex", destination: "/run/secrets/codex-home", readOnly: false },
    ]);
    expect(credentialMounts("claude", "/hosts/claude", baseConfig)).toEqual([
      { source: "/hosts/claude", destination: "/run/secrets/claude", readOnly: false },
    ]);
    expect(credentialMounts("opencode", "/hosts/opencode", baseConfig)).toEqual([
      { source: "/hosts/opencode", destination: "/run/secrets/opencode", readOnly: false },
    ]);
    expect(credentialMounts("cursor", "/hosts/cursor", baseConfig)).toEqual([
      { source: "/hosts/cursor", destination: "/run/secrets/cursor", readOnly: false },
    ]);
    const overridden: AppConfig = {
      ...baseConfig,
      codexHome: "/custom/codex",
      claudeConfigDir: "/custom/claude",
      opencodeConfigDir: "/custom/opencode",
      cursorConfigDir: "/custom/cursor",
    };
    expect(credentialMounts("codex", "/hosts/codex", overridden)[0]?.destination).toBe("/custom/codex");
    expect(credentialMounts("claude", "/hosts/claude", overridden)[0]?.destination).toBe("/custom/claude");
    expect(credentialMounts("opencode", "/hosts/opencode", overridden)[0]?.destination).toBe("/custom/opencode");
    expect(credentialMounts("cursor", "/hosts/cursor", overridden)[0]?.destination).toBe("/custom/cursor");
  });

  it("returns no credential mount when the host dir is unset or empty", () => {
    expect(credentialMounts("codex", undefined, baseConfig)).toEqual([]);
    expect(credentialMounts("claude", "", baseConfig)).toEqual([]);
  });

  it("never emits the codex host-path alias, even when host equals destination", () => {
    expect(credentialMounts("codex", "/run/secrets/codex-home", baseConfig)).toEqual([
      { source: "/run/secrets/codex-home", destination: "/run/secrets/codex-home", readOnly: false },
    ]);
    expect(credentialMounts("codex", "/opt/fe-agent/secrets/codex-home", baseConfig)).toEqual([
      {
        source: "/opt/fe-agent/secrets/codex-home",
        destination: "/run/secrets/codex-home",
        readOnly: false,
      },
    ]);
  });

  it("reads the global host dir per agent", () => {
    expect(globalCredentialHostDir("codex", baseConfig)).toBe("/opt/fe-agent/secrets/codex-home");
    expect(globalCredentialHostDir("claude", baseConfig)).toBe("/opt/fe-agent/secrets/claude");
    expect(globalCredentialHostDir("opencode", baseConfig)).toBe("/opt/fe-agent/secrets/opencode");
    expect(globalCredentialHostDir("cursor", baseConfig)).toBe("/opt/fe-agent/secrets/cursor");
    expect(globalCredentialHostDir("claude", { ...baseConfig, claudeConfigHost: undefined })).toBeUndefined();
  });

  it("mounts only the task agent's credential dir in enforce mode", () => {
    const config: AppConfig = { ...baseConfig };
    expect(runnerVolumeMounts(config, { agent: "claude" })).toEqual([
      { source: "/opt/fe-agent/secrets/claude", destination: "/run/secrets/claude", readOnly: false },
      { source: "/host/bin/codex", destination: "/usr/local/bin/codex" },
      { source: "/opt/fe-agent/pnpm-store", destination: "/pnpm-store", readOnly: false },
    ]);
    expect(runnerVolumeMounts(config, { agent: "opencode" })).toEqual([
      { source: "/opt/fe-agent/secrets/opencode", destination: "/run/secrets/opencode", readOnly: false },
      { source: "/host/bin/codex", destination: "/usr/local/bin/codex" },
      { source: "/opt/fe-agent/pnpm-store", destination: "/pnpm-store", readOnly: false },
    ]);
    expect(runnerVolumeMounts(config, { agent: "cursor" })).toEqual([
      { source: "/opt/fe-agent/secrets/cursor", destination: "/run/secrets/cursor", readOnly: false },
      { source: "/host/bin/codex", destination: "/usr/local/bin/codex" },
      { source: "/opt/fe-agent/pnpm-store", destination: "/pnpm-store", readOnly: false },
    ]);
    const codexMounts = runnerVolumeMounts(config, { agent: "codex" });
    expect(codexMounts).toEqual([
      { source: "/opt/fe-agent/secrets/codex-home", destination: "/run/secrets/codex-home", readOnly: false },
      { source: "/host/bin/codex", destination: "/usr/local/bin/codex" },
      { source: "/opt/fe-agent/pnpm-store", destination: "/pnpm-store", readOnly: false },
    ]);
    expect(codexMounts).not.toContainEqual({
      source: "/opt/fe-agent/secrets/codex-home",
      destination: "/opt/fe-agent/secrets/codex-home",
      readOnly: false,
    });
  });

  it("uses the wired credential injection host dir over the global fallback in enforce mode", () => {
    const config: AppConfig = { ...baseConfig };
    expect(
      runnerVolumeMounts(config, {
        agent: "claude",
        credentialInjection: { hostDir: "/credentials/cred-1" },
      })[0],
    ).toEqual({ source: "/credentials/cred-1", destination: "/run/secrets/claude", readOnly: false });
  });

  it("emits no credential mount when the caller is wired but has no host dir", () => {
    const config: AppConfig = { ...baseConfig };
    for (const agent of ["codex", "claude", "opencode", "cursor"] as const) {
      const mounts = runnerVolumeMounts(config, { agent, credentialInjection: { hostDir: undefined } });
      for (const other of ["codex", "claude", "opencode", "cursor"] as const) {
        expect(mounts.map((mount) => mount.destination)).not.toContain(credentialContainerDir(other, config));
      }
      expect(mounts.map((mount) => mount.source)).not.toContain(baseConfig.codexHomeHost);
      expect(mounts.map((mount) => mount.source)).not.toContain(baseConfig.claudeConfigHost);
      expect(mounts.map((mount) => mount.source)).not.toContain(baseConfig.opencodeConfigHost);
      expect(mounts.map((mount) => mount.source)).not.toContain(baseConfig.cursorConfigHost);
      expect(mounts).toEqual([
        { source: "/host/bin/codex", destination: "/usr/local/bin/codex" },
        { source: "/opt/fe-agent/pnpm-store", destination: "/pnpm-store", readOnly: false },
      ]);
    }
    const task = { id: "task-1", project: { id: 42, pathWithNamespace: "g/p" } } as never;
    expect(
      runnerVolumeMountsForTask(task, config, [], {
        agent: "claude",
        credentialInjection: { hostDir: undefined },
      }).map((mount) => mount.destination),
    ).not.toContain(credentialContainerDir("claude", config));
  });

  it("still falls back to the global dir when the caller is not wired at all", () => {
    const config: AppConfig = { ...baseConfig };
    expect(runnerVolumeMounts(config, { agent: "claude" })[0]).toEqual({
      source: "/opt/fe-agent/secrets/claude",
      destination: "/run/secrets/claude",
      readOnly: false,
    });
  });

  it("narrows the retained mount set once a credential injection is wired", () => {
    const config: AppConfig = { ...baseConfig };
    const task = {
      id: "task-1",
      project: { id: 42, pathWithNamespace: "g/p" },
      mergeRequest: { iid: 7, sourceBranch: "feat" },
    } as never;
    const mounts = runnerVolumeMountsForMergeRequestLifecycle(task, config, [], {
      agent: "claude",
      credentialInjection: { hostDir: "/credentials/cred-1" },
    });
    expect(mounts.filter((mount) => mount.source.startsWith("/credentials/"))).toEqual([
      { source: "/credentials/cred-1", destination: "/run/secrets/claude", readOnly: false },
    ]);
    expect(mounts.map((mount) => mount.source)).not.toContain("/opt/fe-agent/secrets/codex-home");
    expect(mounts.map((mount) => mount.source)).not.toContain("/opt/fe-agent/secrets/opencode");
  });

  it("keeps the retained mount set for callers that are not wired", () => {
    const config: AppConfig = { ...baseConfig };
    const task = {
      id: "task-1",
      project: { id: 42, pathWithNamespace: "g/p" },
      mergeRequest: { iid: 7, sourceBranch: "feat" },
    } as never;
    expect(
      runnerVolumeMountsForMergeRequestLifecycle(task, config, [], {
        agent: "claude",
      }).slice(0, globalMounts.length),
    ).toEqual(globalMounts);
  });

  it("keeps the four credential dir env vars without an injection", () => {
    {
      const config: AppConfig = { ...baseConfig };
      for (const env of [
        runnerEnvForMergeRequest(config),
        runnerEnvForIssue(config),
        runnerEnvForSession(config, { accessToken: "t", username: "u" }),
        runnerEnvForTask({ id: "t1", project: { id: 1, pathWithNamespace: "g/p" } } as never, config),
      ]) {
        expect(env.CODEX_HOME).toBe(credentialContainerDir("codex", config));
        expect(env.CLAUDE_CONFIG_DIR).toBe(credentialContainerDir("claude", config));
        expect(env.OPENCODE_CONFIG_DIR).toBe(credentialContainerDir("opencode", config));
        expect(env.CURSOR_CONFIG_DIR).toBe(credentialContainerDir("cursor", config));
      }
    }
  });

  it("narrows the config dir env to the injected agent in enforce mode", () => {
    const config: AppConfig = { ...baseConfig };
    const env = runnerEnvForMergeRequest(config, {
      credentialId: "cred-1",
      agent: "claude",
      method: "oauth",
      hostDir: "/credentials/cred-1",
    });
    expect(env.CLAUDE_CONFIG_DIR).toBe(credentialContainerDir("claude", config));
    expect(env.CODEX_HOME).toBeUndefined();
    expect(env.OPENCODE_CONFIG_DIR).toBeUndefined();
    expect(env.CURSOR_CONFIG_DIR).toBeUndefined();
  });

  it("drops all four config dir env vars for a copilot injection", () => {
    const config: AppConfig = { ...baseConfig };
    const env = runnerEnvForMergeRequest(config, {
      credentialId: "cred-1",
      agent: "claude",
      method: "copilot",
    });
    const baseline = runnerEnvForMergeRequest(config);
    const {
      CODEX_HOME: _codex,
      CLAUDE_CONFIG_DIR: _claude,
      OPENCODE_CONFIG_DIR: _opencode,
      CURSOR_CONFIG_DIR: _cursor,
      ...rest
    } = baseline;
    expect(env).toEqual(rest);
  });

  it("keeps all four credential dirs for retained containers even in enforce mode", () => {
    const config: AppConfig = { ...baseConfig };
    for (const agent of ["codex", "claude", "opencode", "cursor"] as const) {
      expect(runnerVolumeMounts(config, { agent, retained: true })).toEqual(globalMounts);
    }
  });

  it("drops the credential mount entirely when the agent has no host dir in enforce mode", () => {
    const config: AppConfig = {
      ...baseConfig,
      claudeConfigHost: undefined,
    };
    expect(runnerVolumeMounts(config, { agent: "claude" })).toEqual([
      { source: "/host/bin/codex", destination: "/usr/local/bin/codex" },
      { source: "/opt/fe-agent/pnpm-store", destination: "/pnpm-store", readOnly: false },
    ]);
  });

  it("mounts the per-task proxy token file read-only, and only on ephemeral runs (#82 P3-3)", () => {
    const config: AppConfig = { ...baseConfig };
    const task = {
      id: "task-1",
      project: { id: 42, pathWithNamespace: "g/p" },
      mergeRequest: { iid: 7, sourceBranch: "feat" },
    } as never;
    const withToken = { agent: "claude" as const, proxyTokenFile: "/host/creds/.proxy-tokens/task-1/proxy-token" };

    expect(runnerVolumeMountsForTask(task, config, [], withToken)).toEqual([
      ...runnerVolumeMountsForTask(task, config, [], { agent: "claude" }),
      { source: "/host/creds/.proxy-tokens/task-1/proxy-token", destination: "/run/ci-agent/proxy-token", readOnly: true },
    ]);
    // retained 容器的挂载集合必须跨任务恒定，否则 exact-set 比对每次都判 mismatch。
    expect(runnerVolumeMountsForMergeRequestLifecycle(task, config, [], withToken))
      .toEqual(runnerVolumeMountsForMergeRequestLifecycle(task, config, [], { agent: "claude" }));
    expect(runnerVolumeMounts(config, withToken)).toEqual(runnerVolumeMounts(config, { agent: "claude" }));
    expect(managedMountDestinations(config)).not.toContain("/run/ci-agent/proxy-token");
  });

  it("narrows ephemeral task mounts but never the merge request lifecycle mounts", () => {
    const config: AppConfig = {
      ...baseConfig,
      browserArtifactRoot: "/opt/fe-agent/browser-artifacts",
    };
    const task = {
      id: "task-1",
      project: { id: 42, pathWithNamespace: "g/p" },
      mergeRequest: { iid: 7, sourceBranch: "feat" },
    } as never;
    const extra = [{ source: "/extra", destination: "/extra" }];

    const ephemeral = runnerVolumeMountsForTask(task, config, extra, { agent: "claude" });
    expect(ephemeral).toEqual([
      { source: "/opt/fe-agent/secrets/claude", destination: "/run/secrets/claude", readOnly: false },
      { source: "/host/bin/codex", destination: "/usr/local/bin/codex" },
      { source: "/opt/fe-agent/pnpm-store", destination: "/pnpm-store", readOnly: false },
      {
        source: "/opt/fe-agent/browser-artifacts/mr/42/7/task-1",
        destination: "/opt/fe-agent/browser-artifacts/mr/42/7/task-1",
        readOnly: false,
      },
      { source: "/extra", destination: "/extra" },
    ]);

    const retained = runnerVolumeMountsForMergeRequestLifecycle(task, config, extra, { agent: "claude" });
    expect(retained).toEqual([
      ...globalMounts,
      {
        source: "/opt/fe-agent/browser-artifacts/mr/42/7",
        destination: "/opt/fe-agent/browser-artifacts/mr/42/7",
        readOnly: false,
      },
      { source: "/extra", destination: "/extra" },
    ]);
    // A caller passing retained: false must not be able to narrow a retained
    // container's mounts — the two retained paths have to agree or they would
    // recreate each other's containers.
    expect(runnerVolumeMountsForMergeRequestLifecycle(task, config, extra, {
      agent: "claude",
      retained: false,
    })).toEqual(retained);
  });

  it("keeps the codex alias out of the enforce variant of the deduplicated host path", () => {
    const config: AppConfig = {
      ...baseConfig,
      claudeConfigHost: undefined,
      opencodeConfigHost: undefined,
      codexExecutableHost: undefined,
      pnpmStoreHost: undefined,
      codexHomeHost: "/opt/fe-agent/secrets/codex-home",
    };
    expect(runnerVolumeMounts(config, { agent: "codex" })).toEqual([
      { source: "/opt/fe-agent/secrets/codex-home", destination: "/run/secrets/codex-home", readOnly: false },
    ]);
  });

  it("derives the runner env credential dirs from credentialContainerDir", () => {
    const config: AppConfig = {
      ...baseConfig,
      codexHome: "/custom/codex",
      claudeConfigDir: "/custom/claude",
      opencodeConfigDir: "/custom/opencode",
      cursorConfigDir: "/custom/cursor",
    };
    const env = runnerEnvForMergeRequest(config);
    expect(env.CODEX_HOME).toBe(credentialContainerDir("codex", config));
    expect(env.CLAUDE_CONFIG_DIR).toBe(credentialContainerDir("claude", config));
    expect(env.OPENCODE_CONFIG_DIR).toBe(credentialContainerDir("opencode", config));
    expect(env.CURSOR_CONFIG_DIR).toBe(credentialContainerDir("cursor", config));
    expect(runnerEnvForMergeRequest(baseConfig).CODEX_HOME)
      .toBe(credentialContainerDir("codex", baseConfig));
    expect(credentialContainerDir("codex", baseConfig)).toBe("/run/secrets/codex-home");
    expect(credentialContainerDir("claude", baseConfig)).toBe("/run/secrets/claude");
    expect(credentialContainerDir("opencode", baseConfig)).toBe("/run/secrets/opencode");
    expect(credentialContainerDir("cursor", baseConfig)).toBe("/run/secrets/cursor");
  });

  it("adds the injected agent's credential dir to managedMountDestinations only when an injection is wired", () => {
    const baseline = ["/run/ci-agent/skill-store", "/run/ci-agent/artifact-caps", "/run/ci-agent/artifact-blobs"];
    const injection = {
      credentialId: "cred-1",
      agent: "claude" as const,
      method: "apikey" as const,
      hostDir: "/credentials/cred-1",
    };
    const enforce: AppConfig = { ...baseConfig, skillStoreRoot: "/opt/fe-agent/skill-store" };
    expect(managedMountDestinations(enforce)).toEqual(baseline);
    for (const agent of ["codex", "claude", "opencode", "cursor"] as const) {
      expect(managedMountDestinations(enforce, { ...injection, agent })).toEqual([
        ...baseline,
        credentialContainerDir(agent, enforce),
      ]);
    }
  });

  it("narrows the merge request env to the injected agent under enforce", () => {
    const enforce: AppConfig = { ...baseConfig };
    const injection = {
      credentialId: "cred-1",
      agent: "claude" as const,
      method: "apikey" as const,
      hostDir: "/credentials/cred-1",
    };
    expect(runnerEnvForMergeRequest(enforce, injection)).toMatchObject({
      CLAUDE_CONFIG_DIR: "/run/secrets/claude",
    });
    expect(runnerEnvForMergeRequest(enforce, injection).CODEX_HOME).toBeUndefined();
    expect(runnerEnvForMergeRequest(enforce, injection).OPENCODE_CONFIG_DIR).toBeUndefined();
    expect(runnerEnvForMergeRequest(enforce, injection).CURSOR_CONFIG_DIR).toBeUndefined();
    // copilot 没有凭证目录：一个变量都不该给，更不能回落全局目录。
    const copilot = { credentialId: "cred-2", agent: "codex" as const, method: "copilot" as const };
    expect(runnerEnvForMergeRequest(enforce, copilot).CODEX_HOME).toBeUndefined();
  });
});

/**
 * 读写同源锁：读 Codex rollout 的目录必须恒等于本次运行挂进容器的那个目录。
 * 两者分叉时 native-resume 永远 not_found、promote 永远落空，而且没有任何用例会发现。
 * 配置刻意让 `credentialsRoot === credentialsRootHost`、`codexHome === codexHomeHost`，
 * 好让 server 侧目录与挂载源路径可以直接比较。
 */
describe("codex history dir tracks the mounted credential dir", () => {
  const config = {
    codexHome: "/opt/secrets/codex-home",
    codexHomeHost: "/opt/secrets/codex-home",
    claudeConfigHost: "/opt/secrets/claude",
    opencodeConfigHost: "/opt/secrets/opencode",
    credentialsRoot: "/opt/secrets/credentials",
    credentialsRootHost: "/opt/secrets/credentials",
  } as unknown as AppConfig;

  const injection: CredentialInjection = {
    credentialId: "cred-a",
    agent: "codex",
    method: "oauth",
    hostDir: "/opt/secrets/credentials/cred-a",
    serverDir: "/opt/secrets/credentials/cred-a",
  };
  const copilot: CredentialInjection = { credentialId: "cred-c", agent: "codex", method: "copilot" };

  const mountSources = (retained: boolean, inj?: CredentialInjection) =>
    runnerVolumeMounts({ ...config }, {
      agent: "codex",
      retained,
      ...(inj ? { credentialInjection: { hostDir: inj.hostDir } } : {}),
    }).map((mount) => mount.source);

  it("never names a directory the container did not mount, across the whole (retained, injection) matrix", () => {
    for (const retained of [false, true]) {
      for (const inj of [undefined, injection, copilot]) {
        const scoped = { ...config } as AppConfig;
        const historyDir = codexHistoryDirForRun(scoped, inj, { retained });
        if (!historyDir) continue;
        expect(mountSources(retained, inj), `${retained}/${inj?.method}`)
          .toContain(historyDir);
      }
    }
  });

  it("narrows a wired retained enforce container for both reads and mounts, and keeps an unwired one global", () => {
    const enforce = { ...config } as AppConfig;
    expect(codexHistoryDirForRun(enforce, injection, { retained: true })).toBe(injection.serverDir);
    expect(mountSources(true, injection)).not.toContain(config.codexHome);
    expect(codexHistoryDirForRun(enforce, undefined, { retained: true })).toBe(config.codexHome);
    expect(mountSources(true, undefined)).toContain(config.codexHome);
  });

});
