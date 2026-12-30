import { describe, expect, it, vi } from "vitest";

import {
  BINDING_VALID_TTL_MS,
  credentialAttributionOf,
  createCredentialResolverCache,
  OWNER_ACTIVE_TTL_MS,
  resolveCredential,
  STALE_FALLBACK_MAX_AGE_MS,
  type CredentialResolution,
  type CredentialResolutionOk,
  type ResolveCredentialInput,
} from "../apps/server/src/credential-resolver.ts";
import { assertInjectionUnderEnforce } from "../apps/server/src/credential-injection.ts";
import { MIGRATION_PENDING_CUTOVER } from "../apps/server/src/credential-migration.ts";
import { credentialCandidatesForAgent } from "../apps/server/src/credential-system-fallback.ts";
import type { CredentialBindingWithCredential, CredentialMethod, CredentialTargetKind } from "../apps/server/src/store.ts";

interface BindingSpec {
  id: string;
  credentialId?: string;
  targetKind: CredentialTargetKind;
  targetRef?: string;
  boundAt?: string;
  owner?: number;
  ownerUsername?: string;
  agent?: "claude" | "codex" | "opencode";
  method?: CredentialMethod;
  runnerAgent?: "claude" | "codex" | "opencode";
  modelMapping?: Record<string, string>;
  disabledReason?: string;
}

function binding(spec: BindingSpec): CredentialBindingWithCredential {
  const credentialId = spec.credentialId ?? `cred-${spec.id}`;
  return {
    id: spec.id,
    credentialId,
    targetKind: spec.targetKind,
    ...(spec.targetRef === undefined ? {} : { targetRef: spec.targetRef }),
    ...(spec.runnerAgent === undefined ? {} : { runnerAgent: spec.runnerAgent }),
    ...(spec.modelMapping === undefined ? {} : { modelMapping: spec.modelMapping }),
    boundByUserId: 1,
    boundAt: spec.boundAt ?? "2026-01-01T00:00:00.000Z",
    credential: {
      id: credentialId,
      ...(!spec.method || spec.method === "apikey" || spec.method === "oauth" ? { agent: spec.agent ?? "claude" } : {}),
      method: spec.method ?? "apikey",
      label: `label-${credentialId}`,
      ownerGitlabUserId: spec.owner ?? 7,
      ownerUsername: spec.ownerUsername ?? "alice",
      ...(spec.disabledReason === undefined ? {} : { disabledReason: spec.disabledReason }),
    },
  };
}

function statusError(statusCode: number): Error {
  return Object.assign(new Error(`GitLab request failed ${statusCode}`), { statusCode });
}

interface HarnessOptions {
  bindings?: CredentialBindingWithCredential[];
  users?: Record<number, { state?: string } | undefined>;
  members?: Record<string, { access_level?: number } | undefined>;
  userError?: () => unknown;
  memberError?: () => unknown;
}

function harness(options: HarnessOptions = {}) {
  const listCredentialBindingsForTargets = vi.fn(
    async (_targets: readonly { targetKind: CredentialTargetKind; targetRef?: string }[]) => options.bindings ?? [],
  );
  const getUser = vi.fn(async (userId: number) => {
    if (options.userError) throw options.userError();
    if (options.users && userId in options.users) return options.users[userId];
    return { id: userId, state: "active" };
  });
  const memberLookup = async (target: number | string, userId: number) => {
    if (options.memberError) throw options.memberError();
    return options.members?.[`${target}:${userId}`] ?? { access_level: 40 };
  };
  const getProjectMemberAll = vi.fn(memberLookup);
  const getGroupMemberAll = vi.fn(memberLookup);
  const getProject = vi.fn(async () => ({ id: 9, path_with_namespace: "a/b/proj" }));
  let clock = 1_000_000;
  const base: ResolveCredentialInput = {
    agent: "claude",
    projectId: 9,
    projectPath: "a/b/proj",
    store: { listCredentialBindingsForTargets },
    gitlab: { getUser, getProject, getProjectMemberAll, getGroupMemberAll },
    cache: createCredentialResolverCache(),
    now: () => clock,
  };
  return {
    listCredentialBindingsForTargets,
    getUser,
    getProject,
    getProjectMemberAll,
    getGroupMemberAll,
    cache: base.cache,
    advance: (ms: number) => {
      clock += ms;
    },
    resolve: (overrides: Partial<ResolveCredentialInput> = {}): Promise<CredentialResolution> =>
      resolveCredential({ ...base, ...overrides }),
    resolveLive: () => resolveCredential({ ...base, cache: undefined, requireLiveAccess: true }),
  };
}

function expectOk(result: CredentialResolution): CredentialResolutionOk {
  expect(result.ok).toBe(true);
  return result as CredentialResolutionOk;
}

describe("resolveCredential candidate filter", () => {
  it("picks, per agent, the first candidate credentialCandidatesForAgent offers", async () => {
    // The admin list and the resolver share this filter; an exact runner row,
    // a legacy Copilot wildcard, an unmapped method and per-agent native rows
    // tell the two apart if the resolver ever filters on its own.
    const bindings = [
      binding({ id: "legacy", targetKind: "system", method: "copilot", boundAt: "2026-09-17T10:00:02.000Z" }),
      binding({ id: "exact", targetKind: "system", agent: "codex", runnerAgent: "codex", boundAt: "2026-09-17T10:00:01.000Z" }),
      binding({ id: "unmapped", targetKind: "system", method: "openai_responses", runnerAgent: "codex", boundAt: "2026-09-17T10:00:03.000Z" }),
      binding({ id: "native-opencode", targetKind: "system", agent: "opencode", boundAt: "2026-09-17T10:00:00.000Z" }),
      binding({ id: "native-claude", targetKind: "system", agent: "claude", boundAt: "2026-09-17T09:00:00.000Z" }),
    ];
    for (const agent of ["codex", "claude", "opencode"] as const) {
      const expected = credentialCandidatesForAgent(bindings, agent)[0]?.id;
      expect(expected, agent).toBeDefined();
      const result = expectOk(await harness({ bindings }).resolve({ agent }));
      expect(result.bindingId, agent).toBe(expected);
    }
  });
});

