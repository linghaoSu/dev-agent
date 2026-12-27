import { describe, expect, it, vi } from "vitest";
import { createCredentialAttributionResolver, createCredentialScopeGateRunner } from "../apps/server/src/credential-gate.ts";

import {
  BINDING_VALID_TTL_MS,
  createCredentialResolverCache,
  groupPathsOf,
  resolveCredential,
  type CredentialResolution,
  type CredentialResolutionOk,
  type CredentialResolverCache,
  type CredentialResolverGitLab,
  type ResolveCredentialInput,
} from "../apps/server/src/credential-resolver.ts";
import { createTaskLaunchGate, type LaunchIntent } from "../apps/server/src/task-launch-request.ts";
import {
  CredentialInputError,
  InMemoryStore,
  type CredentialTargetKind,
} from "../apps/server/src/store.ts";

/**
 * #82 P2-12：解析链的端到端集成。
 *
 * 与 `tests/credential-resolver.test.ts` 的分工是本文件存在的理由：那里用手写的
 * `CredentialBindingWithCredential` 字面量喂 resolver，测的是分层规则本身；这里从
 * `store.createCredential` + `store.createCredentialBinding` 出发，经真 `InMemoryStore`
 * 的 `normalizeCredentialTargetRef` 跑到解析结果。两处的归一化是两套独立实现
 * （store 的 trim / system 强制 undefined vs resolver 的 `String(projectId)` 与
 * `groupPathsOf`），口径一旦漂移，双方单测都绿而线上一条绑定也命不中。
 */

const PROJECT_ID = 9;
const PROJECT_PATH = "a/b/proj";

interface SeedCredentialOptions {
  id: string;
  agent?: "claude" | "codex";
  method?: "apikey" | "oauth" | "copilot";
  ownerGitlabUserId?: number;
  ownerUsername?: string;
  disabledReason?: string;
}

async function seedCredential(store: InMemoryStore, options: SeedCredentialOptions): Promise<string> {
  const created = await store.createCredential({
    id: options.id,
    ...(options.method === "copilot" ? {} : { agent: options.agent ?? "claude" }),
    method: options.method ?? "apikey",
    label: `label-${options.id}`,
    ownerGitlabUserId: options.ownerGitlabUserId ?? 7,
    ownerUsername: options.ownerUsername ?? "alice",
    storageDir: options.id,
    ...(options.disabledReason === undefined ? {} : { disabledReason: options.disabledReason }),
  });
  return created.id;
}

async function bind(
  store: InMemoryStore,
  input: {
    credentialId: string;
    runnerAgent?: "codex" | "claude" | "opencode";
    targetKind: CredentialTargetKind;
    targetRef?: string;
    boundAt?: string;
  },
): Promise<string> {
  const record = await store.createCredentialBinding({
    credentialId: input.credentialId,
    ...(input.runnerAgent === undefined ? {} : { runnerAgent: input.runnerAgent }),
    targetKind: input.targetKind,
    ...(input.targetRef === undefined ? {} : { targetRef: input.targetRef }),
    boundByUserId: 1,
    ...(input.boundAt === undefined ? {} : { boundAt: input.boundAt }),
  });
  return record.id;
}

interface GitLabOptions {
  users?: Record<number, { state?: string } | undefined>;
  members?: Record<string, { access_level?: number } | undefined>;
  userError?: () => unknown;
  memberError?: () => unknown;
}

function statusError(statusCode: number): Error {
  return Object.assign(new Error(`GitLab request failed ${statusCode}`), { statusCode });
}

function gitlabStub(options: GitLabOptions = {}) {
  const getUser = vi.fn(async (userId: number) => {
    if (options.userError) throw options.userError();
    if (options.users && userId in options.users) return options.users[userId];
    return { id: userId, username: "alice", state: "active" };
  });
  const memberLookup = async (target: number | string, userId: number) => {
    if (options.memberError) throw options.memberError();
    return options.members?.[`${target}:${userId}`] ?? { access_level: 40 };
  };
  const getProjectMemberAll = vi.fn(memberLookup);
  const getGroupMemberAll = vi.fn(memberLookup);
  const getProject = vi.fn(async (_id: number | string) => ({ id: PROJECT_ID, path_with_namespace: PROJECT_PATH }));
  return { getUser, getProject, getProjectMemberAll, getGroupMemberAll };
}

