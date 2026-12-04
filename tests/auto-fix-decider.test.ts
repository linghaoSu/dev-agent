import { describe, expect, it, vi } from "vitest";

import {
  buildMergeRequestAutoFixDecisionPrompt,
  AUTO_FIX_CREDENTIAL_LOOKUP_ERROR_REASON,
  createRunnerMergeRequestAutoFixDecider,
  parseMergeRequestAutoFixDecision,
  type MergeRequestAutoFixDecisionInput,
} from "../apps/server/src/auto-fix-decider.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";

describe("MR auto-fix decider", () => {
  it("parses direct JSON decisions from lightweight runner output", () => {
    expect(parseMergeRequestAutoFixDecision([
      "some runner metadata",
      "{\"shouldFix\":true,\"shouldSupersedeActiveFix\":false,\"reason\":\"actionable but active fix can continue\"}",
    ].join("\n"))).toEqual({
      shouldFix: true,
      shouldSupersedeActiveFix: false,
      reason: "actionable but active fix can continue",
    });
  });

  it("parses nested text decisions from JSON event streams", () => {
    expect(parseMergeRequestAutoFixDecision(JSON.stringify({
      type: "message",
      message: "```json\n{\"shouldFix\":false,\"shouldSupersedeActiveFix\":false,\"reason\":\"ordinary discussion\"}\n```",
    }))).toEqual({
      shouldFix: false,
      shouldSupersedeActiveFix: false,
      reason: "ordinary discussion",
    });
  });

  it("fails closed when output has no valid decision JSON", () => {
    expect(parseMergeRequestAutoFixDecision("no structured output")).toEqual({
      shouldFix: false,
      shouldSupersedeActiveFix: false,
      reason: "auto-fix decision output did not contain a valid JSON decision",
    });
  });

  it("builds a bounded JSON-only decision prompt with active task context", () => {
    const prompt = buildMergeRequestAutoFixDecisionPrompt({
      project: { id: 123, pathWithNamespace: "group/project" },
      mergeRequest: {
        iid: 45,
        title: "Bot MR",
        sourceBranch: "feature",
        targetBranch: "main",
      },
      headSha: "sha-from-api",
      source: {
        kind: "discussion",
        discussionId: "discussion-1",
        noteBody: "请判断这个评论是否需要新的修复。",
      },
      activeAutoFixTasks: [{
        id: "task-1",
        status: "RUNNING",
        createdAt: "2026-06-23T00:00:00.000Z",
        source: {
          kind: "discussion",
          discussionId: "discussion-0",
          noteBody: "之前的修复请求",
        },
      }],
    });

    expect(prompt).toContain("\"shouldFix\":boolean");
    expect(prompt).toContain("When uncertain, prefer shouldFix=false");
    expect(prompt).toContain("\"activeAutoFixTasks\"");
    expect(prompt).toContain("请判断这个评论是否需要新的修复。");
  });
});

/**
 * #82 P2-6: the auto-fix decision path resolves a credential of its own (it has
 * no task row, so it cannot go through the worker gate).
 */