describe("resolveCredential layering", () => {
  it("hits each layer on its own with the right source and layerRef", async () => {
    const project = expectOk(await harness({ bindings: [binding({ id: "p", targetKind: "project", targetRef: "9" })] }).resolve());
    expect([project.source, project.layerRef]).toEqual(["project", "9"]);

    const group = expectOk(await harness({ bindings: [binding({ id: "g", targetKind: "group", targetRef: "a/b" })] }).resolve());
    expect([group.source, group.layerRef]).toEqual(["group", "a/b"]);

    const system = expectOk(await harness({ bindings: [binding({ id: "s", targetKind: "system" })] }).resolve());
    expect(system.source).toBe("system");
    expect(system.layerRef).toBeUndefined();
  });

  it("prefers project over group", async () => {
    const result = expectOk(await harness({
      bindings: [binding({ id: "g", targetKind: "group", targetRef: "a/b" }), binding({ id: "p", targetKind: "project", targetRef: "9" })],
    }).resolve());
    expect(result.bindingId).toBe("p");
  });

  it("walks group namespaces nearest first", async () => {
    const near = expectOk(await harness({
      bindings: [binding({ id: "far", targetKind: "group", targetRef: "a" }), binding({ id: "near", targetKind: "group", targetRef: "a/b" })],
    }).resolve());
    expect(near.bindingId).toBe("near");

    const far = expectOk(await harness({ bindings: [binding({ id: "far", targetKind: "group", targetRef: "a" })] }).resolve());
    expect(far.bindingId).toBe("far");
  });

  it("queries exactly project, each group and system, with no blank targetRef", async () => {
    const app = harness();
    await app.resolve();
    expect(app.listCredentialBindingsForTargets.mock.calls[0]![0]).toEqual([
      { targetKind: "project", targetRef: "9" },
      { targetKind: "group", targetRef: "a/b" },
      { targetKind: "group", targetRef: "a" },
      { targetKind: "system" },
    ]);
  });

  it("produces no group targets for a namespace-less or empty project path", async () => {
    const bare = harness();
    await bare.resolve({ projectPath: "c" });
    expect(bare.listCredentialBindingsForTargets.mock.calls[0]![0]).toEqual([
      { targetKind: "project", targetRef: "9" },
      { targetKind: "system" },
    ]);

    const empty = harness();
    await empty.resolve({ projectPath: "" });
    expect(empty.listCredentialBindingsForTargets.mock.calls[0]![0]).toEqual([
      { targetKind: "project", targetRef: "9" },
      { targetKind: "system" },
    ]);
  });
});

describe("resolveCredential explicit selection", () => {
  it("reports the layer the explicitly chosen binding actually lives on", async () => {
    const result = expectOk(await harness({
      bindings: [binding({ id: "g", credentialId: "want", targetKind: "group", targetRef: "a" })],
    }).resolve({ explicitCredentialId: "want" }));
    expect([result.source, result.layerRef]).toEqual(["explicit", "a"]);
  });

  it("denies without falling back when the explicit credential is not a candidate", async () => {
    const result = await harness({
      bindings: [binding({ id: "p", credentialId: "other", targetKind: "project", targetRef: "9" })],
    }).resolve({ explicitCredentialId: "want" });
    expect(result).toMatchObject({ ok: false, reason: "explicit_not_allowed", retryable: false });
  });

  it("denies without falling back when the explicit candidate's owner is blocked", async () => {
    const result = await harness({
      bindings: [
        binding({ id: "e", credentialId: "want", targetKind: "project", targetRef: "9", owner: 8 }),
        binding({ id: "s", targetKind: "system" }),
      ],
      users: { 8: { state: "blocked" } },
    }).resolve({ explicitCredentialId: "want" });
    expect(result).toMatchObject({ ok: false, reason: "explicit_not_allowed", retryable: false });
  });

  it("returns a retryable unavailable when the explicit candidate's only obstacle is a 5xx", async () => {
    const result = await harness({
      bindings: [binding({ id: "e", credentialId: "want", targetKind: "project", targetRef: "9" })],
      userError: () => statusError(502),
    }).resolve({ explicitCredentialId: "want" });
    expect(result).toMatchObject({ ok: false, reason: "access_check_unavailable", retryable: true });
  });

  it("falls through to another binding of the same credential when the newest one lost access", async () => {
    const result = expectOk(await harness({
      bindings: [
        binding({ id: "g", credentialId: "want", targetKind: "group", targetRef: "a", boundAt: "2026-02-01T00:00:00.000Z" }),
        binding({ id: "p", credentialId: "want", targetKind: "project", targetRef: "9", boundAt: "2026-01-01T00:00:00.000Z" }),
      ],
      members: { "a:7": { access_level: 20 } },
    }).resolve({ explicitCredentialId: "want" }));
    expect([result.source, result.layerRef, result.bindingId]).toEqual(["explicit", "9", "p"]);
  });

  it("denies only after every binding of the explicit credential is definitively excluded", async () => {
    const result = await harness({
      bindings: [
        binding({ id: "g", credentialId: "want", targetKind: "group", targetRef: "a", boundAt: "2026-02-01T00:00:00.000Z" }),
        binding({ id: "p", credentialId: "want", targetKind: "project", targetRef: "9", boundAt: "2026-01-01T00:00:00.000Z" }),
      ],
      members: { "a:7": { access_level: 20 }, "9:7": { access_level: 20 } },
    }).resolve({ explicitCredentialId: "want" });
    expect(result).toMatchObject({ ok: false, reason: "explicit_not_allowed", retryable: false });
  });
});

