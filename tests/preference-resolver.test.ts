import { describe, expect, it } from "vitest";

import { groupPathsOf } from "../apps/server/src/credential-resolver.ts";
import {
  explicitFromSourceTask,
  groupPathCandidates,
  groupPathFromProjectPath,
  preferenceScopeChain,
  PreferenceResolutionError,
  resolveRunPreference,
  type PreferenceResolverStore,
  type PreferenceScope,
} from "../apps/server/src/preference-resolver.ts";
import {
  normalizeRunPreferenceScopeRef,
  type RunPreferenceRecord,
  type RunPreferenceScope,
} from "../apps/server/src/store.ts";

type RowSpec = Omit<Partial<RunPreferenceRecord>, "scopeKind" | "scopeRef">;

interface FakeStore extends PreferenceResolverStore {
  calls: RunPreferenceScope[][];
}

/** Keys rows with the store's own normalizer, so the fake cannot hide a trim mismatch. */
function keyOf(scopeKind: RunPreferenceRecord["scopeKind"], scopeRef?: string): string {
  return `${scopeKind}:${normalizeRunPreferenceScopeRef(scopeKind, scopeRef) ?? ""}`;
}

/** `rows` keys are `"project:7"`, `"group:a/b"`, `"system:"`. */
function createStore(rows: Record<string, RowSpec> = {}, error?: Error): FakeStore {
  const byKey = new Map<string, RunPreferenceRecord>();
  for (const [key, spec] of Object.entries(rows)) {
    const separator = key.indexOf(":");
    const scopeKind = key.slice(0, separator) as RunPreferenceRecord["scopeKind"];
    const scopeRef = key.slice(separator + 1) || undefined;
    byKey.set(keyOf(scopeKind, scopeRef), {
      id: `row-${key}`,
      scopeKind,
      scopeRef: scopeKind === "system" ? undefined : scopeRef,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      ...spec,
    });
  }
  const calls: RunPreferenceScope[][] = [];
  return {
    calls,
    async listRunPreferences(scopes) {
      calls.push([...scopes]);
      if (error) throw error;
      const hits = scopes.map((scope) => byKey.get(keyOf(scope.scopeKind, scope.scopeRef))).filter((row): row is RunPreferenceRecord => row !== undefined);
      // Order is unspecified per P1b-1 §11 — reverse it so the resolver cannot rely on it.
      return hits.reverse();
    },
  };
}

const FULL_SCOPE: PreferenceScope = { projectId: "7", groupPath: "a/b/c" };

describe("preferenceScopeChain", () => {
  it("orders project → group (nearest first) → system", () => {
    expect(preferenceScopeChain(FULL_SCOPE)).toEqual([
      { scopeKind: "project", scopeRef: "7" },
      { scopeKind: "group", scopeRef: "a/b/c" },
      { scopeKind: "group", scopeRef: "a/b" },
      { scopeKind: "group", scopeRef: "a" },
      { scopeKind: "system" },
    ]);
  });

  it("skips the group layer entirely when no groupPath is given", () => {
    expect(preferenceScopeChain({ projectId: "7" }).filter((s) => s.scopeKind === "group")).toEqual([]);
  });

  it("always ends with the system layer, even for an empty scope", () => {
    expect(preferenceScopeChain(undefined)).toEqual([{ scopeKind: "system" }]);
    expect(preferenceScopeChain({})).toEqual([{ scopeKind: "system" }]);
  });

  it.each([
    ["blank projectId", { projectId: "" }],
    ["whitespace projectId", { projectId: "   " }],
    ["blank groupPath", { groupPath: "   " }],
  ])("drops the layer for %s and stays store-legal", (_label, scope: PreferenceScope) => {
    const chain = preferenceScopeChain(scope);
    expect(chain).toEqual([{ scopeKind: "system" }]);
    // D14 guard: every produced entry survives the store's own validation.
    expect(() => chain.forEach((s) => normalizeRunPreferenceScopeRef(s.scopeKind, s.scopeRef))).not.toThrow();
  });
});