interface Harness {
  store: InMemoryStore;
  gitlab: ReturnType<typeof gitlabStub>;
  cache: CredentialResolverCache;
  advance(ms: number): void;
  now(): number;
  resolve(overrides?: Partial<ResolveCredentialInput>): Promise<CredentialResolution>;
}

function harness(options: GitLabOptions = {}): Harness {
  const store = new InMemoryStore();
  const gitlab = gitlabStub(options);
  const cache = createCredentialResolverCache();
  // 注入时钟而不是 vi.useFakeTimers：resolver 的缓存写入与过期比较共用这一个
  // 时钟（credential-resolver.ts 的 ResolverCacheInternal 注释），而假定时器会
  // 连 InMemoryStore 的 `new Date()` 与 vitest 自身超时一起冻住。
  let clock = 1_000_000;
  return {
    store,
    gitlab,
    cache,
    advance: (ms: number) => {
      clock += ms;
    },
    now: () => clock,
    resolve: (overrides: Partial<ResolveCredentialInput> = {}) =>
      resolveCredential({
        agent: "claude",
        projectId: PROJECT_ID,
        projectPath: PROJECT_PATH,
        store,
        gitlab: gitlab as unknown as CredentialResolverGitLab,
        cache,
        now: () => clock,
        ...overrides,
      }),
  };
}

function expectOk(result: CredentialResolution): CredentialResolutionOk {
  expect(result).toMatchObject({ ok: true });
  return result as CredentialResolutionOk;
}

describe("credential resolution over the real store (I1: layer hits and targetRef normalization)", () => {
  it("hits every layer when the binding goes through the store's own normalization", async () => {
    for (
      const [targetKind, targetRef, expectedSource, expectedLayerRef] of [
        ["project", String(PROJECT_ID), "project", String(PROJECT_ID)],
        ["group", "a/b", "group", "a/b"],
        ["group", "a", "group", "a"],
        ["system", undefined, "system", undefined],
      ] as const
    ) {
      const h = harness();
      await seedCredential(h.store, { id: "cred_1" });
      await bind(h.store, { credentialId: "cred_1", targetKind, ...(targetRef ? { targetRef } : {}) });

      const result = expectOk(await h.resolve());

      expect([result.source, result.layerRef]).toEqual([expectedSource, expectedLayerRef]);
      expect(result.credentialId).toBe("cred_1");
    }
  });

  it("still matches a targetRef written with surrounding whitespace", async () => {
    // store 侧 trim，resolver 侧不 trim：两边口径一旦分家，这条绑定永远命不中。
    const h = harness();
    await seedCredential(h.store, { id: "cred_1" });
    await bind(h.store, { credentialId: "cred_1", targetKind: "group", targetRef: "  a/b  " });

    expect(expectOk(await h.resolve()).layerRef).toBe("a/b");
  });

  it("forces a system binding's targetRef to undefined and still resolves it", async () => {
    const h = harness();
    await seedCredential(h.store, { id: "cred_1" });
    const bindingId = await bind(h.store, {
      credentialId: "cred_1",
      targetKind: "system",
      targetRef: "ignored-by-the-store",
    });

    expect(await h.store.getCredentialBinding(bindingId)).not.toHaveProperty("targetRef");
    expect(expectOk(await h.resolve()).source).toBe("system");
  });

  it("refuses a blank non-system targetRef at the store boundary", async () => {
    // 空 targetRef 若进到查询里，Prisma 会把 `targetRef: undefined` 读成「无条件」
    // 而放宽到该 kind 的全部绑定 —— 跨组凭证泄露。这是 store 的硬约束，不是 resolver 的。
    const h = harness();
    await seedCredential(h.store, { id: "cred_1" });

    await expect(bind(h.store, { credentialId: "cred_1", targetKind: "group", targetRef: "   " }))
      .rejects.toBeInstanceOf(CredentialInputError);
  });
});