describe("MR auto-fix decider credential scope", () => {
  function createConfig(overrides: Partial<AppConfig> = {}): AppConfig {
    return {
      port: 8787,
      publicBaseUrl: "https://ci-agent.example",
      gitlabUrl: "https://gitlab.example",
      gitlabToken: "token",
      botUsername: "labmate",
      agentGitUserName: "dev-agent-bot",
      agentGitUserEmail: "dev-agent@users.noreply.github.com",
      ignoredUsers: [],
      mrAutoFixEnabled: true,
      defaultAgent: "codex",
      autoFixDecisionAgent: "codex",
      runnerImage: "runner:latest",
      workspaceRoot: "/tmp/ci-agent",
      defaultBranch: "main",
      credentialsRootHost: "/opt/fe-agent/credentials",
      credentialsRoot: "/opt/fe-agent/credentials",
      codexHomeHost: "/opt/fe-agent/secrets/codex-home",
      claudeConfigHost: "/opt/fe-agent/secrets/claude",
      opencodeConfigHost: "/opt/fe-agent/secrets/opencode",
      ...overrides,
    };
  }

  function decisionInput(): MergeRequestAutoFixDecisionInput {
    return {
      project: { id: 123, pathWithNamespace: "group/sub/project" },
      mergeRequest: { iid: 45, title: "Bot MR", sourceBranch: "feature", targetBranch: "main" },
      headSha: "sha-1",
      source: { kind: "discussion", discussionId: "d-1", noteBody: "请修" },
      activeAutoFixTasks: [],
    };
  }

  function decidingRunner() {
    return {
      executePrompt: vi.fn(async (_options: unknown, handlers: { onStdout(line: string): void }) => {
        handlers.onStdout("{\"shouldFix\":true,\"shouldSupersedeActiveFix\":false,\"reason\":\"actionable\"}");
        return 0;
      }),
    } as unknown as DockerAgentRunner;
  }

  function okResolution() {
    return {
      ok: true as const,
      credentialId: "cred_1",
      bindingId: "bind_1",
      ownerGitlabUserId: 42,
      ownerUsername: "carol",
      label: "team-label",
      method: "oauth" as const,
      source: "system" as const,
      exclusions: [],
    };
  }

  function deniedResolution() {
    return { ok: false as const, reason: "no_binding" as const, retryable: false, exclusions: [] };
  }

  function credentialStore(overrides: Record<string, unknown> = {}) {
    return {
      createAuditEvent: vi.fn(async () => undefined),
      listRunPreferences: vi.fn(async () => []),
      getCredential: vi.fn(async () => ({
        id: "cred_1",
        agent: "codex" as const,
        method: "oauth" as const,
        label: "team-label",
        ownerGitlabUserId: 42,
        ownerUsername: "carol",
        storageDir: "cred_1",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      })),
      ...overrides,
    };
  }

  function promptCall(runner: DockerAgentRunner) {
    return (runner.executePrompt as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as {
      agent: string;
      env: Record<string, string>;
      volumeMounts: Array<{ source: string; destination: string }>;
    } | undefined;
  }

  it("mounts only the resolved credential dir under enforce and audits the use", async () => {
    const runner = decidingRunner();
    const store = credentialStore();

    await createRunnerMergeRequestAutoFixDecider({
      config: createConfig(),
      runner,
      store: store as never,
      resolveCredential: async () => okResolution(),
      logger: { info: vi.fn(), warn: vi.fn() },
    }).decide(decisionInput());

    const call = promptCall(runner)!;
    expect(call.volumeMounts).toContainEqual(expect.objectContaining({
      source: "/opt/fe-agent/credentials/cred_1",
      destination: "/run/secrets/codex-home",
    }));
    expect(call.volumeMounts).not.toContainEqual(expect.objectContaining({
      source: "/opt/fe-agent/secrets/claude",
    }));
    // Mounts and env move together, or the CLI reads a directory nobody mounted.
    expect(call.env).toMatchObject({ CODEX_HOME: "/run/secrets/codex-home" });
    expect(call.env).not.toHaveProperty("CLAUDE_CONFIG_DIR");
    const audit = (store.createAuditEvent.mock.calls as unknown as Array<[{ action: string; result: string }]>)[0]![0];
    expect(audit.action).toBe("credential_used");
    expect(JSON.parse(audit.result)).toMatchObject({ source: "system", agent: "codex" });
  });

  it("refuses to fix under enforce when no credential resolves", async () => {
    const runner = decidingRunner();
    const store = credentialStore();

    const decision = await createRunnerMergeRequestAutoFixDecider({
      config: createConfig(),
      runner,
      store: store as never,
      resolveCredential: async () => deniedResolution(),
      logger: { info: vi.fn(), warn: vi.fn() },
    }).decide(decisionInput());

    expect(runner.executePrompt).not.toHaveBeenCalled();
    expect(decision).toMatchObject({
      shouldFix: false,
      shouldSupersedeActiveFix: false,
      reason: "credential scope denied",
    });
  });

  it("keeps the denial reason out of the decision string it hands to the task row", async () => {
    // `reason` lands in the IGNORED task's errorMessage, which project
    // REPORTER+ can read: it must not disclose that some other user is
    // deactivated / lost access / is not a manager.
    for (const reason of ["owner_lost_access", "owner_inactive", "owner_not_manager"] as const) {
      const store = credentialStore();
      const logger = { info: vi.fn(), warn: vi.fn() };

      const decision = await createRunnerMergeRequestAutoFixDecider({
        config: createConfig(),
        runner: decidingRunner(),
        store: store as never,
        resolveCredential: async () => ({ ok: false as const, reason, retryable: false, exclusions: [] }),
        logger,
      }).decide(decisionInput());

      expect(decision.reason).toBe("credential scope denied");
      expect(decision.reason).not.toContain(reason);
      // The operator-facing surfaces still carry it.
      expect(logger.info.mock.calls.flat().join(" ")).toContain(reason);
      const audit = (store.createAuditEvent.mock.calls as unknown as Array<[{ result: string }]>)[0]![0];
      expect(JSON.parse(audit.result)).toMatchObject({ reason });
    }
  });

  it("refuses to fix under enforce when the resolved credential cannot be injected on this path", async () => {
    // This path never routes through the Copilot proxy, so a copilot credential
    // would leave the decision CLI with no credential dir AND no *_CONFIG_DIR —
    // the container would exit non-zero and masquerade as a runner crash.
    const runner = decidingRunner();
    const store = credentialStore({
      getCredential: vi.fn(async () => ({
        id: "cred_1",
        method: "copilot" as const,
        label: "team-label",
        ownerGitlabUserId: 42,
        ownerUsername: "carol",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      })),
    });
    const logger = { info: vi.fn(), warn: vi.fn() };

    const decision = await createRunnerMergeRequestAutoFixDecider({
      config: createConfig(),
      runner,
      store: store as never,
      resolveCredential: async () => ({ ...okResolution(), method: "copilot" as const }),
      logger,
    }).decide(decisionInput());

    expect(runner.executePrompt).not.toHaveBeenCalled();
    expect(decision).toMatchObject({ shouldFix: false, reason: "credential scope denied" });
    const denied = (store.createAuditEvent.mock.calls as unknown as Array<[{ action: string; result: string }]>)
      .map(([event]) => event)
      .find((event) => event.action === "credential_denied")!;
    expect(JSON.parse(denied.result)).toMatchObject({ injectionCause: "copilot-on-native-route" });
    expect(logger.warn).toHaveBeenCalled();
  });

  it("follows the layered preference agent", async () => {
    const rows = [{
      scopeKind: "project" as const,
      scopeRef: "123",
      defaultAgent: "claude" as const,
      updatedAt: "2026-01-01T00:00:00.000Z",
    }];
    for (const expectedAgent of ["claude"] as const) {
      const runner = decidingRunner();
      const store = credentialStore({ listRunPreferences: vi.fn(async () => rows) });

      await createRunnerMergeRequestAutoFixDecider({
        config: createConfig(),
        runner,
        store: store as never,
        resolveCredential: async () => okResolution(),
        logger: { info: vi.fn(), warn: vi.fn() },
      }).decide(decisionInput());

      expect(promptCall(runner)!.agent).toBe(expectedAgent);
    }
  });

  it("resolves preferences without a user layer", async () => {
    // The removed user layer must stay out of every resolution path, including
    // this background decision that has no trigger actor.
    const store = credentialStore();
    await createRunnerMergeRequestAutoFixDecider({
      config: createConfig(),
      runner: decidingRunner(),
      store: store as never,
      resolveCredential: async () => okResolution(),
      logger: { info: vi.fn(), warn: vi.fn() },
    }).decide(decisionInput());

    const chain = (store.listRunPreferences.mock.calls as unknown as Array<[Array<{ scopeKind: string }>]>)[0]![0];
    expect(chain.map((scope) => scope.scopeKind)).toEqual(["project", "group", "group", "system"]);
  });

  it("does not fix and launches nothing when the credential lookup itself blows up", async () => {
    // A lookup error is not "no credential", but it is no licence to start the
    // decision container on the deployment-wide credentials either. The next
    // pipeline event decides again, so no retry is needed here.
    const runner = decidingRunner();
    const store = credentialStore({
      getCredential: vi.fn(async () => { throw new Error("db down"); }),
    });
    const logger = { info: vi.fn(), warn: vi.fn() };

    const decision = await createRunnerMergeRequestAutoFixDecider({
      config: createConfig(),
      runner,
      store: store as never,
      resolveCredential: async () => okResolution(),
      logger,
    }).decide(decisionInput());

    expect(decision).toEqual({
      shouldFix: false,
      shouldSupersedeActiveFix: false,
      reason: AUTO_FIX_CREDENTIAL_LOOKUP_ERROR_REASON,
    });
    expect(decision.reason).toContain("凭证门禁 / 凭证注入查询异常");
    expect(decision.reason).not.toContain("db down");
    expect(runner.executePrompt).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalled();
  });

  it("does not fix and launches nothing when the resolver itself throws", async () => {
    const runner = decidingRunner();
    const store = credentialStore();
    const logger = { info: vi.fn(), warn: vi.fn() };

    const decision = await createRunnerMergeRequestAutoFixDecider({
      config: createConfig(),
      runner,
      store: store as never,
      resolveCredential: async () => { throw new Error("bindings query timed out"); },
      logger,
    }).decide(decisionInput());

    expect(decision).toEqual({
      shouldFix: false,
      shouldSupersedeActiveFix: false,
      reason: AUTO_FIX_CREDENTIAL_LOOKUP_ERROR_REASON,
    });
    expect(decision.reason).not.toContain("bindings query timed out");
    expect(runner.executePrompt).not.toHaveBeenCalled();
    expect(store.createAuditEvent).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalled();
  });
});