describe("group path helpers", () => {
  it("expands a group path including itself", () => {
    expect(groupPathCandidates("a/b/c")).toEqual(["a/b/c", "a/b", "a"]);
    expect(groupPathCandidates("a")).toEqual(["a"]);
  });

  it.each(["", "   ", undefined])("returns [] for %p", (value) => {
    expect(groupPathCandidates(value)).toEqual([]);
  });

  it.each(["a//b", "/a/b/"])("normalizes dirty group path %p", (value) => {
    expect(groupPathCandidates(value)).toEqual(["a/b", "a"]);
  });

  // Inner padding is kept, exactly like `groupPathsOf`: only fully blank segments are
  // dropped. `normalizeRunPreferenceScopeRef` trims the ends of the resulting ref.
  it("keeps segment padding the same way groupPathsOf does", () => {
    expect(groupPathCandidates(" a/b ")).toEqual([" a/b ", " a"]);
  });

  it.each([
    ["a/b/c/proj", "a/b/c"],
    ["me/proj", "me"],
    ["a/b/c/proj/", "a/b/c"],
    ["a//b/proj", "a/b"],
    [" a/b/proj ", " a/b"],
    ["proj", undefined],
    ["", undefined],
    ["   ", undefined],
    ["/", undefined],
  ])("groupPathFromProjectPath(%p) === %p", (input, expected) => {
    expect(groupPathFromProjectPath(input)).toBe(expected);
  });

  it.each(["a/b/c/proj", "me/proj", "proj", "a/b/c/proj/", "a//b/proj", " a/b/proj "])(
    "T14: group chain matches credential groupPathsOf for %p",
    (path) => {
      expect(groupPathCandidates(groupPathFromProjectPath(path))).toEqual(groupPathsOf(path));
    },
  );
});

describe("resolveRunPreference layer order", () => {
  const cases: Array<[string, Record<string, RowSpec>, string, string | undefined]> = [
    ["project", { "project:7": { defaultAgent: "claude" } }, "project", "7"],
    ["nearest group", { "group:a/b/c": { defaultAgent: "claude" } }, "group", "a/b/c"],
    ["far group", { "group:a": { defaultAgent: "claude" } }, "group", "a"],
    ["system", { "system:": { defaultAgent: "claude" } }, "system", undefined],
  ];

  it.each(cases)("T1: agent from %s", async (_label, rows, source, ref) => {
    const result = await resolveRunPreference({ store: createStore(rows), scope: FULL_SCOPE });
    expect(result.agent).toBe("claude");
    expect(result.agentSource).toEqual(ref === undefined ? { source } : { source, ref });
  });

  it("T1: explicit agent wins over every row", async () => {
    const result = await resolveRunPreference({
      store: createStore({ "project:7": { defaultAgent: "claude" } }),
      explicit: { agent: "codex" },
      scope: FULL_SCOPE,
    });
    expect(result.agent).toBe("codex");
    expect(result.agentSource).toEqual({ source: "explicit" });
  });

  it.each(cases)("T2/T3: model and effort from %s", async (_label, rows, source, ref) => {
    const withPerAgent = Object.fromEntries(
      Object.entries(rows).map(([key]) => [key, { perAgent: { codex: { model: "m1", effort: "high" } } }]),
    );
    const result = await resolveRunPreference({
      store: createStore(withPerAgent),
      explicit: { agent: "codex" },
      scope: FULL_SCOPE,
    });
    const expected = ref === undefined ? { source } : { source, ref };
    expect(result.model).toBe("m1");
    expect(result.modelSource).toEqual(expected);
    expect(result.effort).toBe("high");
    expect(result.effortSource).toEqual(expected);
  });

  it("T4: each field walks the chain independently", async () => {
    const result = await resolveRunPreference({
      store: createStore({
        "project:7": { defaultAgent: "claude" },
        "group:a/b": { perAgent: { claude: { effort: "low" } } },
        "system:": { perAgent: { claude: { model: "sonnet" } } },
      }),
      scope: FULL_SCOPE,
    });
    expect(result.agentSource).toEqual({ source: "project", ref: "7" });
    expect(result.effortSource).toEqual({ source: "group", ref: "a/b" });
    expect(result.modelSource).toEqual({ source: "system" });
    expect(result.model).toBe("sonnet");
    expect(result.effort).toBe("low");
  });

  it("T5: model/effort are keyed by the resolved agent only", async () => {
    const rows: Record<string, RowSpec> = {
      "project:7": { defaultAgent: "claude" },
      "group:a/b": { perAgent: { codex: { model: "X" }, claude: { model: "Y" } } },
    };
    expect((await resolveRunPreference({ store: createStore(rows), scope: FULL_SCOPE })).model).toBe("Y");

    const withoutClaude: Record<string, RowSpec> = {
      "project:7": { defaultAgent: "claude" },
      "group:a/b": { perAgent: { codex: { model: "X" } } },
    };
    const narrowed = await resolveRunPreference({ store: createStore(withoutClaude), scope: FULL_SCOPE });
    expect(narrowed.model).toBeUndefined();
    expect(narrowed.modelSource).toBeUndefined();
  });

  it("T9: nearest group wins for agent, but fields pick their own layer", async () => {
    const result = await resolveRunPreference({
      store: createStore({
        "group:a/b/c": { defaultAgent: "codex", perAgent: { codex: { effort: "high" } } },
        "group:a/b": { defaultAgent: "claude", perAgent: { codex: { model: "m-far" } } },
      }),
      scope: FULL_SCOPE,
    });
    expect(result.agent).toBe("codex");
    expect(result.agentSource).toEqual({ source: "group", ref: "a/b/c" });
    expect(result.modelSource).toEqual({ source: "group", ref: "a/b" });
    expect(result.effortSource).toEqual({ source: "group", ref: "a/b/c" });
  });
});