describe("credential resolution over the real store (I2/I3: the trigger's own credential is not enough)", () => {
  it("does not use the owner's credential bound to a different project", async () => {
    // 设计 v3 §3.2 的核心安全性质：凭证跟项目走，不跟人走。触发者本人有一条完全
    // 可用的凭证，只是没绑到本项目 —— 必须拒绝，而不是「反正是他自己的」。
    const h = harness();
    await seedCredential(h.store, { id: "cred_elsewhere" });
    await bind(h.store, { credentialId: "cred_elsewhere", targetKind: "project", targetRef: "4242" });

    const result = await h.resolve();

    expect(result).toMatchObject({ ok: false, reason: "no_binding", retryable: false });
    // 空断言护栏：同一条凭证绑到本项目就必须命中，证明拒绝来自绑定目标而非别的过滤。
    await bind(h.store, { credentialId: "cred_elsewhere", targetKind: "project", targetRef: String(PROJECT_ID) });
    expect(expectOk(await h.resolve()).credentialId).toBe("cred_elsewhere");
  });

  it("does not use a credential bound to a sibling group branch", async () => {
    // groupPathsOf("a/b/proj") = ["a/b", "a"]，不含 "a/x"。
    expect(groupPathsOf(PROJECT_PATH)).toEqual(["a/b", "a"]);
    const h = harness();
    await seedCredential(h.store, { id: "cred_sibling" });
    await bind(h.store, { credentialId: "cred_sibling", targetKind: "group", targetRef: "a/x" });

    expect(await h.resolve()).toMatchObject({ ok: false, reason: "no_binding" });

    await bind(h.store, { credentialId: "cred_sibling", targetKind: "group", targetRef: "a/b" });
    expect(expectOk(await h.resolve()).source).toBe("group");
  });
});

