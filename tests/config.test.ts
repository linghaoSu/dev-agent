import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";

import { DEFAULT_REVIEW_VIEW_CONFIG, DEFAULT_SKILL_STORE_ROOT, deprecatedReviewViewEnv, isReviewViewEnabledForProject, ISSUE_PLAN_TRIGGER_LABELS, ISSUE_PLANNED_IMPLEMENTATION_LABELS, loadConfig } from "../apps/server/src/config.ts";
import { createAgentRunner } from "../apps/server/src/runner-backend.ts";
import { axControlClientOptions, axGuestAuthWarning, axGuestClientOptions } from "../apps/server/src/runtime/ax/client-options.ts";
import { DEFAULT_CREDENTIALS_ROOT } from "../apps/server/src/credential-dirs.ts";
import { patternRedactionEnabled } from "../apps/server/src/credential-redaction.ts";
import { usesDockerPlaywright } from "../apps/server/src/docker-playwright-preview.ts";
import { isolatedCodexIssueBinding, isolatedCodexOAuthIssue } from "../apps/server/src/runtime/docker/task-runtime.ts";
import { payloadWithRunnerRoute } from "../apps/server/src/runner-route.ts";
import { makeWebTask } from "./helpers/web-task.ts";

describe("server config", () => {
  it("validates the deployment proxy and keeps Playwright origins scoped to numeric projects", () => {
    expect(loadConfig({}).playwrightBrowser).toBeUndefined();
    const load = (proxyUrl: string, projectOrigins: Record<string, string[]>) => loadConfig({
      PLAYWRIGHT_BROWSER_POLICY: JSON.stringify({ proxyUrl, projectOrigins }),
    }).playwrightBrowser;
    expect(load("http://proxy.example:3128", {
      123: ["https://preview.example/", "https://preview.example"],
      456: ["https://other.example"],
    })).toEqual({
      proxyUrl: "http://proxy.example:3128",
      projectOrigins: { 123: ["https://preview.example"], 456: ["https://other.example"] },
    });
    expect(() => load("http://user:secret@proxy.example", { 123: ["https://preview.example"] }))
      .toThrow(/^PLAYWRIGHT_BROWSER_POLICY requires/);
    expect(() => load("http://proxy.example", { "*": ["https://preview.example"] }))
      .toThrow(/^PLAYWRIGHT_BROWSER_POLICY requires/);
    expect(() => load("http://proxy.example", { 123: ["https://preview.example/path"] }))
      .toThrow(/^PLAYWRIGHT_BROWSER_POLICY requires/);
  });

  it("keeps mandatory bot co-author by default and accepts only an explicit forbid policy", () => {
    expect(loadConfig({}).agentGitCoAuthorPolicy).toBe("required");
    expect(loadConfig({ CI_AGENT_GIT_COAUTHOR_POLICY: "forbid" }).agentGitCoAuthorPolicy).toBe("forbid");
    for (const value of ["", "false", "optional", "typo"]) {
      expect(() => loadConfig({ CI_AGENT_GIT_COAUTHOR_POLICY: value })).toThrow("CI_AGENT_GIT_COAUTHOR_POLICY");
    }
  });

  it("reads the Go hover download settings: empty is the default, GOPRIVATE=off turns it off (§18.8.11)", () => {
    expect(loadConfig({}).reviewViewHover).toMatchObject({ goProxy: "https://proxy.golang.org,direct", goPrivate: "gitlab.com", goSumDb: "" });
    expect(loadConfig({ REVIEW_VIEW_HOVER_GOPROXY: "", REVIEW_VIEW_HOVER_GOPRIVATE: "", REVIEW_VIEW_HOVER_GOSUMDB: "" }).reviewViewHover)
      .toMatchObject({ goProxy: "https://proxy.golang.org,direct", goPrivate: "gitlab.com", goSumDb: "" });
    expect(
      loadConfig({ REVIEW_VIEW_HOVER_GOPROXY: "https://proxy.example,direct", REVIEW_VIEW_HOVER_GOPRIVATE: "off", REVIEW_VIEW_HOVER_GOSUMDB: "sum.golang.google.cn" })
        .reviewViewHover,
    ).toMatchObject({ goProxy: "https://proxy.example,direct", goPrivate: "", goSumDb: "sum.golang.google.cn" });
  });

  it("loads and validates the console documentation URL", () => {
    const defaultUrl = "https://github.com/linghaoSu/dev-agent";
    expect(loadConfig({}).docsUrl).toBe(defaultUrl);
    expect(loadConfig({ DOCS_URL: "   " }).docsUrl).toBe(defaultUrl);
    expect(loadConfig({ DOCS_URL: " https://docs.example.test/guide " }).docsUrl).toBe("https://docs.example.test/guide");
    expect(loadConfig({ DOCS_URL: "http://docs.example.test" }).docsUrl).toBe("http://docs.example.test/");
    expect(() => loadConfig({ DOCS_URL: "not a URL" })).toThrow("DOCS_URL must be a valid HTTP(S) URL");
    expect(() => loadConfig({ DOCS_URL: "javascript:alert(1)" })).toThrow("DOCS_URL must use http: or https:");
  });

  it("keeps Artifact Service opt-in and loads its GitLab manager usernames", () => {
    expect(loadConfig({})).toMatchObject({
      artifactRoot: undefined,
      artifactManagerUsers: [],
      artifactAllowHttp: false,
    });
    expect(loadConfig({ ARTIFACT_ROOT: "   " }).artifactRoot).toBeUndefined();

    const configured = loadConfig({
      ARTIFACT_ROOT: " /opt/fe-agent/artifacts ",
      ARTIFACT_MANAGER_USERS: "[\" alice \",\"bob\",\"\"]",
      ARTIFACT_ALLOW_HTTP: "1",
      // Retired hostname and byte-limit settings must not affect runtime configuration.
      ARTIFACT_URL_ALLOWLIST: "legacy.example.test",
      ARTIFACT_FETCH_MAX_BYTES: "1",
    });
    expect(configured).toMatchObject({
      artifactRoot: "/opt/fe-agent/artifacts",
      artifactManagerUsers: ["alice", "bob"],
      artifactAllowHttp: true,
    });
    expect(configured).not.toHaveProperty("artifactUrlAllowlist");
    expect(configured).not.toHaveProperty("artifactMaxBytes");
  });

  it("uses the current bot variables when a removed name is also set", () => {
    const config = loadConfig({
      GITLAB_FE_PR_TOKEN: "new-token",
      GITLAB_FE_PR_TOKEN_NAME: "new-bot",
      GITLAB_TOKEN: "old-token",
      BOT_USERNAME: "old-bot",
      MR_REVIEW_TRIGGER: "assignee",
      MR_REVIEW_TRIGGER_FIELD: "reviewer",
      PLANNOTATOR_MODE: "remote",
      PLANNOTATOR_ANNOTATION_MODE: "local",
    });

    expect(config.gitlabToken).toBe("new-token");
    expect(config.botUsername).toBe("new-bot");
    expect(config.mergeRequestReviewTrigger).toBe("assignee");
    expect(config.plannotatorMode).toBe("remote");
  });

  it.each([
    ["GITLAB_TOKEN", "GITLAB_FE_PR_TOKEN"],
    ["BOT_USERNAME", "GITLAB_FE_PR_TOKEN_NAME"],
    ["MR_REVIEW_TRIGGER_FIELD", "MR_REVIEW_TRIGGER"],
    ["PLANNOTATOR_ANNOTATION_MODE", "PLANNOTATOR_MODE"],
    ["CODEX_BIN", "CODEX_EXECUTABLE"],
    ["CODEX_BIN_HOST", "CODEX_EXECUTABLE_HOST"],
    ["CLAUDE_BIN", "CLAUDE_EXECUTABLE"],
    ["CLAUDE_BIN_HOST", "CLAUDE_EXECUTABLE_HOST"],
    ["OPENCODE_BIN", "OPENCODE_EXECUTABLE"],
    ["OPENCODE_BIN_HOST", "OPENCODE_EXECUTABLE_HOST"],
  ])("refuses to start when only the removed name %s is set, naming %s", (retired, current) => {
    expect(() => loadConfig({ [retired]: "x" })).toThrow(`${retired} → set ${current} instead`);
  });

  it("uses the *_EXECUTABLE names when a removed *_BIN name is also set", () => {
    const config = loadConfig({ CODEX_EXECUTABLE: "/opt/codex", CODEX_BIN: "/old/codex", CLAUDE_EXECUTABLE_HOST: "/host/claude", CLAUDE_BIN_HOST: "/old/claude" });
    expect(config.codexExecutable).toBe("/opt/codex");
    expect(config.claudeExecutableHost).toBe("/host/claude");
  });

  it("lists every removed name that is set alone", () => {
    expect(() => loadConfig({ GITLAB_TOKEN: "t", BOT_USERNAME: "b" }))
      .toThrow("GITLAB_TOKEN → set GITLAB_FE_PR_TOKEN instead; BOT_USERNAME → set GITLAB_FE_PR_TOKEN_NAME instead");
  });

  it("loads fixed agent Git commit identity with defaults and overrides", () => {
    expect(loadConfig({})).toMatchObject({
      agentGitUserName: "dev-agent-bot",
      agentGitUserEmail: "dev-agent@users.noreply.github.com",
    });

    expect(loadConfig({
      CI_AGENT_GIT_USER_NAME: "Team Copilot",
      CI_AGENT_GIT_USER_EMAIL: "team-copilot@example.test",
    })).toMatchObject({
      agentGitUserName: "Team Copilot",
      agentGitUserEmail: "team-copilot@example.test",
    });

    expect(loadConfig({
      CI_AGENT_GIT_USER_NAME: " ",
      CI_AGENT_GIT_USER_EMAIL: "",
    })).toMatchObject({
      agentGitUserName: "dev-agent-bot",
      agentGitUserEmail: "dev-agent@users.noreply.github.com",
    });
  });

  it("defaults automatic MR review triggers to reviewers and accepts assignee compatibility mode", () => {
    expect(loadConfig({}).mergeRequestReviewTrigger).toBe("reviewer");
    expect(loadConfig({ MR_REVIEW_TRIGGER: "assignee" }).mergeRequestReviewTrigger).toBe("assignee");
    expect(loadConfig({ MR_REVIEW_TRIGGER: "unknown" }).mergeRequestReviewTrigger).toBe("reviewer");
  });

  it("keeps bot reviewer auto-assignment off by default and loads optional project allowlists", () => {
    expect(loadConfig({}).autoAssignBotReviewer).toBe(false);
    expect(loadConfig({}).autoAssignBotReviewerProjects).toEqual([]);

    expect(loadConfig({ AUTO_ASSIGN_BOT_REVIEWER: "true" }).autoAssignBotReviewer).toBe(true);
    expect(loadConfig({ AUTO_ASSIGN_BOT_REVIEWER: "1" }).autoAssignBotReviewer).toBe(true);
    expect(loadConfig({ AUTO_ASSIGN_BOT_REVIEWER: "false" }).autoAssignBotReviewer).toBe(false);

    expect(loadConfig({
      AUTO_ASSIGN_BOT_REVIEWER: "true",
      AUTO_ASSIGN_BOT_REVIEWER_PROJECTS: "123,group/project",
    }).autoAssignBotReviewerProjects).toEqual(["123", "group/project"]);
  });

  it("fixes the issue automation labels; the removed variables change nothing", () => {
    expect(ISSUE_PLAN_TRIGGER_LABELS).toEqual(["kind/bug"]);
    expect(ISSUE_PLANNED_IMPLEMENTATION_LABELS).toEqual(["copilot/planned"]);
    expect(loadConfig({
      ISSUE_PLAN_TRIGGER_LABELS: "type/regression",
      ISSUE_PLANNED_IMPLEMENTATION_LABELS: "ready",
    })).toEqual(loadConfig({}));
  });

  it("loads an optional lightweight MR auto-fix decision agent", () => {
    expect(loadConfig({}).autoFixDecisionAgent).toBeUndefined();
    expect(loadConfig({ MR_AUTO_FIX_DECISION_AGENT: "claude" }).autoFixDecisionAgent).toBe("claude");
    expect(loadConfig({ MR_AUTO_FIX_DECISION_AGENT: "opencode" }).autoFixDecisionAgent).toBe("opencode");
    expect(loadConfig({ MR_AUTO_FIX_DECISION_AGENT: "unknown" }).autoFixDecisionAgent).toBeUndefined();
  });

  it("keeps MR auto-fix disabled by default and accepts explicit off values", () => {
    expect(loadConfig({}).mrAutoFixEnabled).toBe(false);

    for (const value of ["false", "0", "no", "off"]) {
      expect(loadConfig({ MR_AUTO_FIX_ENABLED: value }).mrAutoFixEnabled).toBe(false);
      expect(loadConfig({ MR_AUTO_FIX_ENABLED: value.toUpperCase() }).mrAutoFixEnabled).toBe(false);
    }
  });

  it("accepts explicit MR auto-fix on values and falls back to disabled for empty or invalid values", () => {
    for (const value of ["true", "1", "yes", "on"]) {
      expect(loadConfig({ MR_AUTO_FIX_ENABLED: value }).mrAutoFixEnabled).toBe(true);
      expect(loadConfig({ MR_AUTO_FIX_ENABLED: value.toUpperCase() }).mrAutoFixEnabled).toBe(true);
    }

    expect(loadConfig({ MR_AUTO_FIX_ENABLED: "invalid" }).mrAutoFixEnabled).toBe(false);
    expect(loadConfig({ MR_AUTO_FIX_ENABLED: "" }).mrAutoFixEnabled).toBe(false);
  });

  it("keeps the Issue implementation bot reviewer off unless explicitly enabled", () => {
    expect(loadConfig({}).issueImplementationBotReviewerEnabled).toBe(false);
    for (const value of ["true", "1", "yes", "on"]) {
      expect(loadConfig({ ISSUE_IMPLEMENTATION_BOT_REVIEWER_ENABLED: value }).issueImplementationBotReviewerEnabled).toBe(true);
    }
    for (const value of ["false", "0", "no", "off", "invalid", ""]) {
      expect(loadConfig({ ISSUE_IMPLEMENTATION_BOT_REVIEWER_ENABLED: value }).issueImplementationBotReviewerEnabled).toBe(false);
    }
  });

  it("loads MR auto-fix debounce timing with a safe default", () => {
    expect(loadConfig({}).mrAutoFixDebounceMs).toBe(10_000);
    expect(loadConfig({ MR_AUTO_FIX_DEBOUNCE_MS: "0" }).mrAutoFixDebounceMs).toBe(0);
    expect(loadConfig({ MR_AUTO_FIX_DEBOUNCE_MS: "2500" }).mrAutoFixDebounceMs).toBe(2500);
    expect(loadConfig({ MR_AUTO_FIX_DEBOUNCE_MS: "-1" }).mrAutoFixDebounceMs).toBe(10_000);
    expect(loadConfig({ MR_AUTO_FIX_DEBOUNCE_MS: "invalid" }).mrAutoFixDebounceMs).toBe(10_000);
  });

  it("ignores the removed OPERATOR_AUTH_TOKEN while keeping the GitLab webhook secret", () => {
    const config = loadConfig({
      GITLAB_WEBHOOK_SECRET: "gitlab-dummy",
      OPERATOR_AUTH_TOKEN: "operator-dummy",
    });

    expect(config.webhookSecret).toBe("gitlab-dummy");
    expect("operatorAuthToken" in config).toBe(false);
  });

  it("loads GitLab OAuth application and token encryption settings", () => {
    const config = loadConfig({
      GITLAB_OAUTH_CLIENT_ID: "client-id",
      GITLAB_OAUTH_CLIENT_SECRET: "client-secret",
      GITLAB_USER_TOKEN_ENCRYPTION_KEY: "encryption-key",
    });
    expect(config).toMatchObject({
      gitlabOAuthClientId: "client-id",
      gitlabOAuthClientSecret: "client-secret",
      gitlabUserTokenEncryptionKey: "encryption-key",
    });
  });

  it("enables the skill package registry by default with no required settings", () => {
    const config = loadConfig({});
    expect(config).toMatchObject({ skillStoreRoot: DEFAULT_SKILL_STORE_ROOT, skillDirSourcesEnabled: false });
    expect(DEFAULT_SKILL_STORE_ROOT).toBe("/opt/fe-agent/skill-store");
    expect(config).not.toHaveProperty("skillAdminUsers");
    // compose injects "" for an unset SKILL_STORE_ROOT; that means the default, not off.
    expect(loadConfig({ SKILL_STORE_ROOT: "" }).skillStoreRoot).toBe(DEFAULT_SKILL_STORE_ROOT);
    expect(loadConfig({
      SKILL_STORE_ROOT: "/srv/skills",
      SKILL_DIR_SOURCES_ENABLED: "1",
    })).toMatchObject({ skillStoreRoot: "/srv/skills", skillDirSourcesEnabled: true });
  });

  it("fetches npm skill packages from the image's npm mirror unless SKILL_NPM_REGISTRY is set", () => {
    expect(loadConfig({}).skillNpmRegistry).toBe("https://registry.npmjs.org");
    expect(loadConfig({ SKILL_NPM_REGISTRY: "" }).skillNpmRegistry).toBe("https://registry.npmjs.org");
    expect(loadConfig({ SKILL_NPM_REGISTRY: " https://npm.example/ " }).skillNpmRegistry).toBe("https://npm.example/");
  });

  it("turns the skill package registry off only with SKILL_REGISTRY_ENABLED=0", () => {
    expect(loadConfig({ SKILL_REGISTRY_ENABLED: "0" }).skillStoreRoot).toBeUndefined();
    expect(loadConfig({ SKILL_REGISTRY_ENABLED: "0", SKILL_STORE_ROOT: "/srv/skills" }).skillStoreRoot).toBeUndefined();
    expect(loadConfig({ SKILL_REGISTRY_ENABLED: "1" }).skillStoreRoot).toBe(DEFAULT_SKILL_STORE_ROOT);
  });

  it("no longer reads TASK_STORE: unset or a leftover prisma is ignored, the removed memory store refuses startup", () => {
    expect(loadConfig({})).not.toHaveProperty("taskStore");
    expect(loadConfig({ TASK_STORE: "prisma" })).not.toHaveProperty("taskStore");
    expect(loadConfig({ TASK_STORE: "" })).not.toHaveProperty("taskStore");
    expect(loadConfig({ DATABASE_URL: "postgres://localhost/db" }).databaseUrl).toBe("postgres://localhost/db");
    for (const value of ["memory", "unknown"]) {
      expect(() => loadConfig({ TASK_STORE: value })).toThrow(`TASK_STORE=${value} is no longer supported: the in-memory store was removed`);
    }
  });

  it("defaults the runner backend to docker and rejects unknown backends", () => {
    expect(loadConfig({}).runnerBackend).toBe("docker");
    expect(loadConfig({ RUNNER_BACKEND: "" }).runnerBackend).toBe("docker");
    expect(loadConfig({ RUNNER_BACKEND: " Docker " }).runnerBackend).toBe("docker");
    expect(loadConfig({ RUNNER_BACKEND: "sandbox" }).runnerBackend).toBe("sandbox");
    expect(() => loadConfig({ RUNNER_BACKEND: "k8s" })).toThrow(/RUNNER_BACKEND/);
  });

  it("builds the docker runner by default and refuses unimplemented backends", () => {
    expect(createAgentRunner().constructor.name).toBe("DockerAgentRunner");
    expect(createAgentRunner("docker").constructor.name).toBe("DockerAgentRunner");
    expect(() => createAgentRunner("sandbox")).toThrow(/not implemented/);
    expect(() => createAgentRunner("ax")).toThrow(/createAxBackend/);
  });

  it("leaves Compose and legacy AX tasks unchanged until control is explicitly configured", () => {
    expect(loadConfig({})).not.toHaveProperty("taskControl");
    expect(loadConfig({ TASK_CONTROL_ENABLED: "false", AX_SUBSTRATE_ADDRESS: "invalid" })).not.toHaveProperty("taskControl");
    expect(() => loadConfig({ TASK_CONTROL_ENABLED: "true" })).toThrow("TASK_CONTROL_ENABLED requires");
    const env = { RUNNER_BACKEND: "ax", TASK_STORE: "prisma", DATABASE_URL: "postgres://localhost/db",
      AX_ADDRESS: "ax:8080", AX_GUEST_ADDRESS: "router:8080", AX_GUEST_UNAUTHENTICATED: "isolated-network", AX_ATESPACE: "ci-agent", AX_RUNNER_IMAGE: "ax-runner:test",
      TASK_CONTROL_ENABLED: "true", TASK_CONTROL_CODEX_MODEL: "fixture-model", AX_SUBSTRATE_ADDRESS: "substrate:8080" };
    expect(loadConfig(env)).toMatchObject({ taskControl: { codexModel: "fixture-model" }, ax: { substrateAddress: "substrate:8080" } });
    expect(loadConfig(env).ax?.backendStopEnabled).toBe(false);
    expect(loadConfig({ ...env, AX_BACKEND_STOP_ENABLED: "true" }).ax?.backendStopEnabled).toBe(true);
    expect(() => loadConfig({ ...env, TASK_CONTROL_CODEX_MODEL: "" })).toThrow("TASK_CONTROL_CODEX_MODEL");
    expect(() => loadConfig({ ...env, AX_SUBSTRATE_ADDRESS: "" })).toThrow("AX_SUBSTRATE_ADDRESS");
  });

  it.each([
    { RUNNER_BACKEND: "ax" },
    { RUNNER_BACKEND: "docker", RUNNER_AX_PROJECTS: "123" },
  ])("loads the AX project reference reader without task control for $RUNNER_BACKEND", route => {
    const config = loadConfig({
      ...route,
      DATABASE_URL: "postgres://localhost/db",
      AX_ADDRESS: "ax:8080",
      AX_GUEST_ADDRESS: "router:8080",
      AX_GUEST_UNAUTHENTICATED: "isolated-network",
      AX_ATESPACE: "ci-agent",
      AX_RUNNER_IMAGE: "ax-runner:test",
      AX_SUBSTRATE_ADDRESS: "substrate:443",
      AX_SUBSTRATE_AUTHORITY: "substrate.example",
      AX_SUBSTRATE_CA_FILE: "/run/secrets/ax/ca.pem",
      AX_SUBSTRATE_TOKEN_FILE: "/run/secrets/ax/reader-token",
    });
    expect(config.taskControl).toBeUndefined();
    expect(config.ax).toMatchObject({
      substrateAddress: "substrate:443",
      substrateAuthority: "substrate.example",
      substrateCaFile: "/run/secrets/ax/ca.pem",
      substrateTokenFile: "/run/secrets/ax/reader-token",
      substrateInsecure: false,
    });
  });

  it("requires durable AX routes and uses its explicit image and resource budget", () => {
    const env = { RUNNER_BACKEND: "ax", TASK_STORE: "prisma", DATABASE_URL: "postgres://localhost/db",
      AX_ADDRESS: "ax:8080", AX_GUEST_ADDRESS: "router:8080", AX_GUEST_UNAUTHENTICATED: "isolated-network", AX_ATESPACE: "ci-agent", AX_RUNNER_IMAGE: "ax-runner:test" };
    const config = loadConfig({ ...env, AX_CPU_REQUEST: "2", AX_MEMORY_LIMIT: "8Gi" });
    expect(config.runnerImage).toBe("ax-runner:test");
    expect(config.ax).toEqual({ address: "ax:8080", guestAddress: "router:8080", atespace: "ci-agent", image: "ax-runner:test",
      insecure: false, guestAuth: { mode: "isolated-network" }, timeoutMs: 1_800_000, resources: { requests: { cpu: "2" }, limits: { memory: "8Gi" } } });
    expect(loadConfig({ ...env, AX_TIMEOUT_MS: "600000" }).ax?.timeoutMs).toBe(600_000);
    expect(loadConfig({ ...env, AX_INSECURE: "true" }).ax?.insecure).toBe(true);
    for (const key of ["DATABASE_URL", "AX_ADDRESS", "AX_GUEST_ADDRESS", "AX_ATESPACE", "AX_RUNNER_IMAGE"]) {
      expect(() => loadConfig({ ...env, [key]: "" })).toThrow(key);
    }
    expect(() => loadConfig({ ...env, TASK_STORE: "memory" })).toThrow(/TASK_STORE/);
    expect(() => loadConfig({ ...env, AX_ATESPACE: "a/b" })).toThrow(/DNS label/);
    expect(() => loadConfig({ ...env, AX_TIMEOUT_MS: "bad" })).toThrow(/AX_TIMEOUT_MS/);
    expect(loadConfig({ ...env, AX_HTTP_PROXY: "http://proxy:3128/" }).ax?.httpProxy).toBe("http://proxy:3128");
    const authenticatedProxy = new URL("http://proxy:3128");
    authenticatedProxy.username = "fixture-user";
    authenticatedProxy.password = String(1234);
    for (const value of ["socks5h://proxy:10808", authenticatedProxy.toString(), "http://proxy:3128/path", "http://proxy:3128/?token=private"]) {
      expect(() => loadConfig({ ...env, AX_HTTP_PROXY: value })).toThrow(/^AX_HTTP_PROXY must be/);
    }
    expect(loadConfig({ AX_HTTP_PROXY: "invalid" })).not.toHaveProperty("ax");
    expect(loadConfig({ ...env, AX_SOCKS_PROXY_FILE: "/state/network/proxy-url" }).ax?.socksProxyFile).toBe("/state/network/proxy-url");
    expect(() => loadConfig({ ...env, AX_SOCKS_PROXY_FILE: "relative" })).toThrow(/AX_SOCKS_PROXY_FILE/);
    expect(() => loadConfig({ ...env, AX_SOCKS_PROXY_FILE: "/state/proxy", AX_HTTP_PROXY: "http://proxy:3128" })).toThrow(/only one/);
    expect(loadConfig({ AX_SOCKS_PROXY_FILE: "invalid" })).not.toHaveProperty("ax");
    expect(loadConfig({ AX_ADDRESS: "bad", AX_TIMEOUT_MS: "bad" })).not.toHaveProperty("ax");
    expect(loadConfig(env).ax).not.toHaveProperty("workerOptIn");
    expect(loadConfig({ ...env, AX_TASK_WORKER_OPT_IN: "" }).ax).not.toHaveProperty("workerOptIn");
    for (const value of ["strict-business-1", "A.b_C-1", "x".repeat(63)]) {
      expect(loadConfig({ ...env, AX_TASK_WORKER_OPT_IN: value }).ax?.workerOptIn).toBe(value);
    }
    for (const value of ["bad/value", "bad value", "-bad", "bad-", "x".repeat(64), "bad\nvalue"]) {
      expect(() => loadConfig({ ...env, AX_TASK_WORKER_OPT_IN: value })).toThrow(/^AX_TASK_WORKER_OPT_IN must be/);
    }
    expect(loadConfig({ AX_TASK_WORKER_OPT_IN: "bad/value" })).not.toHaveProperty("ax");
  });

  describe("AX Guest channel authorization", () => {
    const base = { RUNNER_BACKEND: "ax", TASK_STORE: "prisma", DATABASE_URL: "postgres://localhost/db",
      AX_ADDRESS: "ax:8080", AX_GUEST_ADDRESS: "router:8080", AX_ATESPACE: "ci-agent", AX_RUNNER_IMAGE: "ax-runner:test" };
    const mtls = { AX_GUEST_CLIENT_CERT_FILE: "/run/secrets/ax/client.crt", AX_GUEST_CLIENT_KEY_FILE: "/run/secrets/ax/client.key" };

    it("refuses to start without a client certificate or the explicit isolated-network acknowledgement", () => {
      expect(() => loadConfig(base)).toThrow(/AX_GUEST_CLIENT_CERT_FILE and AX_GUEST_CLIENT_KEY_FILE.*AX_GUEST_UNAUTHENTICATED=isolated-network/);
      // AX_INSECURE alone neither authorizes nor skips the decision.
      expect(() => loadConfig({ ...base, AX_INSECURE: "true" })).toThrow(/AX_GUEST_UNAUTHENTICATED/);
      expect(() => loadConfig({ ...base, AX_INSECURE: "false" })).toThrow(/AX_GUEST_UNAUTHENTICATED/);
    });

    it.each(["", "true", "1", "yes", "isolated", "ISOLATED-NETWORK", " isolated-network", "isolated-network "])(
      "accepts no other AX_GUEST_UNAUTHENTICATED value (%j)", (value) => {
        expect(() => loadConfig({ ...base, AX_GUEST_UNAUTHENTICATED: value })).toThrow(/AX_GUEST_UNAUTHENTICATED accepts only "isolated-network"/);
        expect(() => loadConfig({ ...base, ...mtls, AX_GUEST_UNAUTHENTICATED: value })).toThrow(/AX_GUEST_UNAUTHENTICATED/);
      });

    it("uses mTLS for the Guest channel regardless of AX_INSECURE", () => {
      for (const insecure of [undefined, "false", "true"]) {
        const ax = loadConfig({ ...base, ...mtls, ...(insecure === undefined ? {} : { AX_INSECURE: insecure }) }).ax!;
        expect(ax.guestAuth).toEqual({ mode: "mtls", certFile: mtls.AX_GUEST_CLIENT_CERT_FILE, keyFile: mtls.AX_GUEST_CLIENT_KEY_FILE });
        expect(axGuestClientOptions(ax)).toEqual({ address: "router:8080", insecure: false,
          certFile: mtls.AX_GUEST_CLIENT_CERT_FILE, keyFile: mtls.AX_GUEST_CLIENT_KEY_FILE });
        // AX_INSECURE still governs the control plane only.
        expect(axControlClientOptions(ax)).toEqual({ address: "ax:8080", insecure: insecure === "true" });
      }
      const withCa = loadConfig({ ...base, ...mtls, AX_GUEST_CA_FILE: "/run/secrets/ax/ca.crt", AX_GUEST_AUTHORITY: "ax-router.test" }).ax!;
      expect(axGuestClientOptions(withCa, 5_000)).toEqual({ address: "router:8080", insecure: false, certFile: mtls.AX_GUEST_CLIENT_CERT_FILE,
        keyFile: mtls.AX_GUEST_CLIENT_KEY_FILE, caFile: "/run/secrets/ax/ca.crt", authority: "ax-router.test", rpcTimeoutMs: 5_000 });
    });

    it("never combines a Guest certificate with the escape hatch or a half-configured identity", () => {
      expect(() => loadConfig({ ...base, ...mtls, AX_GUEST_UNAUTHENTICATED: "isolated-network" })).toThrow(/not both/);
      expect(() => loadConfig({ ...base, AX_GUEST_CLIENT_CERT_FILE: mtls.AX_GUEST_CLIENT_CERT_FILE, AX_GUEST_UNAUTHENTICATED: "isolated-network" })).toThrow(/together/);
      expect(() => loadConfig({ ...base, AX_GUEST_CLIENT_KEY_FILE: mtls.AX_GUEST_CLIENT_KEY_FILE })).toThrow(/together/);
      // A trust root alone is not a client identity and cannot stand in for the acknowledgement.
      expect(() => loadConfig({ ...base, AX_GUEST_CA_FILE: "/run/secrets/ax/ca.crt" })).toThrow(/require AX_GUEST_CLIENT_CERT_FILE/);
      expect(() => loadConfig({ ...base, AX_GUEST_CA_FILE: "/run/secrets/ax/ca.crt", AX_GUEST_UNAUTHENTICATED: "isolated-network" })).toThrow(/not both/);
      expect(() => loadConfig({ ...base, AX_GUEST_CLIENT_CERT_FILE: "relative.crt", AX_GUEST_CLIENT_KEY_FILE: "/k" })).toThrow(/absolute file path/);
      expect(() => loadConfig({ ...base, ...mtls, AX_GUEST_AUTHORITY: "bad host" })).toThrow(/hostname/);
    });

    it("keeps the isolated-network escape hatch explicit, unauthenticated and warned about", () => {
      for (const insecure of ["false", "true"]) {
        const ax = loadConfig({ ...base, AX_INSECURE: insecure, AX_GUEST_UNAUTHENTICATED: "isolated-network" }).ax!;
        expect(ax.guestAuth).toEqual({ mode: "isolated-network" });
        expect(axGuestClientOptions(ax)).toEqual({ address: "router:8080", insecure: insecure === "true" });
        expect(axGuestAuthWarning(ax)).toMatch(/UNAUTHENTICATED[\s\S]*NetworkPolicy/);
      }
      expect(axGuestAuthWarning(loadConfig({ ...base, ...mtls }).ax)).toBeUndefined();
      expect(axGuestAuthWarning(undefined)).toBeUndefined();
    });

    it("refuses a hand-built AX config without a Guest authorization decision", () => {
      const ax = { ...loadConfig({ ...base, AX_GUEST_UNAUTHENTICATED: "isolated-network" }).ax!, guestAuth: undefined };
      expect(() => axGuestClientOptions(ax)).toThrow(/no authorization mode/);
    });

    it("accepts an optional control-plane client identity without making it mandatory", () => {
      const ax = loadConfig({ ...base, ...mtls, AX_CA_FILE: "/run/secrets/ax/control-ca.crt", AX_CLIENT_CERT_FILE: "/run/secrets/ax/control.crt",
        AX_CLIENT_KEY_FILE: "/run/secrets/ax/control.key", AX_AUTHORITY: "ax.test" }).ax!;
      expect(axControlClientOptions(ax)).toEqual({ address: "ax:8080", insecure: false, caFile: "/run/secrets/ax/control-ca.crt",
        certFile: "/run/secrets/ax/control.crt", keyFile: "/run/secrets/ax/control.key", authority: "ax.test" });
      expect(loadConfig({ ...base, ...mtls }).ax).not.toHaveProperty("controlTls");
      expect(() => loadConfig({ ...base, ...mtls, AX_CLIENT_CERT_FILE: "/run/secrets/ax/control.crt" })).toThrow(/together/);
      expect(() => loadConfig({ ...base, ...mtls, AX_INSECURE: "true", AX_CA_FILE: "/run/secrets/ax/control-ca.crt" })).toThrow(/AX_INSECURE=true cannot be combined/);
    });

    it("neither parses nor validates any AX Guest or control identity variable outside RUNNER_BACKEND=ax", () => {
      const invalid = { AX_GUEST_UNAUTHENTICATED: "bogus", AX_GUEST_CLIENT_CERT_FILE: "relative", AX_GUEST_CA_FILE: "relative",
        AX_GUEST_AUTHORITY: "bad host", AX_CA_FILE: "relative", AX_CLIENT_CERT_FILE: "relative", AX_AUTHORITY: "bad host", AX_INSECURE: "true" };
      for (const backend of [undefined, "docker", "sandbox"]) {
        const config = loadConfig({ ...invalid, ...(backend ? { RUNNER_BACKEND: backend } : {}) });
        expect(config).not.toHaveProperty("ax");
        expect(axGuestAuthWarning(config.ax)).toBeUndefined();
      }
    });
  });

  describe("RUNNER_AX_PROJECTS: the 2.9 rollout list (consolidation-plan-2026-11 §8 item 21)", () => {
    const ax = { DATABASE_URL: "postgres://localhost/db", AX_ADDRESS: "ax:8080", AX_GUEST_ADDRESS: "router:8080",
      AX_GUEST_UNAUTHENTICATED: "isolated-network", AX_ATESPACE: "ci-agent", AX_RUNNER_IMAGE: "ax-runner:test" };

    it("allows an AX-only Playwright policy while a previously routed Docker task keeps its existing network", () => {
      const policy = JSON.stringify({ proxyUrl: "http://proxy.example", projectOrigins: { 123: ["https://preview.example"] } });
      const env = { ...ax, RUNNER_AX_PROJECTS: "123", RUNNER_DOCKER_NETWORK: "bridge", PLAYWRIGHT_BROWSER_POLICY: policy };
      const config = loadConfig(env);
      expect(config.playwrightBrowser?.projectOrigins).toEqual({ 123: ["https://preview.example"] });
      expect(config.runnerDockerNetwork).toBe("bridge");
      const retainedRoute = makeWebTask({
        trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
        project: { id: 123, pathWithNamespace: "fixture/project" },
        payload: payloadWithRunnerRoute({}, "docker"),
      });
      expect(usesDockerPlaywright(config, retainedRoute)).toBe(false);
      expect(usesDockerPlaywright(loadConfig({ ...env, RUNNER_DOCKER_NETWORK: "none" }), retainedRoute)).toBe(true);
      const dockerProject = loadConfig({ ...env, RUNNER_AX_PROJECTS: "456" });
      const gatewayTask = {
        ...retainedRoute, agent: "codex" as const,
        payload: payloadWithRunnerRoute({ providerResolved: { actual: "custom", gateway: "codex-apikey", credentialId: "fixture" } }, "docker"),
      };
      expect(dockerProject.runnerDockerNetwork).toBe("bridge");
      expect(usesDockerPlaywright(dockerProject, retainedRoute)).toBe(false);
      expect(usesDockerPlaywright(dockerProject, gatewayTask)).toBe(true);
      expect(usesDockerPlaywright(config, gatewayTask)).toBe(false);
      expect(usesDockerPlaywright(dockerProject, { ...gatewayTask, containerId: "retained" })).toBe(false);
      const copilotTask = {
        ...gatewayTask,
        payload: payloadWithRunnerRoute({ providerResolved: { actual: "copilot", credentialId: "fixture" } }, "docker"),
      };
      expect(usesDockerPlaywright(dockerProject, copilotTask)).toBe(true);
      expect(usesDockerPlaywright(config, copilotTask)).toBe(false);
      expect(usesDockerPlaywright(dockerProject, { ...copilotTask, agent: "claude" })).toBe(false);
      expect(usesDockerPlaywright(dockerProject, {
        ...copilotTask, payload: payloadWithRunnerRoute({ providerResolved: { actual: "copilot" } }, "docker"),
      })).toBe(false);
      const nativeTask = {
        ...gatewayTask,
        payload: payloadWithRunnerRoute({ providerResolved: { actual: "default", nativeMethod: "oauth", credentialId: "fixture" } }, "docker"),
      };
      const modelProxy = loadConfig({ ...env, RUNNER_AX_PROJECTS: "456", SERVER_EGRESS_PROXY: "socks5://proxy.example:1080" });
      expect(usesDockerPlaywright(dockerProject, nativeTask)).toBe(true);
      expect(usesDockerPlaywright(config, nativeTask)).toBe(false);
      expect(usesDockerPlaywright(modelProxy, nativeTask)).toBe(false);
      expect(usesDockerPlaywright(modelProxy, copilotTask)).toBe(true);
      const networkNoneBrowser = { dockerNetwork: "none", playwrightBrowser: {
        origins: ["https://preview.example"], proxyUrl: "http://proxy.example", chromiumSandbox: true,
      } };
      expect(isolatedCodexOAuthIssue(modelProxy, nativeTask, networkNoneBrowser)).toBe(false);
      expect(isolatedCodexOAuthIssue(dockerProject, nativeTask, networkNoneBrowser)).toBe(true);
      const nativeGatewayTask = {
        ...gatewayTask, payload: payloadWithRunnerRoute({
          providerResolved: { actual: "custom", gateway: "codex-native-oauth", credentialId: "fixture" },
        }, "docker"),
      };
      expect(usesDockerPlaywright(dockerProject, nativeGatewayTask)).toBe(true);
      expect(usesDockerPlaywright(config, nativeGatewayTask)).toBe(false);
      const syntheticBearer = "fixture";
      expect(isolatedCodexIssueBinding(nativeGatewayTask, { ...networkNoneBrowser, env: { CODEX_API_KEY: syntheticBearer } }))
        .toEqual({ target: { kind: "api-key", credentialId: "fixture" }, token: syntheticBearer });
    });

    it("leaves the config exactly as before when unset or empty: no axProjects key, no ax, AX variables unread", () => {
      for (const list of [undefined, "", " , ", "[]"]) {
        const config = loadConfig({ ...ax, AX_GUEST_UNAUTHENTICATED: "bogus", ...(list === undefined ? {} : { RUNNER_AX_PROJECTS: list }) });
        expect(config, String(list)).not.toHaveProperty("axProjects");
        expect(config, String(list)).not.toHaveProperty("ax");
        expect(config.runnerBackend).toBe("docker");
        expect(config).toEqual(loadConfig({ ...ax, AX_GUEST_UNAUTHENTICATED: "bogus" }));
      }
    });

    it("keeps docker as the main backend and parses the AX configuration, as RUNNER_BACKEND=ax would", () => {
      const config = loadConfig({ ...ax, RUNNER_AX_PROJECTS: " 123 , group/project ,," });
      expect(config.runnerBackend).toBe("docker");
      expect(config.axProjects).toEqual(["123", "group/project"]);
      expect(config.ax).toEqual(loadConfig({ ...ax, RUNNER_BACKEND: "ax" }).ax);
      expect(loadConfig({ ...ax, RUNNER_AX_PROJECTS: JSON.stringify(["7", " a/b "]) }).axProjects).toEqual(["7", "a/b"]);
      // The rollout does not switch the docker runner images to the AX one.
      expect(config.runnerImage).toBe(loadConfig({}).runnerImage);
      expect(loadConfig({ ...ax, RUNNER_AX_PROJECTS: "123", CODEX_RUNNER_IMAGE: "codex:pinned" }).runnerImages).toEqual({ codex: "codex:pinned" });
      // RUNNER_BACKEND=ax keeps taking its images from AX_RUNNER_IMAGE.
      expect(loadConfig({ ...ax, RUNNER_BACKEND: "ax" }).runnerImage).toBe("ax-runner:test");
    });

    it("fails startup, naming the list, when a required AX variable is missing", () => {
      for (const name of ["DATABASE_URL", "AX_ADDRESS", "AX_GUEST_ADDRESS", "AX_ATESPACE", "AX_RUNNER_IMAGE"] as const) {
        const env: NodeJS.ProcessEnv = { ...ax, RUNNER_AX_PROJECTS: "123" };
        delete env[name];
        expect(() => loadConfig(env), name).toThrow(/RUNNER_AX_PROJECTS/);
      }
      const noGuestAuth: NodeJS.ProcessEnv = { ...ax, RUNNER_AX_PROJECTS: "123" };
      delete noGuestAuth.AX_GUEST_UNAUTHENTICATED;
      expect(() => loadConfig(noGuestAuth)).toThrow(/^RUNNER_AX_PROJECTS requires an AX Guest client certificate/);
      // The errors of RUNNER_BACKEND=ax keep their wording.
      const axOnly: NodeJS.ProcessEnv = { ...ax, RUNNER_BACKEND: "ax" };
      delete axOnly.AX_ADDRESS;
      expect(() => loadConfig(axOnly)).toThrow("AX_ADDRESS is required for RUNNER_BACKEND=ax");
    });

    it("cannot be combined with RUNNER_BACKEND=ax or sandbox", () => {
      expect(() => loadConfig({ ...ax, RUNNER_BACKEND: "ax", RUNNER_AX_PROJECTS: "123" })).toThrow(/RUNNER_AX_PROJECTS only applies when RUNNER_BACKEND=docker/);
      expect(() => loadConfig({ ...ax, RUNNER_BACKEND: "sandbox", RUNNER_AX_PROJECTS: "123" })).toThrow(/RUNNER_AX_PROJECTS only applies when RUNNER_BACKEND=docker/);
      expect(loadConfig({ ...ax, RUNNER_BACKEND: "ax", RUNNER_AX_PROJECTS: "" }).runnerBackend).toBe("ax");
    });

    it("requires an explicit real project selector, model and Substrate reader for controlled Docker rollouts", () => {
      const controlled = { ...ax, RUNNER_BACKEND: "docker", TASK_CONTROL_ENABLED: "true", TASK_CONTROL_CODEX_MODEL: "m",
        AX_SUBSTRATE_ADDRESS: "substrate:8080" };
      for (const list of ["", "0", "0,00", "invalid-selector"]) {
        expect(() => loadConfig({ ...controlled, RUNNER_AX_PROJECTS: list })).toThrow("TASK_CONTROL_ENABLED requires");
      }
      for (const list of ["123", "group/project", "0,group/nested/project"]) {
        const env = { ...controlled, RUNNER_AX_PROJECTS: list };
        const config = loadConfig(env);
        expect(config).toMatchObject({ runnerBackend: "docker", taskControl: { codexModel: "m" },
          ax: { substrateAddress: "substrate:8080" } });
        expect(config.runnerImage).toBe(loadConfig({}).runnerImage);
        expect(() => loadConfig({ ...env, AX_SUBSTRATE_ADDRESS: "" })).toThrow("AX_SUBSTRATE_ADDRESS");
        expect(() => loadConfig({ ...env, TASK_CONTROL_CODEX_MODEL: "" })).toThrow("TASK_CONTROL_CODEX_MODEL");
      }
    });
  });

  it("accepts only an explicit immutable legacy Session image in AX mode", () => {
    const env = { RUNNER_BACKEND: "ax", TASK_STORE: "prisma", DATABASE_URL: "postgres://localhost/db",
      AX_ADDRESS: "ax:8080", AX_GUEST_ADDRESS: "router:8080", AX_GUEST_UNAUTHENTICATED: "isolated-network", AX_ATESPACE: "ci-agent", AX_RUNNER_IMAGE: "ax-runner:new" };
    const oldImage = `registry.example.com/ax-runner@sha256:${"a".repeat(64)}`;
    expect(loadConfig({ ...env, AX_SESSION_LEGACY_IMAGE: ` ${oldImage} ` }).ax).toMatchObject({ image: "ax-runner:new", sessionLegacyImage: oldImage });
    expect(loadConfig(env).ax).not.toHaveProperty("sessionLegacyImage");
    for (const value of ["ax-runner:old", "ax-runner@sha256:abc", `${oldImage},${oldImage}`, `${oldImage}\nextra`, `registry/${"x".repeat(512)}@sha256:${"a".repeat(64)}`]) {
      expect(() => loadConfig({ ...env, AX_SESSION_LEGACY_IMAGE: value })).toThrow(/AX_SESSION_LEGACY_IMAGE/);
    }
    expect(loadConfig({ AX_SESSION_LEGACY_IMAGE: "invalid" })).not.toHaveProperty("ax");
  });

  it("keeps Session Worker placement independent from business Tasks and ignores it in Docker mode", () => {
    const env = { RUNNER_BACKEND: "ax", TASK_STORE: "prisma", DATABASE_URL: "postgres://localhost/db",
      AX_ADDRESS: "ax:8080", AX_GUEST_ADDRESS: "router:8080", AX_GUEST_UNAUTHENTICATED: "isolated-network", AX_ATESPACE: "ci-agent", AX_RUNNER_IMAGE: "ax-runner:test",
      AX_TASK_WORKER_OPT_IN: "business-only" };
    for (const value of [undefined, "", "   "]) {
      expect(loadConfig({ ...env, AX_SESSION_WORKER_OPT_IN: value }).ax).not.toHaveProperty("sessionWorkerOptIn");
    }
    for (const value of ["session-only", "A.b_C-1", "x".repeat(63)]) {
      expect(loadConfig({ ...env, AX_SESSION_WORKER_OPT_IN: ` ${value} ` }).ax)
        .toMatchObject({ workerOptIn: "business-only", sessionWorkerOptIn: value });
    }
    for (const value of ["bad/value", "bad value", "-bad", "bad-", "x".repeat(64), "bad\nvalue", "session-only\n"]) {
      expect(() => loadConfig({ ...env, AX_SESSION_WORKER_OPT_IN: value })).toThrow(/^AX_SESSION_WORKER_OPT_IN must be/);
    }
    expect(loadConfig({ RUNNER_BACKEND: "docker", AX_SESSION_WORKER_OPT_IN: "bad/value" })).not.toHaveProperty("ax");
  });

  it("constructs the default runner in a fresh process while AX schema reads are forbidden", () => {
    const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import fs from 'node:fs';
      import {syncBuiltinESMExports} from 'node:module';
      const read=fs.readFileSync;
      fs.readFileSync=function(file,...args){if(/(?:ax|guest)\\.proto$/.test(String(file)))throw new Error('Docker loaded AX schema');return read.call(this,file,...args)};
      syncBuiltinESMExports();
      const {loadConfig}=await import('./apps/server/src/config.ts');
      const {createAgentRunner}=await import('./apps/server/src/runner-backend.ts');
      if(createAgentRunner(loadConfig({}).runnerBackend).constructor.name!=='DockerAgentRunner')throw new Error('wrong default');
    `], { encoding: "utf8", timeout: 20_000 });
    expect(child.stderr).toBe("");
    expect(child.status).toBe(0);
  });

  it("loads task queue concurrency with a safe default", () => {
    expect(loadConfig({}).taskQueueConcurrency).toBe(1);
    expect(loadConfig({ TASK_QUEUE_CONCURRENCY: "4" }).taskQueueConcurrency).toBe(4);
    expect(loadConfig({ TASK_QUEUE_CONCURRENCY: "0" }).taskQueueConcurrency).toBe(1);
    expect(loadConfig({ TASK_QUEUE_CONCURRENCY: "invalid" }).taskQueueConcurrency).toBe(1);
  });

  it("loads stored-state retention defaults and operator overrides", () => {
    expect(loadConfig({}).retention).toEqual({
      workspaceTtlDays: 30,
      closedWorkspaceTtlHours: 24,
      terminalTaskTtlDays: 30,
      closedLifecycleTtlDays: 30,
      reviewViewTtlDays: 15,
      closedSessionTtlDays: 7,
      maxLogsPerTask: 1000,
      promptTextTtlDays: 7,
      proxyTaskTokenTtlDays: 7,
      sweepIntervalMs: 3_600_000,
      browserArtifactTtlDays: 30,
      browserVideoTtlDays: 7,
      workspaceDeletesPerSweep: 25,
      workspaceDeletePauseMs: 5_000,
    });

    const config = loadConfig({
      STORE_RETENTION_WORKSPACE_DAYS: "12",
      STORE_RETENTION_CLOSED_WORKSPACE_HOURS: "6",
      STORE_RETENTION_TERMINAL_TASK_DAYS: "14",
      STORE_RETENTION_CLOSED_LIFECYCLE_DAYS: "21",
      STORE_RETENTION_REVIEW_VIEW_DAYS: "10",
      STORE_RETENTION_CLOSED_SESSION_DAYS: "3",
      STORE_RETENTION_MAX_LOGS_PER_TASK: "250",
      STORE_RETENTION_PROXY_TASK_TOKEN_DAYS: "4",
      STORE_RETENTION_SWEEP_INTERVAL_MS: "60000",
      BROWSER_ARTIFACT_RETENTION_DAYS: "9",
      BROWSER_VIDEO_RETENTION_DAYS: "5",
      STORE_RETENTION_WORKSPACE_DELETES_PER_SWEEP: "2",
      STORE_RETENTION_WORKSPACE_DELETE_PAUSE_MS: "0",
    });

    expect(config.retention).toEqual({
      workspaceTtlDays: 12,
      closedWorkspaceTtlHours: 6,
      terminalTaskTtlDays: 14,
      closedLifecycleTtlDays: 21,
      reviewViewTtlDays: 10,
      closedSessionTtlDays: 3,
      maxLogsPerTask: 250,
      promptTextTtlDays: 7,
      proxyTaskTokenTtlDays: 4,
      sweepIntervalMs: 60_000,
      browserArtifactTtlDays: 9,
      browserVideoTtlDays: 5,
      workspaceDeletesPerSweep: 2,
      workspaceDeletePauseMs: 0,
    });
    expect(loadConfig({ STORE_RETENTION_WORKSPACE_DAYS: "0" }).retention?.workspaceTtlDays).toBe(0);
    expect(loadConfig({ STORE_RETENTION_WORKSPACE_DAYS: "-1" }).retention?.workspaceTtlDays).toBe(30);
    expect(loadConfig({ STORE_RETENTION_WORKSPACE_DAYS: "invalid" }).retention?.workspaceTtlDays).toBe(30);
    expect(loadConfig({ STORE_RETENTION_CLOSED_WORKSPACE_HOURS: "0" }).retention?.closedWorkspaceTtlHours).toBe(0);
    expect(loadConfig({ STORE_RETENTION_REVIEW_VIEW_DAYS: "0" }).retention?.reviewViewTtlDays).toBe(15);
  });

  it("loads runner credential and executable mount settings", () => {
    const config = loadConfig({
      CODEX_HOME_HOST: "/opt/fe-agent/secrets/codex-home",
      CODEX_EXECUTABLE: "/usr/local/bin/codex",
      CODEX_EXECUTABLE_HOST: "/host/bin/codex",
      CLAUDE_EXECUTABLE: "/usr/local/bin/claude",
      CLAUDE_EXECUTABLE_HOST: "/host/bin/claude",
      OPENCODE_CONFIG_HOST: "/opt/fe-agent/secrets/opencode",
      CREDENTIALS_ROOT_HOST: "/opt/fe-agent/secrets/credentials",
    });

    expect(config.codexHome).toBe("/run/secrets/codex-home");
    expect(config.codexHomeHost).toBe("/opt/fe-agent/secrets/codex-home");
    expect(config.codexExecutable).toBe("/usr/local/bin/codex");
    expect(config.codexExecutableHost).toBe("/host/bin/codex");
    expect(config.claudeExecutable).toBe("/usr/local/bin/claude");
    expect(config.claudeExecutableHost).toBe("/host/bin/claude");
    expect(config.opencodeConfigHost).toBe("/opt/fe-agent/secrets/opencode");
    expect(config.credentialsRoot).toBe("/run/secrets/credentials");
    expect(config.credentialsRootHost).toBe("/opt/fe-agent/secrets/credentials");
  });

  it("defaults the credential root to the shared constant and leaves its host path unset", () => {
    expect(loadConfig({}).credentialsRoot).toBe(DEFAULT_CREDENTIALS_ROOT);
    expect(loadConfig({}).credentialsRootHost).toBeUndefined();
    expect(loadConfig({ CREDENTIALS_ROOT: "/custom" }).credentialsRoot).toBe("/custom");
  });


  it("loads browser validation settings for runner tasks", () => {
    expect(loadConfig({ WORKSPACE_ROOT: "/workspaces" })).toMatchObject({
      browserArtifactRoot: "/workspaces/browser-artifacts",
      browserRecordingEnabled: true,
      seleniumOpenWaitMs: 500,
    });

    expect(loadConfig({
      RUNNER_DOCKER_NETWORK: "fe-agent_default",
      SELENIUM_REMOTE_URL: "http://selenium:4444/wd/hub",
      SELENIUM_PREVIEW_URL: "http://example.test:7900",
      SELENIUM_VIDEO_DIR: "/artifacts/.videos",
      SELENIUM_OPEN_WAIT_MS: "2000",
      BROWSER_ARTIFACT_ROOT: "/artifacts",
      BROWSER_RECORDING_ENABLED: "0",
      INTEGRATION_PARAM_PREFIXES: "API_TEST_,VITE_",
      INTEGRATION_PARAMS: JSON.stringify({ API_TEST_BASE_URL: "https://backend.test", VITE_API_URL: "https://vite-api.test" }),
    })).toMatchObject({
      runnerDockerNetwork: "fe-agent_default",
      seleniumRemoteUrl: "http://selenium:4444/wd/hub",
      seleniumPreviewUrl: "http://example.test:7900",
      seleniumVideoDir: "/artifacts/.videos",
      seleniumOpenWaitMs: 2_000,
      browserArtifactRoot: "/artifacts",
      browserRecordingEnabled: false,
      integrationParamPrefixes: ["API_TEST_", "VITE_"],
      integrationParams: { API_TEST_BASE_URL: "https://backend.test", VITE_API_URL: "https://vite-api.test" },
    });

    expect(loadConfig({ SELENIUM_OPEN_WAIT_MS: "invalid" }).seleniumOpenWaitMs).toBe(500);
    expect(loadConfig({})).toMatchObject({ integrationParamPrefixes: [], integrationParams: {} });
    expect(() => loadConfig({ INTEGRATION_PARAMS: "not json" })).toThrow("INTEGRATION_PARAMS must be a JSON object");
    expect(() => loadConfig({
      INTEGRATION_PARAM_PREFIXES: "VITE_",
      INTEGRATION_PARAMS: JSON.stringify({ VUE_APP_API_URL: "x" }),
    })).toThrow("INTEGRATION_PARAMS.VUE_APP_API_URL does not match any INTEGRATION_PARAM_PREFIXES entry");
  });

  it("loads dedicated runner pnpm store cache settings", () => {
    expect(loadConfig({ PNPM_STORE_HOST: "/opt/fe-agent/pnpm-store" })).toMatchObject({
      pnpmStoreHost: "/opt/fe-agent/pnpm-store",
      pnpmStoreDir: "/pnpm-store",
    });
    expect(loadConfig({
      PNPM_STORE_HOST: "/srv/cache/pnpm",
      PNPM_STORE_DIR: "/cache/pnpm-store",
    })).toMatchObject({
      pnpmStoreHost: "/srv/cache/pnpm",
      pnpmStoreDir: "/cache/pnpm-store",
    });
    expect(loadConfig({})).toMatchObject({
      pnpmStoreHost: undefined,
      pnpmStoreDir: "/pnpm-store",
    });
  });

  it("loads runner CodeGraph toggles with enabled defaults", () => {
    expect(loadConfig({})).toMatchObject({
      codegraphInstallEnabled: true,
      codegraphInitEnabled: true,
    });
    expect(loadConfig({
      CODEGRAPH_INSTALL_ENABLED: "false",
      CODEGRAPH_INIT_ENABLED: "0",
    })).toMatchObject({
      codegraphInstallEnabled: false,
      codegraphInitEnabled: false,
    });
    expect(loadConfig({
      CODEGRAPH_INSTALL_ENABLED: "on",
      CODEGRAPH_INIT_ENABLED: "yes",
    })).toMatchObject({
      codegraphInstallEnabled: true,
      codegraphInitEnabled: true,
    });
  });

  it("treats compose's empty PROVIDER_AUTH_DIR injection as unset", () => {
    // docker-compose injects `${PROVIDER_AUTH_DIR:-}` as "" when the operator
    // set nothing; the default MUST still apply or copilot connect 503s.
    expect(loadConfig({ PROVIDER_AUTH_DIR: "", WORKSPACE_ROOT: "/opt/fe" }).providerAuthDir)
      .toBe("/opt/fe/.provider-auth");
    expect(loadConfig({ PROVIDER_AUTH_DIR: "  ", WORKSPACE_ROOT: "/opt/fe" }).providerAuthDir)
      .toBe("/opt/fe/.provider-auth");
    expect(loadConfig({ PROVIDER_AUTH_DIR: "/srv/providers" }).providerAuthDir).toBe("/srv/providers");
  });

  it("keeps the transitional static proxy token accepted unless explicitly switched off", () => {
    expect(loadConfig({}).providerProxyLegacyToken).toBe(true);
    expect(loadConfig({ PROVIDER_PROXY_LEGACY_TOKEN: "false" }).providerProxyLegacyToken).toBe(false);
    expect(loadConfig({ PROVIDER_PROXY_LEGACY_TOKEN: "off" }).providerProxyLegacyToken).toBe(false);
  });

  it("loads the Plannotator annotation mode", () => {
    expect(loadConfig({}).plannotatorMode).toBe("local");
    expect(loadConfig({ PLANNOTATOR_MODE: "local" }).plannotatorMode).toBe("local");
    expect(loadConfig({ PLANNOTATOR_MODE: "remote" }).plannotatorMode).toBe("remote");
  });
});

describe("credential owner sweep config", () => {
  it("defaults to off with a daily period and a delayed first run", () => {
    expect(loadConfig({}).credentialOwnerSweep).toEqual({
      enabled: false,
      intervalMs: 86_400_000,
      initialDelayMs: 300_000,
    });
  });

  it.each(["0", "-1", "abc", "1e9x", ""])("falls back to the defaults on the invalid period %o", (value) => {
    expect(loadConfig({
      CREDENTIAL_OWNER_SWEEP_INTERVAL_MS: value,
      CREDENTIAL_OWNER_SWEEP_INITIAL_DELAY_MS: value,
    }).credentialOwnerSweep).toMatchObject({ intervalMs: 86_400_000, initialDelayMs: 300_000 });
  });

  it("takes valid periods verbatim", () => {
    expect(loadConfig({
      CREDENTIAL_OWNER_SWEEP_INTERVAL_MS: "3600000",
      CREDENTIAL_OWNER_SWEEP_INITIAL_DELAY_MS: "1000",
    }).credentialOwnerSweep).toMatchObject({ intervalMs: 3_600_000, initialDelayMs: 1_000 });
  });

  it.each([
    { value: "true", enabled: true },
    { value: "1", enabled: true },
    { value: "false", enabled: false },
    { value: "nonsense", enabled: false },
    { value: undefined, enabled: false },
  ])("parses CREDENTIAL_OWNER_SWEEP_ENABLED=$value as $enabled", ({ value, enabled }) => {
    expect(loadConfig(value === undefined ? {} : { CREDENTIAL_OWNER_SWEEP_ENABLED: value })
      .credentialOwnerSweep?.enabled).toBe(enabled);
  });
});

describe("secret redaction switches", () => {
  /**
   * The shape fallback is on by default: a deployment that never heard of it
   * should still be protected.
   */
  it("defaults the pattern fallback on", () => {
    const config = loadConfig({});
    expect(config.secretPatternRedactionEnabled).toBe(true);
    expect(patternRedactionEnabled(config)).toBe(true);
  });

  it("parses the switch from the environment", () => {
    const config = loadConfig({
      SECRET_PATTERN_REDACTION_ENABLED: "false",
    });
    expect(patternRedactionEnabled(config)).toBe(false);
  });

  it("keeps the default for an unparseable value rather than flipping it", () => {
    const config = loadConfig({
      SECRET_PATTERN_REDACTION_ENABLED: "maybe",
    });
    expect(patternRedactionEnabled(config)).toBe(true);
  });
});

describe("review view config (review-view-design §2.1, §3.1)", () => {
  it("is on by default with the documented thresholds", () => {
    expect(loadConfig({}).reviewView).toEqual(DEFAULT_REVIEW_VIEW_CONFIG);
    expect(DEFAULT_REVIEW_VIEW_CONFIG).toEqual({
      enabled: true,
      disabledProjects: [],
      batchMaxChangedLines: 1500,
      batchMaxFiles: 40,
      inlineDiffLines: 5000,
      maxFileLines: 2000,
      generatedGlobs: [],
      triviaMaxChangedLines: 20,
      triviaExtensions: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".json", ".vue", ".go", ".yaml", ".yml"],
      triviaMaxFileBytes: 1048576,
      incrementalEnabled: true,
      incrementalMaxChangedRatio: 0.5,
      // §15.1.1 thresholds, from the production size distribution.
      smallMaxChangedLines: 400,
      smallMaxHunks: 24,
      blobMaxBytes: 5 * 1024 * 1024,
      groupConcurrency: 3,
    });
  });

  it("reads every REVIEW_VIEW_* variable", () => {
    expect(loadConfig({
      REVIEW_VIEW_ENABLED: "false",
      REVIEW_VIEW_DISABLED_PROJECTS: "12, group/app",
      REVIEW_VIEW_BATCH_MAX_CHANGED_LINES: "800",
      REVIEW_VIEW_BATCH_MAX_FILES: "25",
      REVIEW_VIEW_INLINE_DIFF_LINES: "9000",
      REVIEW_VIEW_MAX_FILE_LINES: "300",
      REVIEW_VIEW_GENERATED_GLOBS: '["src/gen/**","**/*.pb.go"]',
      REVIEW_VIEW_TRIVIA_MAX_CHANGED_LINES: "0",
      REVIEW_VIEW_TRIVIA_EXTENSIONS: "ts, .PY",
      REVIEW_VIEW_TRIVIA_MAX_FILE_BYTES: "2048",
      // Removed in §16.2 (2026-11-11): still set in an old .env, it is ignored.
      REVIEW_VIEW_DEBOUNCE_SECONDS: "0",
      REVIEW_VIEW_INCREMENTAL_ENABLED: "false",
      REVIEW_VIEW_INCREMENTAL_MAX_CHANGED_RATIO: "0.3",
      REVIEW_VIEW_SMALL_MAX_CHANGED_LINES: "0",
      REVIEW_VIEW_SMALL_MAX_HUNKS: "30",
      REVIEW_VIEW_BLOB_MAX_BYTES: "1024",
      REVIEW_VIEW_GROUP_CONCURRENCY: "5",
    }).reviewView).toEqual({
      enabled: false,
      disabledProjects: ["12", "group/app"],
      batchMaxChangedLines: 800,
      batchMaxFiles: 25,
      inlineDiffLines: 9000,
      maxFileLines: 300,
      generatedGlobs: ["src/gen/**", "**/*.pb.go"],
      triviaMaxChangedLines: 0,
      triviaExtensions: [".ts", ".py"],
      triviaMaxFileBytes: 2048,
      incrementalEnabled: false,
      incrementalMaxChangedRatio: 0.3,
      smallMaxChangedLines: 0,
      smallMaxHunks: 30,
      blobMaxBytes: 1024,
      groupConcurrency: 5,
    });
  });

  it("reads compose's empty pass-through values as unset", () => {
    expect(loadConfig({
      REVIEW_VIEW_ENABLED: "",
      REVIEW_VIEW_DISABLED_PROJECTS: "",
      REVIEW_VIEW_MAX_CHANGED_LINES: "",
      REVIEW_VIEW_MAX_FILES: "",
      REVIEW_VIEW_BATCH_MAX_CHANGED_LINES: "",
      REVIEW_VIEW_BATCH_MAX_FILES: "",
      REVIEW_VIEW_INLINE_DIFF_LINES: "",
      REVIEW_VIEW_MAX_FILE_LINES: "",
      REVIEW_VIEW_GENERATED_GLOBS: "",
      REVIEW_VIEW_TRIVIA_MAX_CHANGED_LINES: "",
      REVIEW_VIEW_TRIVIA_EXTENSIONS: "",
      REVIEW_VIEW_TRIVIA_MAX_FILE_BYTES: "",
      REVIEW_VIEW_DEBOUNCE_SECONDS: "",
      REVIEW_VIEW_INCREMENTAL_ENABLED: "",
      REVIEW_VIEW_INCREMENTAL_MAX_CHANGED_RATIO: "",
      REVIEW_VIEW_GROUP_CONCURRENCY: "",
    }).reviewView).toEqual(DEFAULT_REVIEW_VIEW_CONFIG);
  });

  it("falls back to the defaults on invalid numbers", () => {
    const config = loadConfig({
      REVIEW_VIEW_BATCH_MAX_CHANGED_LINES: "-1",
      REVIEW_VIEW_BATCH_MAX_FILES: "x",
      REVIEW_VIEW_INLINE_DIFF_LINES: "0",
      REVIEW_VIEW_MAX_FILE_LINES: "0",
      REVIEW_VIEW_INCREMENTAL_MAX_CHANGED_RATIO: "1.5",
      REVIEW_VIEW_GROUP_CONCURRENCY: "0",
    });
    expect(config.reviewView).toMatchObject({
      batchMaxChangedLines: 1500,
      batchMaxFiles: 40,
      inlineDiffLines: 5000,
      maxFileLines: 2000,
      incrementalMaxChangedRatio: 0.5,
      groupConcurrency: 3,
    });
  });

  it("ignores the deprecated size caps but names them for the startup warning (§13.1)", () => {
    const env = { REVIEW_VIEW_MAX_CHANGED_LINES: "500", REVIEW_VIEW_MAX_FILES: "20" };
    expect(loadConfig(env).reviewView).toEqual(DEFAULT_REVIEW_VIEW_CONFIG);
    expect(deprecatedReviewViewEnv(env)).toEqual(["REVIEW_VIEW_MAX_CHANGED_LINES", "REVIEW_VIEW_MAX_FILES"]);
    expect(deprecatedReviewViewEnv({ REVIEW_VIEW_MAX_FILES: "" })).toEqual([]);
  });

  it("matches disabled projects by id or path", () => {
    const config = { reviewView: { ...DEFAULT_REVIEW_VIEW_CONFIG, disabledProjects: ["12", "group/app"] } };
    expect(isReviewViewEnabledForProject(config, { id: 12, pathWithNamespace: "x/y" })).toBe(false);
    expect(isReviewViewEnabledForProject(config, { id: 13, pathWithNamespace: "group/app" })).toBe(false);
    expect(isReviewViewEnabledForProject(config, { id: 13, pathWithNamespace: "group/other" })).toBe(true);
    expect(isReviewViewEnabledForProject({}, { id: 1, pathWithNamespace: "a/b" })).toBe(true);
    expect(isReviewViewEnabledForProject({ reviewView: { ...DEFAULT_REVIEW_VIEW_CONFIG, enabled: false } }, { id: 1, pathWithNamespace: "a/b" }))
      .toBe(false);
  });
});