describe("resolveRunPreference querying", () => {
  it("T10: queries the store exactly once regardless of chain length", async () => {
    const store = createStore({ "system:": { defaultAgent: "codex" } });
    await resolveRunPreference({ store, scope: FULL_SCOPE });
    expect(store.calls).toHaveLength(1);
    expect(store.calls[0]).toEqual(preferenceScopeChain(FULL_SCOPE));
  });

  it("T11: stale user preferences never reach the resolver", async () => {
    const store = createStore({
      "user:9": { defaultAgent: "claude" },
      "system:": { defaultAgent: "codex" },
    });
    await resolveRunPreference({ store, scope: { projectId: "7", groupPath: "a/b" } });
    expect(store.calls[0]?.filter((scope) => scope.scopeKind === "user")).toEqual([]);
  });

  it("T12: an empty scope still queries the system layer, and only it", async () => {
    const store = createStore({ "system:": { defaultAgent: "codex" } });
    const result = await resolveRunPreference({ store });
    expect(store.calls[0]).toEqual([{ scopeKind: "system" }]);
    expect(result.agentSource).toEqual({ source: "system" });
  });

  it.each([
    ["project", { projectId: "  7  " }, { "project:7": { defaultAgent: "claude" } }, { source: "project", ref: "7" }],
    ["group", { groupPath: " a/b " }, { "group:a/b": { defaultAgent: "claude" } }, { source: "group", ref: "a/b" }],
  ] satisfies Array<[string, PreferenceScope, Record<string, RowSpec>, unknown]>)(
    "T28: padded %s scopeRef still hits the trimmed row",
    async (_label, scope, rows, expected) => {
      const result = await resolveRunPreference({ store: createStore(rows), scope });
      expect(result.agentSource).toEqual(expected);
    },
  );

  it("T29: blank scopeRefs fall through to system without a store input error", async () => {
    for (const scope of [{ projectId: "" }, { projectId: "   " }]) {
      const result = await resolveRunPreference({ store: createStore({ "system:": { defaultAgent: "codex" } }), scope });
      expect(result.agentSource).toEqual({ source: "system" });
    }
  });
});