describe("credential resolution over the real store (I4: layer priority and exclusions)", () => {
  it("weights the shared pool above reserves and restores each layer at its own reset", async () => {
    const h = harness();
    const project = { runnerAgent: "codex", targetKind: "project", targetRef: String(PROJECT_ID) } as const;
    for (const [id, owner] of [["plus", 7], ["pro", 8]] as const) {
      await seedCredential(h.store, { id, ownerGitlabUserId: owner, ownerUsername: id, agent: "codex", method: "oauth" });
      await h.store.createCredentialBinding({ ...project, credentialId: id, boundByUserId: owner }, "append");
    }
    await h.store.updateProjectSettings(PROJECT_ID, { credentialDistribution: { codex: "weighted_quota" } });
    const now = h.now();
    const window = (remaining: number, resetsIn: number, minutes = 300) =>
      ({ unit: "percent" as const, remaining, minutes, resetsAt: now + resetsIn });
    await h.store.updateCredential("plus", { reserveQuotaPercent: 20,
      quota: { source: "codex", planType: "plus", observedAt: now, windows: [window(60, 1000)] } });
    await h.store.updateCredential("pro", { reserveQuotaWeeklyPercent: 2,
      quota: { source: "codex", planType: "pro", observedAt: now, windows: [window(80, 1000), window(8, 2000, 10080)] } });
    const pick = async (draw: number) => expectOk(await h.resolve({ agent: "codex", random: () => draw })).credentialId;
    // Plus has 40 usable units, Pro has 120. Exercise the exact 25% boundary without sampling noise.
    expect(await pick(0.249)).toBe("plus");
    expect(await pick(0.25)).toBe("pro");

    for (const [id, group] of [["near", "a/b"], ["far", "a"], ["system", undefined]] as const) {
      await seedCredential(h.store, { id, agent: "codex", method: "oauth" });
      await bind(h.store, group ? { credentialId: id, targetKind: "group", targetRef: group } : { credentialId: id, targetKind: "system" });
    }
    await h.store.updateCredential("pro", { reserveQuotaWeeklyPercent: 8 });
    expect(await pick(0.99)).toBe("plus");
    await h.store.updateCredential("plus", { reserveQuotaPercent: 60 });
    expect(await pick(0.99)).toBe("near");
    await h.store.updateCredential("near", { quota: { source: "codex", observedAt: now, windows: [window(0, 500)] } });
    expect(await pick(0.99)).toBe("far");
    await h.store.updateCredential("far", { quota: { source: "codex", observedAt: now, windows: [window(0, 250)] } });
    expect(await pick(0.99)).toBe("system");
    h.advance(250);
    expect(await pick(0.99)).toBe("far");
    h.advance(250);
    expect(await pick(0.99)).toBe("near");
    h.advance(500);
    expect(await pick(0.99)).toBe("plus");
    h.advance(1000);
    expect(await pick(0.99)).toBe("pro");
  });

  it("prefers the project binding and records the group one as excluded", async () => {
    const h = harness();
    await seedCredential(h.store, { id: "cred_project" });
    await seedCredential(h.store, { id: "cred_group" });
    await bind(h.store, { credentialId: "cred_project", targetKind: "project", targetRef: String(PROJECT_ID) });
    await bind(h.store, { credentialId: "cred_group", targetKind: "group", targetRef: "a/b" });

    const result = expectOk(await h.resolve());

    expect(result.credentialId).toBe("cred_project");
    // group 那条从未被求值过，所以它不在 exclusions 里 —— exclusions 记的是「评估
    // 过并被排除」，不是「没轮到」。断言的是后者不该被误记成前者。
    expect(result.exclusions.map((exclusion) => exclusion.credentialId)).not.toContain("cred_group");
  });

  it("prefers the nearer group when both a/b and a are bound", async () => {
    const h = harness();
    await seedCredential(h.store, { id: "cred_near" });
    await seedCredential(h.store, { id: "cred_far" });
    await bind(h.store, { credentialId: "cred_near", targetKind: "group", targetRef: "a/b" });
    await bind(h.store, { credentialId: "cred_far", targetKind: "group", targetRef: "a" });

    expect(expectOk(await h.resolve()).credentialId).toBe("cred_near");
  });

  it("breaks a tie inside one layer with the newest binding", async () => {
    const h = harness();
    await seedCredential(h.store, { id: "cred_old" });
    await seedCredential(h.store, { id: "cred_new" });
    await bind(h.store, {
      credentialId: "cred_old",
      targetKind: "project",
      targetRef: String(PROJECT_ID),
      boundAt: "2026-01-01T00:00:00.000Z",
    });
    await bind(h.store, {
      credentialId: "cred_new",
      targetKind: "project",
      targetRef: String(PROJECT_ID),
      boundAt: "2026-06-01T00:00:00.000Z",
    });

    expect(expectOk(await h.resolve()).credentialId).toBe("cred_new");
  });
});