describe("resolveCredential static filtering", () => {
  it("filters AGY Issue plans after authorized fallback expansion and ignores unrelated quota failures", async () => {
    const agent = "addon-agy";
    const input = { agent, requireAgyOAuth: true, codingAgentAddons: [{ id: agent, displayName: "AGY",
      login: ["apikey", "interactive"], image: "example.test/agy@sha256:" + "a".repeat(64) }] } satisfies Partial<ResolveCredentialInput>;
    const row = (id: string, method: "apikey" | "oauth", addonLoginMethod?: string): CredentialBindingWithCredential => {
      const grant = binding({ id, method, targetKind: "project", targetRef: "9" });
      return { ...grant, runnerAgent: agent, credential: { ...grant.credential, agent, addonLoginMethod } };
    };
    const key = row("key", "apikey");
    const account = row("account", "oauth", "interactive");
    const suspended = { ...account, suspendedFor: [agent] };
    const linked = { ...key, fallbackIds: [account.id] };
    const app = harness({ bindings: [linked, suspended] });
    expect(await app.resolve(input)).toMatchObject({ ok: true, bindingId: account.id });
    expect(await app.resolve({ ...input, explicitCredentialId: key.credentialId })).toMatchObject({ ok: false, reason: "explicit_not_allowed" });
    expect(await app.resolve({ ...input, retainedBindingId: key.id })).toMatchObject({ ok: false, reason: "no_binding" });
    const unrelated = harness({ bindings: [{ ...key, exhausted: true }, suspended, row("legacy", "oauth")] });
    expect(await unrelated.resolve(input)).toMatchObject({ ok: false, reason: "no_binding" });
    expect(unrelated.getUser).not.toHaveBeenCalled();
    expect(await harness({ bindings: [{ ...account, exhausted: true }] }).resolve(input))
      .toMatchObject({ ok: false, reason: "quota_exhausted" });
  });

  it("retains only an eligible binding without reshuffling new requests or bypassing quota and suspension", async () => {
    const project = { targetKind: "project", targetRef: "9", runnerAgent: "claude" } as const;
    const saved = binding({ ...project, id: "a" });
    const other = binding({ ...project, id: "z" });
    const resolve = (candidate: CredentialBindingWithCredential, retainedBindingId?: string) => harness().resolve({
      store: {
        listCredentialBindingsForTargets: async () => [candidate, other],
        getProjectSettings: async () => ({ credentialDistribution: { claude: "weighted_quota" as const } }),
      },
      random: () => 0, retainedBindingId,
    });
    expect(expectOk(await resolve(saved)).bindingId).toBe(other.id);
    expect(expectOk(await resolve(saved, saved.id)).bindingId).toBe(saved.id);
    expect(await resolve({ ...saved, suspendedFor: ["claude"] }, saved.id)).toMatchObject({ ok: false, reason: "no_binding" });
    expect(await resolve({ ...saved, exhausted: true }, saved.id)).toMatchObject({ ok: false, reason: "quota_exhausted" });
    expect(await resolve(saved, "revoked")).toMatchObject({ ok: false, reason: "no_binding" });
  });

  it("checks quota only for otherwise eligible routes and still prefers a usable fallback", async () => {
    const row = { ...binding({ id: "p", targetKind: "project", targetRef: "9" }), exhausted: true };
    const unknown = await harness({ bindings: [row] }).resolve();
    expect(unknown).toMatchObject({ ok: false, reason: "quota_exhausted" });
    expect(unknown).not.toHaveProperty("quotaRetryAt");
    const timed = { ...row, quota: { source: "codex" as const, observedAt: 1_000_000,
      windows: [{ unit: "percent" as const, remaining: 0, minutes: 300, resetsAt: 1_060_000 }] } };
    const denied = await harness({ bindings: [timed], members: { "9:7": { access_level: 20 } } }).resolve();
    expect(denied).toMatchObject({ ok: false });
    expect(denied).not.toHaveProperty("quotaRetryAt");
    const app = harness({ bindings: [row, binding({ id: "s", targetKind: "system" })] });
    expect(expectOk(await app.resolve()).bindingId).toBe("s");
    expect(app.getProjectMemberAll).not.toHaveBeenCalled();
  });

  it("tries multiple project contributors in signup order after personal fallbacks and before inherited routes", async () => {
    const project = { targetKind: "project", targetRef: "9", runnerAgent: "claude" } as const;
    const main = { ...binding({ ...project, id: "main" }), exhausted: true, fallbackIds: ["own"] };
    const own = { ...binding({ ...project, id: "own" }), suspendedFor: ["claude"] };
    const first = { ...binding({ ...project, id: "z", owner: 8 }), suspendedFor: ["claude"], projectFallback: true };
    const second = { ...binding({ ...project, id: "a", owner: 9, boundAt: "2026-02-01T00:00:00.000Z" }),
      suspendedFor: ["claude"], projectFallback: true };
    const bindings = [second, first, main, binding({ targetKind: "group", targetRef: "a", id: "group" })];
    expect(expectOk(await harness({ bindings: [...bindings, own] }).resolve()).bindingId).toBe("own");
    expect(expectOk(await harness({ bindings }).resolve()).bindingId).toBe("z");
    expect(expectOk(await harness({ bindings, members: { "9:8": { access_level: 20 } } }).resolve()).bindingId).toBe("a");
    expect(expectOk(await harness({ bindings, users: { 8: undefined, 9: undefined } }).resolve()).bindingId).toBe("group");
  });

  it("tries multiple group contributors in signup order before parent group and system fallbacks", async () => {
    const group = { targetKind: "group", targetRef: "a/b", runnerAgent: "claude" } as const;
    const main = { ...binding({ ...group, id: "main" }), exhausted: true };
    const first = { ...binding({ ...group, id: "z", owner: 8 }), suspendedFor: ["claude"], projectFallback: true };
    const second = { ...binding({ ...group, id: "a", owner: 9, boundAt: "2026-02-01T00:00:00.000Z" }),
      suspendedFor: ["claude"], projectFallback: true };
    const parent = binding({ targetKind: "group", targetRef: "a", id: "parent" });
    const bindings = [second, first, main, parent];
    expect(expectOk(await harness({ bindings }).resolve()).bindingId).toBe("z");
    expect(expectOk(await harness({ bindings, members: { "a/b:8": { access_level: 20 } } }).resolve()).bindingId).toBe("a");
    expect(expectOk(await harness({ bindings, users: { 8: undefined, 9: undefined } }).resolve()).bindingId).toBe("parent");
  });

  it("keeps personal fallbacks behind a demoted project primary", async () => {
    const project = { targetKind: "project", targetRef: "9", runnerAgent: "claude" } as const;
    const main = { ...binding({ ...project, id: "new", owner: 8 }), exhausted: true };
    const old = { ...binding({ ...project, id: "old", owner: 7 }), projectFallback: true,
      suspendedFor: ["claude"], exhausted: true, fallbackIds: ["private"] };
    const personal = { ...binding({ ...project, id: "private", owner: 7 }), suspendedFor: ["claude"] };
    const inherited = binding({ targetKind: "group", targetRef: "a", id: "group" });
    expect(expectOk(await harness({ bindings: [inherited, main, old, personal] }).resolve()).bindingId).toBe("private");
    expect(expectOk(await harness({ bindings: [inherited, main, personal] }).resolve()).bindingId).toBe("group");
  });

  it("reports no_binding when nothing is bound", async () => {
    expect(await harness().resolve()).toMatchObject({ ok: false, reason: "no_binding", retryable: false, exclusions: [] });
  });

  it("matches legacy copilot credentials for Codex and Claude only", async () => {
    for (const agent of ["claude", "codex"] as const) {
      const result = expectOk(await harness({
        bindings: [binding({ id: "c", targetKind: "project", targetRef: "9", method: "copilot" })],
      }).resolve({ agent }));
      expect(result.method).toBe("copilot");
    }

    const result = expectOk(await harness({
      bindings: [
        binding({ id: "copilot", targetKind: "project", targetRef: "9", method: "copilot" }),
        binding({ id: "native", targetKind: "system", agent: "opencode" }),
      ],
    }).resolve({ agent: "opencode" }));
    expect([result.bindingId, result.method]).toEqual(["native", "apikey"]);
    expect(() => assertInjectionUnderEnforce(
      { credentialId: result.credentialId, method: result.method, agent: "opencode", hostDir: "/creds/x" },
      "default",
    )).not.toThrow();
  });

  it("skips credentials bound to a different agent", async () => {
    const result = await harness({
      bindings: [binding({ id: "p", targetKind: "project", targetRef: "9", agent: "codex" })],
    }).resolve({ agent: "claude" });
    expect(result).toMatchObject({ ok: false, reason: "no_binding" });
  });

  it("skips disabled credentials without touching GitLab", async () => {
    const app = harness({
      bindings: [binding({ id: "p", targetKind: "project", targetRef: "9", disabledReason: "owner_blocked" })],
    });
    expect(await app.resolve()).toMatchObject({ ok: false, reason: "no_binding" });
    expect(app.getUser).toHaveBeenCalledTimes(0);
    expect(app.getProjectMemberAll).toHaveBeenCalledTimes(0);
  });

  it("does not activate a custom provider until its required model is mapped", async () => {
    const pending = binding({
      id: "pending",
      targetKind: "project",
      targetRef: "9",
      method: "anthropic_messages",
      runnerAgent: "claude",
    });
    const fallback = binding({ id: "fallback", targetKind: "system" });
    expect(expectOk(await harness({ bindings: [pending, fallback] }).resolve()).bindingId).toBe("fallback");

    const mapped = { ...pending, modelMapping: { model: "claude-sonnet-5" } };
    expect(expectOk(await harness({ bindings: [mapped, fallback] }).resolve()).bindingId).toBe("pending");
  });

  it("prefers an exact runner binding over a newer rolling-deploy wildcard", async () => {
    const result = expectOk(await harness({
      bindings: [
        binding({ id: "legacy", targetKind: "project", targetRef: "9", boundAt: "2026-02-01T00:00:00.000Z" }),
        binding({ id: "exact", targetKind: "project", targetRef: "9", runnerAgent: "claude" }),
      ],
    }).resolve());
    expect(result.bindingId).toBe("exact");
  });
});