describe("resolveRunPreference fallback and errors", () => {
  it("T13: falls back to the deployment agent and reports it as such", async () => {
    const result = await resolveRunPreference({ store: createStore(), scope: FULL_SCOPE, fallbackAgent: "codex" });
    expect(result.agent).toBe("codex");
    expect(result.agentSource).toEqual({ source: "deployment" });
    expect(result.agentSource.ref).toBeUndefined();
    expect("agentFallback" in result).toBe(false);
  });

  it("T17: throws when no layer and no fallback supply an agent", async () => {
    await expect(resolveRunPreference({ store: createStore(), scope: FULL_SCOPE })).rejects.toSatisfy(
      (error: unknown) => error instanceof PreferenceResolutionError && error.code === "no_default_agent",
    );
  });

  it("T18: store failures propagate untouched", async () => {
    const boom = new Error("db down");
    await expect(resolveRunPreference({ store: createStore({}, boom), fallbackAgent: "codex" })).rejects.toBe(boom);
  });
});

describe("resolveRunPreference blank-value semantics", () => {
  it("T19: blank explicit values fall through to the rows", async () => {
    const result = await resolveRunPreference({
      store: createStore({ "system:": { defaultAgent: "claude", perAgent: { claude: { model: "sonnet", effort: "high" } } } }),
      explicit: { agent: "  " as never, model: "", effort: "   " },
    });
    expect(result.agent).toBe("claude");
    expect(result.agentSource).toEqual({ source: "system" });
    expect(result.model).toBe("sonnet");
    expect(result.effort).toBe("high");
  });

  it("T20: empty or blank per-agent entries keep the walk going", async () => {
    const result = await resolveRunPreference({
      store: createStore({
        "project:7": { perAgent: { codex: {} } },
        "group:a/b/c": { perAgent: { codex: { model: "  " } } },
        "system:": { defaultAgent: "codex", perAgent: { codex: { model: "m-sys" } } },
      }),
      scope: FULL_SCOPE,
    });
    expect(result.model).toBe("m-sys");
    expect(result.modelSource).toEqual({ source: "system" });
  });

  it("T21: a non-AgentName defaultAgent is ignored and the walk continues", async () => {
    const result = await resolveRunPreference({
      store: createStore({
        "project:7": { defaultAgent: "gemini" as never },
        "system:": { defaultAgent: "codex" },
      }),
      scope: FULL_SCOPE,
    });
    expect(result.agent).toBe("codex");
    expect(result.agentSource).toEqual({ source: "system" });
  });

  it("T31: only `effort` is read — historical CLI key names are ignored", async () => {
    const codex = await resolveRunPreference({
      store: createStore({ "system:": { defaultAgent: "codex", perAgent: { codex: { model: "m", reasoningEffort: "high" } as never } } }),
    });
    expect(codex.model).toBe("m");
    expect(codex.effort).toBeUndefined();
    expect(codex.effortSource).toBeUndefined();

    const claude = await resolveRunPreference({
      store: createStore({ "system:": { defaultAgent: "claude", perAgent: { claude: { model: "m", variant: "opus" } as never } } }),
    });
    expect(claude.effort).toBeUndefined();
  });

  it("T27: an absent value never carries a source", async () => {
    const result = await resolveRunPreference({ store: createStore({ "system:": { defaultAgent: "codex" } }) });
    expect(result.model).toBeUndefined();
    expect(result.modelSource).toBeUndefined();
    expect(result.effort).toBeUndefined();
    expect(result.effortSource).toBeUndefined();
  });
});