describe("credential resolution over the real store (I5/I6: the six denied reasons)", () => {
  it("denies a system binding whose owner is not an auth manager", async () => {
    const h = harness();
    await seedCredential(h.store, { id: "cred_sys", ownerUsername: "alice" });
    await bind(h.store, { credentialId: "cred_sys", targetKind: "system" });

    expect(await h.resolve({ agentAuthManagerUsers: ["bob"] }))
      .toMatchObject({ ok: false, reason: "owner_not_manager" });
    // 开关两侧：同一条绑定在名单内就必须命中。
    expect(expectOk(await h.resolve({ agentAuthManagerUsers: ["Alice"] })).source).toBe("system");
  });

  it("produces each of the six denied reasons from store-built bindings", async () => {
    const cases: {
      reason: string;
      retryable: boolean;
      build: (h: Harness) => Promise<Partial<ResolveCredentialInput>>;
      gitlab?: GitLabOptions;
    }[] = [
      {
        reason: "no_binding",
        retryable: false,
        build: async () => ({}),
      },
      {
        reason: "explicit_not_allowed",
        retryable: false,
        build: async (h) => {
          await seedCredential(h.store, { id: "cred_1" });
          await bind(h.store, { credentialId: "cred_1", targetKind: "project", targetRef: String(PROJECT_ID) });
          return { explicitCredentialId: "cred_other" };
        },
      },
      {
        reason: "owner_inactive",
        retryable: false,
        gitlab: { users: { 7: { state: "blocked" } } },
        build: async (h) => {
          await seedCredential(h.store, { id: "cred_1" });
          await bind(h.store, { credentialId: "cred_1", targetKind: "project", targetRef: String(PROJECT_ID) });
          return {};
        },
      },
      {
        reason: "owner_lost_access",
        retryable: false,
        gitlab: { members: { [`${PROJECT_ID}:7`]: { access_level: 20 } } },
        build: async (h) => {
          await seedCredential(h.store, { id: "cred_1" });
          await bind(h.store, { credentialId: "cred_1", targetKind: "project", targetRef: String(PROJECT_ID) });
          return {};
        },
      },
      {
        reason: "owner_not_manager",
        retryable: false,
        build: async (h) => {
          await seedCredential(h.store, { id: "cred_1" });
          await bind(h.store, { credentialId: "cred_1", targetKind: "system" });
          return { agentAuthManagerUsers: ["someone-else"] };
        },
      },
      {
        reason: "access_check_unavailable",
        retryable: true,
        gitlab: { memberError: () => statusError(503) },
        build: async (h) => {
          await seedCredential(h.store, { id: "cred_1" });
          await bind(h.store, { credentialId: "cred_1", targetKind: "project", targetRef: String(PROJECT_ID) });
          return {};
        },
      },
    ];

    for (const testCase of cases) {
      const h = harness(testCase.gitlab ?? {});
      const overrides = await testCase.build(h);

      const result = await h.resolve(overrides);

      expect(result).toMatchObject({
        ok: false,
        reason: testCase.reason,
        retryable: testCase.retryable,
      });
    }
  });

  it("skips a disabled credential and an agent mismatch before any GitLab call", async () => {
    const h = harness();
    await seedCredential(h.store, { id: "cred_disabled", disabledReason: "owner_blocked" });
    await seedCredential(h.store, { id: "cred_other_agent", agent: "codex" });
    await bind(h.store, { credentialId: "cred_disabled", targetKind: "project", targetRef: String(PROJECT_ID) });
    await bind(h.store, { credentialId: "cred_other_agent", targetKind: "project", targetRef: String(PROJECT_ID) });

    expect(await h.resolve({ agent: "claude" })).toMatchObject({ ok: false, reason: "no_binding" });
    expect(h.gitlab.getUser).not.toHaveBeenCalled();

    // 同一批绑定，copilot 凭证不受 agent 过滤（method 优先），必须命中。
    await seedCredential(h.store, { id: "cred_copilot", method: "copilot" });
    await bind(h.store, { credentialId: "cred_copilot", targetKind: "project", targetRef: String(PROJECT_ID) });
    expect(expectOk(await h.resolve({ agent: "claude" })).credentialId).toBe("cred_copilot");
  });

  it("routes an explicitly slotted Copilot binding only to its selected runner", async () => {
    const h = harness();
    await seedCredential(h.store, { id: "cred_copilot", method: "copilot" });
    await seedCredential(h.store, { id: "cred_claude", agent: "claude" });
    const copilotBindingId = await bind(h.store, {
      credentialId: "cred_copilot",
      runnerAgent: "codex",
      targetKind: "project",
      targetRef: String(PROJECT_ID),
    });
    await h.store.updateCredentialBindingModelMapping(copilotBindingId, { model: "gpt-5.1" });
    await bind(h.store, {
      credentialId: "cred_claude",
      runnerAgent: "claude",
      targetKind: "project",
      targetRef: String(PROJECT_ID),
    });

    expect(expectOk(await h.resolve({ agent: "codex" }))).toMatchObject({
      credentialId: "cred_copilot",
      modelMapping: { model: "gpt-5.1" },
    });
    expect(expectOk(await h.resolve({ agent: "claude" })).credentialId).toBe("cred_claude");
  });
});