describe("resolveCredential system layer manager gate", () => {
  it("uses owner_not_manager and is case/whitespace insensitive", async () => {
    const denied = await harness({ bindings: [binding({ id: "s", targetKind: "system", ownerUsername: "alice" })] })
      .resolve({ agentAuthManagerUsers: ["bob"] });
    expect(denied).toMatchObject({ ok: false, reason: "owner_not_manager" });

    const allowed = expectOk(
      await harness({ bindings: [binding({ id: "s", targetKind: "system", ownerUsername: "Alice" })] })
        .resolve({ agentAuthManagerUsers: ["  ALICE "] }),
    );
    expect(allowed.source).toBe("system");
  });

  it("treats an unset or empty manager list as no allowlist at all", async () => {
    for (const managers of [undefined, [] as string[]]) {
      const result = expectOk(
        await harness({ bindings: [binding({ id: "s", targetKind: "system" })] }).resolve({ agentAuthManagerUsers: managers }),
      );
      expect(result.source).toBe("system");
    }

    const blocked = await harness({
      bindings: [binding({ id: "s", targetKind: "system", owner: 8 })],
      users: { 8: { state: "blocked" } },
    }).resolve({ agentAuthManagerUsers: [] });
    expect(blocked).toMatchObject({ ok: false, reason: "owner_inactive" });
  });

  it("never checks GitLab membership for a system binding", async () => {
    const app = harness({ bindings: [binding({ id: "s", targetKind: "system" })] });
    expectOk(await app.resolve());
    expect(app.getProjectMemberAll).toHaveBeenCalledTimes(0);
    expect(app.getGroupMemberAll).toHaveBeenCalledTimes(0);
  });
});