describe("explicitFromSourceTask", () => {
  it("T16: matches `options.agent ?? sourceTask.agent ?? config.defaultAgent`", async () => {
    const kept = await resolveRunPreference({
      store: createStore(),
      explicit: explicitFromSourceTask({ agent: "claude", payload: {} }),
      fallbackAgent: "codex",
    });
    expect(kept.agent).toBe("claude");
    expect(kept.agentSource).toEqual({ source: "explicit" });

    const fellBack = await resolveRunPreference({
      store: createStore(),
      explicit: explicitFromSourceTask({ payload: {} }),
      fallbackAgent: "codex",
    });
    expect(fellBack.agent).toBe("codex");
    expect(fellBack.agentSource).toEqual({ source: "deployment" });
  });

  it("T22: overrides beat the source task agent", () => {
    expect(explicitFromSourceTask({ agent: "claude" }, { agent: "codex" }).agent).toBe("codex");
  });

  it("T23: inherits model/effort from payload.providerRequest, overridable", () => {
    const payload = { providerRequest: { provider: "copilot", model: "m1", effort: "high" } };
    expect(explicitFromSourceTask({ agent: "codex", payload })).toEqual({ agent: "codex", model: "m1", effort: "high" });
    expect(explicitFromSourceTask({ agent: "codex", payload }, { model: "m2" }).model).toBe("m2");
  });

  it.each([
    ["missing payload", {}],
    ["null payload", { payload: null }],
    ["string payload", { payload: "nope" }],
    ["array payload", { payload: [] }],
    ["array providerRequest", { payload: { providerRequest: [] } }],
    ["null providerRequest", { payload: { providerRequest: null } }],
    ["empty providerRequest", { payload: { providerRequest: {} } }],
  ])("T24: tolerates %s", (_label, task) => {
    expect(explicitFromSourceTask(task)).toEqual({});
  });

  it("T25: non-string model/effort are dropped", () => {
    const explicit = explicitFromSourceTask({ payload: { providerRequest: { model: 123, effort: { deep: true } } } });
    expect(explicit).toEqual({});
  });

  it("T26: the approve shape goes through the same adapter", () => {
    const task = {
      trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
      agent: "codex",
      payload: { providerRequest: { provider: "copilot", model: "m1" } },
    };
    expect(explicitFromSourceTask(task)).toEqual({ agent: "codex", model: "m1" });
  });

  it("T32: switching agent drops the source task's model/effort", () => {
    const payload = { providerRequest: { provider: "copilot", model: "gpt-5-codex", effort: "high" } };
    expect(explicitFromSourceTask({ agent: "codex", payload }, { agent: "claude" })).toEqual({ agent: "claude" });
  });

  it("T33: switching agent keeps model/effort the caller passed explicitly", () => {
    const payload = { providerRequest: { model: "gpt-5-codex", effort: "high" } };
    expect(explicitFromSourceTask({ agent: "codex", payload }, { agent: "claude", model: "opus" })).toEqual({
      agent: "claude",
      model: "opus",
    });
  });

  it("T34: an override equal to the source agent still inherits", () => {
    const payload = { providerRequest: { model: "m1" } };
    expect(explicitFromSourceTask({ agent: "codex", payload }, { agent: "codex" })).toEqual({
      agent: "codex",
      model: "m1",
    });
  });

  it("T35: a source task without a usable agent still inherits", () => {
    const payload = { providerRequest: { model: "m1" } };
    expect(explicitFromSourceTask({ agent: "bogus", payload }, { agent: "claude" })).toEqual({
      agent: "claude",
      model: "m1",
    });
  });

  it("T36: a dirty scopeRef row is skipped instead of failing the whole resolution", async () => {
    const store: PreferenceResolverStore = {
      async listRunPreferences() {
        return [
          {
            id: "dirty",
            scopeKind: "project",
            scopeRef: "",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            defaultAgent: "claude",
          },
          {
            id: "sys",
            scopeKind: "system",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            defaultAgent: "codex",
          },
        ];
      },
    };
    const result = await resolveRunPreference({ store, scope: { projectId: "7" } });
    expect(result.agent).toBe("codex");
    expect(result.agentSource).toEqual({ source: "system" });
  });
});