describe("credential resolution over the real store (I7: pre-resolve then re-resolve)", () => {
  it("does not carry a group's grant across a project transfer, even for the same queued task and owner", async () => {
    const h = harness();
    const intent = launchIntent();
    const credentialId = await seedCredential(h.store, { id: "shared", agent: "codex", ownerGitlabUserId: 42, ownerUsername: "carol" });
    await bind(h.store, { credentialId, targetKind: "group", targetRef: "a/b" });
    const deps = { store: h.store, gitlab: h.gitlab, cache: h.cache, now: h.now,
      config: { publicBaseUrl: "https://ci.example", agentAuthManagerUsers: [] } };
    const gate = createTaskLaunchGate(deps);
    const preflight = await gate.preflight(intent);
    if (!preflight.admit) throw new Error("Expected the initial group grant");
    expect(preflight.payload.providerPreResolved).toMatchObject({ source: "group", credentialId });
    const task = await h.store.createTask({ ...intent, payload: preflight.payload });
    const run = createCredentialScopeGateRunner(deps);
    const recover = createCredentialAttributionResolver(deps);
    h.gitlab.getProject.mockResolvedValue({ id: PROJECT_ID, path_with_namespace: "other/proj" });
    expect(await run({ task, retryCount: 0 })).toMatchObject({ kind: "blocked", reason: "no_binding" });
    expect(await recover(task)).toBeUndefined();
    const explicit = { ...task, payload: { providerRequest: { credentialId } } };
    expect(await run({ task: explicit, retryCount: 0 })).toMatchObject({ kind: "blocked", reason: "explicit_not_allowed" });
    expect(h.gitlab.getGroupMemberAll).toHaveBeenCalledTimes(1);
    expect(h.gitlab.getGroupMemberAll).toHaveBeenCalledWith("a/b", 42);
    expect(h.gitlab.getProject).toHaveBeenCalledWith(PROJECT_ID);

    // A new task may use a separate grant in the destination group.
    const destination = await seedCredential(h.store, { id: "destination", agent: "codex", ownerGitlabUserId: 42, ownerUsername: "carol" });
    await bind(h.store, { credentialId: destination, targetKind: "group", targetRef: "other" });
    const movedIntent = { ...intent, project: { ...intent.project, pathWithNamespace: "other/proj" } };
    const next = await gate.preflight(movedIntent);
    if (!next.admit) throw new Error("Expected the new group grant");
    expect(next.payload.providerPreResolved).toMatchObject({ credentialId: destination });
    const moved = { ...task, project: movedIntent.project, payload: next.payload };
    expect(await run({ task: moved, retryCount: 0 })).toMatchObject({ kind: "allowed", resolution: { layerRef: "other" } });
    h.gitlab.getGroupMemberAll.mockResolvedValueOnce({ access_level: 20 });
    expect(await run({ task: moved, retryCount: 0 })).toMatchObject({ kind: "blocked", reason: "owner_lost_access" });
  });

  it("rechecks a project binding owner's inherited membership after admission, without a stale fallback", async () => {
    const h = harness();
    const credentialId = await seedCredential(h.store, { id: "project", agent: "codex" });
    await bind(h.store, { credentialId, targetKind: "project", targetRef: String(PROJECT_ID) });
    expectOk(await h.resolve({ agent: "codex" }));
    const task = await h.store.createTask({ ...launchIntent(), payload: {} });
    const run = createCredentialScopeGateRunner({ store: h.store, gitlab: h.gitlab, cache: h.cache, now: h.now,
      config: { publicBaseUrl: "https://ci.example" } });
    h.gitlab.getProjectMemberAll.mockRejectedValueOnce(statusError(502));
    expect(await run({ task, retryCount: 0 })).toMatchObject({ kind: "retry", reason: "access_check_unavailable" });
    h.gitlab.getProjectMemberAll.mockResolvedValueOnce({ access_level: 0 });
    expect(await run({ task, retryCount: 1 })).toMatchObject({ kind: "blocked", reason: "owner_lost_access" });
    expect(h.gitlab.getProject).not.toHaveBeenCalled();
  });

  it("admits a new launch at quota reset even inside the preflight memo window", async () => {
    const h = harness();
    const credentialId = await seedCredential(h.store, { id: "short", agent: "codex", method: "oauth" });
    await bind(h.store, { credentialId, targetKind: "project", targetRef: String(PROJECT_ID) });
    await h.store.updateCredential(credentialId, { quota: { source: "codex", observedAt: h.now(),
      windows: [{ unit: "percent", minutes: 300, remaining: 0, resetsAt: h.now() + 1000 }] } });
    const gate = createTaskLaunchGate({ config: {}, store: h.store, gitlab: h.gitlab, cache: h.cache, now: h.now });
    expect(await gate.preflight(launchIntent())).toMatchObject({ admit: false });
    h.advance(1000);
    expect(await gate.preflight(launchIntent())).toMatchObject({ admit: true, payload: { providerPreResolved: { credentialId } } });
  });

  it("falls from the project layer to system after the project binding is removed", async () => {
    const h = harness();
    await seedCredential(h.store, { id: "cred_project", agent: "codex" });
    await seedCredential(h.store, { id: "cred_system", agent: "codex" });
    const projectBindingId = await bind(h.store, {
      credentialId: "cred_project",
      targetKind: "project",
      targetRef: String(PROJECT_ID),
    });
    await bind(h.store, { credentialId: "cred_system", targetKind: "system" });

    const gate = createTaskLaunchGate({
      config: {},
      store: h.store,
      gitlab: h.gitlab as unknown as CredentialResolverGitLab,
      cache: h.cache,
      now: h.now,
      // 本用例考的是「解绑后重解析换层」，memo 命中会掩盖它。
      memoTtlMs: 0,
    });

    const preflight = await gate.preflight(launchIntent());
    expect(preflight.admit).toBe(true);
    expect(preflight.admit && preflight.payload.providerPreResolved).toMatchObject({
      credentialId: "cred_project",
      source: "project",
    });

    // 入队之后运维把 project 绑定撤了，system 层还在。缓存按 target 失效——
    // 与 P1-5 解绑路由真正调用的那一个方法同名。
    expect(await h.store.deleteCredentialBinding(projectBindingId)).toBe(true);
    h.cache.invalidateTarget("project", String(PROJECT_ID));

    const reResolved = expectOk(await h.resolve({
      agent: "codex",
      agentAuthManagerUsers: ["alice"],
    }));
    expect([reResolved.credentialId, reResolved.source]).toEqual(["cred_system", "system"]);
  });
});