describe("resolveCredential ordering", () => {
  it("breaks ties by newest boundAt then descending id, regardless of input order", async () => {
    const newest = expectOk(await harness({
      bindings: [
        binding({ id: "old", targetKind: "project", targetRef: "9", boundAt: "2026-01-01T00:00:00.000Z" }),
        binding({ id: "new", targetKind: "project", targetRef: "9", boundAt: "2026-02-01T00:00:00.000Z" }),
      ],
    }).resolve());
    expect(newest.bindingId).toBe("new");

    const tie = expectOk(await harness({
      bindings: [
        binding({ id: "b-1", targetKind: "project", targetRef: "9" }),
        binding({ id: "b-3", targetKind: "project", targetRef: "9" }),
        binding({ id: "b-2", targetKind: "project", targetRef: "9" }),
      ],
    }).resolve());
    expect(tie.bindingId).toBe("b-3");
  });
});

describe("resolveCredential actorless mode", () => {
  it("only queries the system layer", async () => {
    const app = harness({
      bindings: [binding({ id: "s", targetKind: "system" })],
    });
    const result = expectOk(await app.resolve({ actorless: true }));
    expect(result.source).toBe("system");
    expect(app.listCredentialBindingsForTargets.mock.calls[0]![0]).toEqual([{ targetKind: "system" }]);
  });

  it("ignores an inherited explicitCredentialId but leaves a trace", async () => {
    const result = expectOk(await harness({
      bindings: [binding({ id: "s", targetKind: "system" })],
    }).resolve({ actorless: true, explicitCredentialId: "cred-p" }));
    expect(result.source).toBe("system");
    expect(result.exclusions).toContainEqual(
      expect.objectContaining({ credentialId: "cred-p", reason: "explicit_not_allowed", bindingId: "" }),
    );
  });
});

describe("ownerActive", () => {
  it("accepts active, rejects blocked and treats 404 as inactive", async () => {
    expectOk(await harness({ bindings: [binding({ id: "p", targetKind: "project", targetRef: "9" })] }).resolve());

    expect(
      await harness({ bindings: [binding({ id: "p", targetKind: "project", targetRef: "9" })], users: { 7: { state: "blocked" } } }).resolve(),
    ).toMatchObject({ ok: false, reason: "owner_inactive" });

    expect(
      await harness({ bindings: [binding({ id: "p", targetKind: "project", targetRef: "9" })], users: { 7: undefined } }).resolve(),
    ).toMatchObject({ ok: false, reason: "owner_inactive" });
  });

  it("caches inside the TTL and re-requests once it expires", async () => {
    const app = harness({ bindings: [binding({ id: "p", targetKind: "project", targetRef: "9" })] });
    await app.resolve();
    await app.resolve();
    expect(app.getUser).toHaveBeenCalledTimes(1);

    app.advance(OWNER_ACTIVE_TTL_MS + 1);
    await app.resolve();
    expect(app.getUser).toHaveBeenCalledTimes(2);
  });

  it("caches negative verdicts too", async () => {
    const app = harness({
      bindings: [binding({ id: "p", targetKind: "project", targetRef: "9" })],
      users: { 7: { state: "blocked" } },
    });
    await app.resolve();
    await app.resolve();
    expect(app.getUser).toHaveBeenCalledTimes(1);
  });
});