describe("credential resolution over the real store (I8: cache across resolutions)", () => {
  it("reuses the membership verdict until its TTL lapses, and drops it on invalidateOwner", async () => {
    const h = harness();
    await seedCredential(h.store, { id: "cred_1" });
    await bind(h.store, { credentialId: "cred_1", targetKind: "project", targetRef: String(PROJECT_ID) });

    expectOk(await h.resolve());
    expect(h.gitlab.getProjectMemberAll).toHaveBeenCalledTimes(1);
    expectOk(await h.resolve());
    expect(h.gitlab.getProjectMemberAll).toHaveBeenCalledTimes(1);

    // 推进量按 BINDING_VALID_TTL_MS 取。STALE_FALLBACK_MAX_AGE_MS（1h）是另一回事：
    // 它只在 5xx 时参与判定，跨过它会落进「缓存过期且连陈旧兜底都不给」的另一条分支。
    h.advance(BINDING_VALID_TTL_MS + 1);
    expectOk(await h.resolve());
    expect(h.gitlab.getProjectMemberAll).toHaveBeenCalledTimes(2);

    h.cache.invalidateOwner(7);
    expectOk(await h.resolve());
    expect(h.gitlab.getUser).toHaveBeenCalledTimes(3);
    expect(h.gitlab.getProjectMemberAll).toHaveBeenCalledTimes(3);
  });
});

function launchIntent(): LaunchIntent {
  return {
    project: {
      id: PROJECT_ID,
      pathWithNamespace: PROJECT_PATH,
      webUrl: `https://gitlab.example/${PROJECT_PATH}`,
      defaultBranch: "main",
    },
    mergeRequest: {
      iid: 45,
      title: "MR",
      sourceBranch: "feature",
      targetBranch: "main",
      webUrl: `https://gitlab.example/${PROJECT_PATH}/-/merge_requests/45`,
    },
    agent: "codex",
    trigger: "MR_UPDATED_REVIEW",
    explicit: {},
    triggerActor: { gitlabUserId: 7, username: "alice" },
    headSha: "sha-1",
  };
}