describe("bindingStillValid", () => {
  it("requires access level 30 and treats a missing level as none", async () => {
    for (const [level, ok] of [[30, true], [40, true], [20, false]] as const) {
      const result = await harness({
        bindings: [binding({ id: "p", targetKind: "project", targetRef: "9" })],
        members: { "9:7": { access_level: level } },
      }).resolve();
      expect(result.ok).toBe(ok);
      if (!result.ok) expect(result.reason).toBe("owner_lost_access");
    }

    expect(
      await harness({
        bindings: [binding({ id: "p", targetKind: "project", targetRef: "9" })],
        members: { "9:7": {} },
      }).resolve(),
    ).toMatchObject({ ok: false, reason: "owner_lost_access" });
  });

  it("treats a 403 as a definitive verdict and caches it", async () => {
    const app = harness({
      bindings: [binding({ id: "p", targetKind: "project", targetRef: "9" })],
      memberError: () => statusError(403),
    });
    expect(await app.resolve()).toMatchObject({ ok: false, reason: "owner_lost_access" });
    expect(app.getProjectMemberAll).toHaveBeenCalledTimes(1);
    await app.resolve();
    expect(app.getProjectMemberAll).toHaveBeenCalledTimes(1);
  });

  it("requires live owner and target access even after a cached success", async () => {
    const app = harness({ bindings: [binding({ id: "project", targetKind: "project", targetRef: "9" })] });
    expect((await app.resolve()).ok).toBe(true);
    app.getUser.mockRejectedValueOnce(statusError(503));
    expect(await app.resolveLive()).toMatchObject({ ok: false, reason: "access_check_unavailable", retryable: true });
    app.getProjectMemberAll.mockRejectedValueOnce(statusError(503));
    expect(await app.resolveLive()).toMatchObject({ ok: false, reason: "access_check_unavailable", retryable: true });
    app.getProjectMemberAll.mockResolvedValueOnce({ access_level: 0 });
    expect(await app.resolveLive()).toMatchObject({ ok: false, reason: "owner_lost_access" });
    expect((await app.resolve()).ok).toBe(true);
  });

  it("falls back to a stale verdict when a 5xx hits after the TTL but inside the stale window", async () => {
    let fail = false;
    const getProjectMemberAll = vi.fn(async () => {
      if (fail) throw statusError(502);
      return { access_level: 40 };
    });
    const cache = createCredentialResolverCache();
    let clock = 1_000_000;
    const input: ResolveCredentialInput = {
      agent: "claude",
      projectId: 9,
      projectPath: "a/b/proj",
      store: { listCredentialBindingsForTargets: async () => [binding({ id: "p", targetKind: "project", targetRef: "9" })] },
      gitlab: {
        getUser: async () => ({ id: 7, state: "active" }),
        getProjectMemberAll,
        getGroupMemberAll: async () => undefined,
      },
      cache,
      now: () => clock,
    };
    expectOk(await resolveCredential(input));
    expect(getProjectMemberAll).toHaveBeenCalledTimes(1);

    clock += BINDING_VALID_TTL_MS + 60_000;
    fail = true;
    const result = expectOk(await resolveCredential(input));
    expect(result.bindingId).toBe("p");
    expect(getProjectMemberAll).toHaveBeenCalledTimes(2);
  });

  it("fails closed on a 5xx with no cache at all", async () => {
    expect(
      await harness({
        bindings: [binding({ id: "p", targetKind: "project", targetRef: "9" })],
        memberError: () => statusError(502),
      }).resolve(),
    ).toMatchObject({ ok: false, reason: "access_check_unavailable", retryable: true });
  });

  it("fails closed once the cached verdict is older than the stale ceiling", async () => {
    let fail = false;
    const getProjectMemberAll = vi.fn(async () => {
      if (fail) throw statusError(502);
      return { access_level: 40 };
    });
    let clock = 1_000_000;
    const input: ResolveCredentialInput = {
      agent: "claude",
      projectId: 9,
      projectPath: "a/b/proj",
      store: { listCredentialBindingsForTargets: async () => [binding({ id: "p", targetKind: "project", targetRef: "9" })] },
      gitlab: {
        getUser: async () => ({ id: 7, state: "active" }),
        getProjectMemberAll,
        getGroupMemberAll: async () => undefined,
      },
      cache: createCredentialResolverCache(),
      now: () => clock,
    };
    expectOk(await resolveCredential(input));
    clock += STALE_FALLBACK_MAX_AGE_MS + 1;
    fail = true;
    expect(await resolveCredential(input)).toMatchObject({ ok: false, reason: "access_check_unavailable" });
    expect(getProjectMemberAll).toHaveBeenCalledTimes(2);
  });

  it("treats a bare network error like a 5xx rather than a definitive 4xx", async () => {
    const app = harness({
      bindings: [binding({ id: "p", targetKind: "project", targetRef: "9" })],
      memberError: () => new Error("ECONNRESET"),
    });
    expect(await app.resolve()).toMatchObject({ ok: false, reason: "access_check_unavailable", retryable: true });
    await app.resolve();
    // No cache was written, so the second resolution has to ask GitLab again.
    expect(app.getProjectMemberAll).toHaveBeenCalledTimes(2);
  });
});

describe("resolveCredential fail-closed traversal", () => {
  it("checks current ancestry once across inherited layers and never widens scope on an unverifiable project", async () => {
    const app = harness({ bindings: [
      binding({ id: "old", targetKind: "group", targetRef: "a/b" }),
      binding({ id: "parent", targetKind: "group", targetRef: "a" }),
      binding({ id: "system", targetKind: "system" }),
    ] });
    app.getProject.mockResolvedValueOnce({ id: 9, path_with_namespace: "a/b-moved/proj" });
    expect(expectOk(await app.resolve()).bindingId).toBe("parent");
    expect(app.getProject).toHaveBeenCalledTimes(1);
    expect(app.getGroupMemberAll).toHaveBeenCalledWith("a", 7);
    expect(app.getGroupMemberAll).not.toHaveBeenCalledWith("a/b", 7);
    app.getProject.mockResolvedValueOnce({ id: 99, path_with_namespace: "a/b/proj" });
    expect(await app.resolve()).toMatchObject({ ok: false, reason: "access_check_unavailable", retryable: true });
    app.getProject.mockRejectedValueOnce(statusError(502));
    expect(await app.resolve()).toMatchObject({ ok: false, reason: "access_check_unavailable", retryable: true });
    expect(expectOk(await app.resolve()).bindingId).toBe("old");
  });

  it("allows the parent group when GitLab confirms project membership is absent", async () => {
    const app = harness({
      bindings: [
        binding({ id: "p", targetKind: "project", targetRef: "9" }),
        binding({ id: "g", targetKind: "group", targetRef: "a/b" }),
      ],
    });
    app.getProjectMemberAll.mockRejectedValueOnce(statusError(404));
    expect(expectOk(await app.resolve()).bindingId).toBe("g");
  });

  it.each([429, 502])("does not widen scope or cache lost access when GitLab returns %i", async (status) => {
    const app = harness({
      bindings: [
        binding({ id: "p", targetKind: "project", targetRef: "9" }),
        binding({ id: "s", credentialId: "cred-s", targetKind: "system" }),
      ],
    });
    app.getProjectMemberAll.mockRejectedValueOnce(statusError(status));
    expect(await app.resolve()).toMatchObject({ ok: false, reason: "access_check_unavailable", retryable: true });
    expect(expectOk(await app.resolve()).bindingId).toBe("p");
  });

  it("keeps evaluating the same layer after one candidate is unavailable", async () => {
    const getProjectMemberAll = vi.fn(async (_target: number | string, userId: number) => {
      if (userId === 8) throw statusError(502);
      return { access_level: 40 };
    });
    const result = expectOk(await resolveCredential({
      agent: "claude",
      projectId: 9,
      projectPath: "a/b/proj",
      store: {
        listCredentialBindingsForTargets: async () => [
          binding({ id: "a", targetKind: "project", targetRef: "9", owner: 8, boundAt: "2026-02-01T00:00:00.000Z" }),
          binding({ id: "b", targetKind: "project", targetRef: "9", owner: 7, boundAt: "2026-01-01T00:00:00.000Z" }),
        ],
      },
      gitlab: {
        getUser: async (userId) => ({ id: userId, state: "active" }),
        getProjectMemberAll,
        getGroupMemberAll: async () => undefined,
      },
      cache: createCredentialResolverCache(),
    }));
    expect(result.bindingId).toBe("b");
    expect(result.exclusions).toContainEqual(
      expect.objectContaining({ bindingId: "a", reason: "access_check_unavailable" }),
    );
  });

  it("descends past a definitively excluded layer", async () => {
    const result = expectOk(await harness({
      bindings: [
        binding({ id: "p", targetKind: "project", targetRef: "9", owner: 8 }),
        binding({ id: "s", targetKind: "system" }),
      ],
      users: { 8: { state: "blocked" } },
    }).resolve());
    expect(result.source).toBe("system");
    expect(result.exclusions).toContainEqual(expect.objectContaining({ bindingId: "p", reason: "owner_inactive" }));
  });

  it("aggregates denials by specificity", async () => {
    const twoReasons = await harness({
      bindings: [
        binding({ id: "p1", targetKind: "project", targetRef: "9", owner: 8 }),
        binding({ id: "p2", targetKind: "project", targetRef: "9", owner: 7 }),
      ],
      users: { 8: { state: "blocked" } },
      members: { "9:7": { access_level: 20 } },
    }).resolve();
    expect(twoReasons).toMatchObject({ ok: false, reason: "owner_inactive" });
    expect((twoReasons as { exclusions: unknown[] }).exclusions).toHaveLength(2);

    const withManager = await harness({
      bindings: [
        binding({ id: "p1", targetKind: "project", targetRef: "9", owner: 8 }),
        binding({ id: "p2", targetKind: "project", targetRef: "9", owner: 7 }),
        binding({ id: "s", targetKind: "system", owner: 7 }),
      ],
      users: { 8: { state: "blocked" } },
      members: { "9:7": { access_level: 20 } },
    }).resolve({ agentAuthManagerUsers: ["bob"] });
    expect(withManager).toMatchObject({ ok: false, reason: "owner_not_manager" });
    expect((withManager as { exclusions: unknown[] }).exclusions).toHaveLength(3);
  });
});

describe("credential resolver cache invalidation", () => {
  it("invalidateOwner clears only that owner's bucket", async () => {
    const app = harness({
      bindings: [
        binding({ id: "p1", targetKind: "project", targetRef: "9", owner: 8, boundAt: "2026-02-01T00:00:00.000Z" }),
        binding({ id: "p2", targetKind: "project", targetRef: "9", owner: 7 }),
      ],
      members: { "9:8": { access_level: 20 } },
    });
    await app.resolve();
    expect(app.getUser).toHaveBeenCalledTimes(2);
    await app.resolve();
    expect(app.getUser).toHaveBeenCalledTimes(2);

    app.cache.invalidateOwner(8);
    await app.resolve();
    expect(app.getUser.mock.calls.slice(2)).toEqual([[8]]);
  });

  it("invalidateTarget drops that target across owners but keeps owner entries", async () => {
    const app = harness({
      bindings: [
        binding({ id: "p1", targetKind: "project", targetRef: "9", owner: 8, boundAt: "2026-02-01T00:00:00.000Z" }),
        binding({ id: "p2", targetKind: "project", targetRef: "9", owner: 7 }),
      ],
      members: { "9:8": { access_level: 20 }, "9:7": { access_level: 20 } },
    });
    await app.resolve();
    expect(app.getProjectMemberAll).toHaveBeenCalledTimes(2);
    expect(app.getUser).toHaveBeenCalledTimes(2);

    app.cache.invalidateTarget("project", "9");
    await app.resolve();
    expect(app.getProjectMemberAll).toHaveBeenCalledTimes(4);
    expect(app.getUser).toHaveBeenCalledTimes(2);
  });

  it("invalidateAll forces every check again", async () => {
    const app = harness({ bindings: [binding({ id: "p", targetKind: "project", targetRef: "9" })] });
    await app.resolve();
    app.cache.invalidateAll();
    await app.resolve();
    expect(app.getUser).toHaveBeenCalledTimes(2);
    expect(app.getProjectMemberAll).toHaveBeenCalledTimes(2);
  });
});

describe("credentialAttributionOf", () => {
  it("projects only the four attribution fields", async () => {
    const result = expectOk(await harness({
      bindings: [binding({ id: "p", targetKind: "project", targetRef: "9" })],
    }).resolve());
    const attribution = credentialAttributionOf(result);
    expect(attribution).toEqual({
      credentialId: "cred-p",
      ownerUsername: "alice",
      label: "label-cred-p",
      source: "project",
    });
    expect(attribution).not.toHaveProperty("method");
    expect(attribution).not.toHaveProperty("layerRef");
    expect(attribution).not.toHaveProperty("exclusions");
  });
});

/**
 * The startup migration (#82 P3-5) registers the deployment-level Copilot row
 * with `disabledReason = "migration_pending_cutover"` precisely so that
 * upgrading an enforce deployment does not change a single resolution.
 * Without it the row would win every Codex and Claude layer,
 * its `boundAt` is the newest, and system bindings skip the validity gate.
 */
describe("the copilot migration row stays out of resolution until P3-4 cuts over", () => {
  const nativeSystem = () =>
    binding({ id: "native", targetKind: "system", agent: "claude", boundAt: "2026-01-01T00:00:00.000Z" });
  const migratedCopilot = (disabledReason: string | undefined) =>
    binding({
      id: "copilot",
      targetKind: "system",
      method: "copilot",
      boundAt: "2026-06-01T00:00:00.000Z",
      ...(disabledReason === undefined ? {} : { disabledReason }),
    });

  it("resolves to the same native row as before the migration existed", async () => {
    const without = expectOk(await harness({ bindings: [nativeSystem()] }).resolve());
    const with_ = expectOk(await harness({
      bindings: [nativeSystem(), migratedCopilot(MIGRATION_PENDING_CUTOVER)],
    }).resolve());

    expect(with_.credentialId).toBe(without.credentialId);
    expect(with_.method).toBe("apikey");
    // Not even as an exclusion: the row never enters the candidate set.
    expect(with_.exclusions.map((exclusion) => exclusion.credentialId)).not.toContain("cred-copilot");
  });

  it("does not turn enforce launches into copilot-on-native-route failures", async () => {
    const result = expectOk(await harness({
      bindings: [nativeSystem(), migratedCopilot(MIGRATION_PENDING_CUTOVER)],
    }).resolve());

    expect(() => assertInjectionUnderEnforce(
      { credentialId: result.credentialId, method: result.method, agent: "claude", hostDir: "/creds/x" },
      "default",
    )).not.toThrow();
  });

  it("counter-proof: clearing the reason is exactly what hands the copilot row the win", async () => {
    const result = expectOk(await harness({
      bindings: [nativeSystem(), migratedCopilot(undefined)],
    }).resolve());

    expect(result.credentialId).toBe("cred-copilot");
    expect(result.method).toBe("copilot");
  });
});

describe("resolveCredential load distribution, reserve floor, and parent-group fallback", () => {
  it("distributes within a project by plan-weighted remaining quota and falls back to parent group when project hits reserve floor", async () => {
    const now = Date.parse("2026-12-24T10:00:00.000Z");
    const futureReset = now + 3600_000;
    const projectPlus: CredentialBindingWithCredential = {
      id: "proj-plus",
      credentialId: "cred-plus",
      runnerAgent: "codex",
      targetKind: "project",
      targetRef: "42",
      boundByUserId: 101,
      boundAt: "2026-12-24T01:00:00.000Z",
      quota: { source: "codex", planType: "plus", observedAt: now, windows: [{ unit: "percent", remaining: 80, minutes: 300, resetsAt: futureReset }] },
      credential: { id: "cred-plus", agent: "codex", method: "oauth", label: "Plus", ownerGitlabUserId: 101, ownerUsername: "alice" },
    };
    const projectPro: CredentialBindingWithCredential = {
      id: "proj-pro",
      credentialId: "cred-pro",
      runnerAgent: "codex",
      targetKind: "project",
      targetRef: "42",
      projectFallback: true,
      suspendedFor: ["codex"],
      boundByUserId: 102,
      boundAt: "2026-12-24T02:00:00.000Z",
      quota: { source: "codex", planType: "pro", observedAt: now, windows: [{ unit: "percent", remaining: 60, minutes: 300, resetsAt: futureReset }] },
      credential: { id: "cred-pro", agent: "codex", method: "oauth", label: "Pro", ownerGitlabUserId: 102, ownerUsername: "bob" },
    };
    const parentGroup: CredentialBindingWithCredential = {
      id: "group-fallback",
      credentialId: "cred-group",
      runnerAgent: "codex",
      targetKind: "group",
      targetRef: "fe/team",
      boundByUserId: 103,
      boundAt: "2026-12-24T00:00:00.000Z",
      quota: { source: "codex", planType: "plus", observedAt: now, windows: [{ unit: "percent", remaining: 90, minutes: 300, resetsAt: futureReset }] },
      credential: { id: "cred-group", agent: "codex", method: "oauth", label: "Group", ownerGitlabUserId: 103, ownerUsername: "carol" },
    };

    const gitlab = {
      getProject: async () => ({ id: 42, path_with_namespace: "fe/team/web" }),
      getUser: async (id: number) => ({ id, state: "active" }),
      getProjectMemberAll: async () => ({ access_level: 30 }),
      getGroupMemberAll: async () => ({ access_level: 30 }),
    };

    const storeHighest = {
      listCredentialBindingsForTargets: async () => [projectPlus, projectPro, parentGroup],
      getProjectSettings: async () => ({ credentialDistribution: { codex: "highest_quota" as const } }),
      listGroupSettings: async () => [],
    };
    const highest = expectOk(await resolveCredential({
      agent: "codex",
      projectId: 42,
      projectPath: "fe/team/web",
      store: storeHighest,
      gitlab,
      cache: createCredentialResolverCache(),
      now: () => now,
    }));
    // Pro (20x * 60% = 1200) beats Plus (1x * 80% = 80)
    expect(highest.credentialId).toBe("cred-pro");
    expect(highest.source).toBe("project");

    // When both project credentials reach their personal reserve floors, parent group acts as fallback
    const reservedPlus: CredentialBindingWithCredential = {
      ...projectPlus,
      credential: { ...projectPlus.credential, reserveQuotaPercent: 80 },
    };
    const reservedPro: CredentialBindingWithCredential = {
      ...projectPro,
      credential: { ...projectPro.credential, reserveQuotaPercent: 60 },
    };
    const fallbackResult = expectOk(await resolveCredential({
      agent: "codex",
      projectId: 42,
      projectPath: "fe/team/web",
      store: {
        listCredentialBindingsForTargets: async () => [reservedPlus, reservedPro, parentGroup],
        getProjectSettings: async () => ({ credentialDistribution: { codex: "weighted_quota" as const } }),
        listGroupSettings: async () => [],
      },
      gitlab,
      cache: createCredentialResolverCache(),
      now: () => now,
      random: () => 0.5,
    }));
    expect(fallbackResult.credentialId).toBe("cred-group");
    expect(fallbackResult.source).toBe("group");
    expect(fallbackResult.layerRef).toBe("fe/team");
  });
});
