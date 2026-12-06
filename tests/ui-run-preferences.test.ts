import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

import { afterEach, describe, expect, it, vi } from "vitest";

import { AGENT_EFFORT_OPTIONS } from "../apps/server/src/model-selection.ts";
import { WEB_AGENT_EFFORT_OPTIONS } from "../apps/web/src/agent-effort.ts";
import {
  CodedApiError,
  emptyPreferenceDraft,
  fetchEffectivePreference,
  preferenceBodyFromDraft,
  preferenceDraftFromView,
  preferenceErrorMessage,
  preferencePath,
  savePreference,
  type EffectivePreferenceView,
  type PreferenceDraft,
  type PreferenceView,
} from "../apps/web/src/api.ts";
import {
  RunPreferenceForm,
  fieldSource,
  fieldSourceText,
  inheritOptionLabel,
  parentGroupPath,
  pendingPreferenceLoad,
  preferenceDraftFromLoad,
  preferenceLoadResult,
  sourceLabel,
} from "../apps/web/src/components/RunPreferenceSection.tsx";
import { SystemSettingsPage, systemPreferenceReadOnly } from "../apps/web/src/views/settings/SystemSettingsPage.tsx";

// React lives in the web workspace only; a root-level import would rely on
// accidental hoisting and break on a clean install.
const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};
const { MemoryRouter, Outlet, Route, Routes } = require("../apps/web/node_modules/react-router-dom/dist/main.js") as {
  MemoryRouter: unknown;
  Outlet: unknown;
  Route: unknown;
  Routes: unknown;
};

const source = (file: string) => readFileSync(new URL(`../apps/web/src/${file}`, import.meta.url), "utf8");
const settingsViewSource = source("views/SettingsView.tsx");

function view(overrides: Partial<PreferenceView> = {}): PreferenceView {
  return {
    scopeKind: "project",
    scopeRef: "7",
    defaultAgent: null,
    perAgent: null,
    updatedByUserId: null,
    updatedAt: null,
    layeredPreferenceEffective: true,
    ...overrides,
  };
}

function effectiveView(overrides: Partial<EffectivePreferenceView> = {}): EffectivePreferenceView {
  return {
    defaultAgent: { value: "codex", source: { scopeKind: "default", scopeRef: null } },
    perAgent: {
      codex: {
        model: { value: "gpt-5-codex", source: { scopeKind: "system", scopeRef: null } },
        effort: { value: "high", source: { scopeKind: "system", scopeRef: null } },
      },
    },
    chain: [{ scopeKind: "system", scopeRef: null }],
    layeredPreferenceEffective: true,
    ...overrides,
  };
}

function renderForm(props: Record<string, unknown> = {}): string {
  return renderToStaticMarkup(createElement(RunPreferenceForm, {
    busy: false,
    draft: emptyPreferenceDraft(),
    effective: null,
    feedback: null,
    loadState: "ready",
    locked: false,
    notice: null,
    onClear: () => undefined,
    onDraft: () => undefined,
    onSave: () => undefined,
    scopeKind: "project",
    scopeLabel: "fe/alpha",
    view: view(),
    ...props,
  }));
}

function authSourcesOverview(overrides: Record<string, unknown> = {}) {
  return {
    readOnly: false,
    agents: [
      { agent: "codex", source: "default", configured: true, nativeConfigured: true, verified: null, effortOptions: ["low", "high"] },
      { agent: "claude", source: "default", configured: true, nativeConfigured: true, verified: null, effortOptions: ["low", "high"] },
      { agent: "opencode", source: "default", configured: true, nativeConfigured: true, verified: null, effortOptions: [] },
    ],
    copilot: { connected: false },
    ...overrides,
  };
}

/**
 * Renders the real system page through the real outlet context, so the chain
 * that decides whether the controls lock is exercised rather than described.
 * Effects do not run under `renderToStaticMarkup`, which is exactly the state
 * that matters here: nothing but the props above may decide `disabled`.
 */
function renderSystemPage(context: Record<string, unknown>): string {
  const value = {
    approvalNotificationsEnabled: false,
    canManageAgentAuth: false,
    runnersRefreshToken: 0,
    theme: "dark",
    overview: null,
    overviewError: null,
    runners: null,
    runnersError: null,
    readOnly: true,
    onReloadOverview: () => undefined,
    onReloadRunners: () => undefined,
    onApprovalNotificationsChange: () => undefined,
    onToggleTheme: () => undefined,
    ...context,
  };
  return renderToStaticMarkup(createElement(
    MemoryRouter,
    { initialEntries: ["/settings/system"] },
    createElement(
      Routes,
      null,
      createElement(
        Route,
        { path: "/settings", element: createElement(Outlet, { context: value }) },
        createElement(Route, { key: "system", path: "system", element: createElement(SystemSettingsPage) }),
      ),
    ),
  ));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("preference scope URLs", () => {
  it("routes each scope, encoding a group path into one segment", () => {
    expect(preferencePath({ kind: "project", ref: "7" })).toBe("/api/preferences/project/7");
    // A group ref is a full_path with slashes; an unencoded one silently
    // addresses a different route, and case must survive.
    expect(preferencePath({ kind: "group", ref: "fe/Alpha/team" })).toBe("/api/preferences/group/fe%2FAlpha%2Fteam");
    expect(preferencePath({ kind: "system" })).toBe("/api/preferences/system");
  });
});

describe("draft ↔ wire conversion", () => {
  it("turns blanks into null and keeps the other fields of the same agent", () => {
    const draft: PreferenceDraft = {
      defaultAgent: "claude",
      perAgent: {
        codex: { model: " gpt-5 ", effort: "" },
        claude: { model: "", effort: "high" },
        opencode: { model: "", effort: "" },
        cursor: { model: "", effort: "" },
      },
    };
    expect(preferenceBodyFromDraft(draft, "project")).toEqual({
      defaultAgent: "claude",
      perAgent: {
        codex: { model: "gpt-5", effort: null },
        claude: { model: null, effort: "high" },
        opencode: null,
        cursor: null,
      },
    });
  });

  it("keeps defaultAgent present for the system scope even when unset", () => {
    // The system route rejects a body that omits the key: a form that dropped
    // it would 400 rather than restore the deployment default.
    const body = preferenceBodyFromDraft(emptyPreferenceDraft(), "system");
    expect(Object.keys(body)).toContain("defaultAgent");
    expect(body.defaultAgent).toBeNull();
  });

  it("round-trips a view and treats a missing agent as unset", () => {
    const draft = preferenceDraftFromView(view({
      defaultAgent: "opencode",
      perAgent: { codex: { model: "gpt-5", effort: null } },
    }));
    expect(draft.perAgent.codex).toEqual({ model: "gpt-5", effort: "" });
    expect(draft.perAgent.claude).toEqual({ model: "", effort: "" });
    expect(preferenceBodyFromDraft(draft, "project")).toEqual({
      defaultAgent: "opencode",
      perAgent: { codex: { model: "gpt-5", effort: null }, claude: null, opencode: null, cursor: null },
    });
    expect(preferenceDraftFromView(view())).toEqual(emptyPreferenceDraft());
  });
});

describe("effort option table", () => {
  it("matches the server's AGENT_EFFORT_OPTIONS item for item", () => {
    // The web bundle cannot import the server package, so this assertion is the
    // only thing keeping the hand-copied table from drifting.
    expect(Object.keys(WEB_AGENT_EFFORT_OPTIONS).sort()).toEqual(Object.keys(AGENT_EFFORT_OPTIONS).sort());
    for (const agent of Object.keys(AGENT_EFFORT_OPTIONS) as (keyof typeof AGENT_EFFORT_OPTIONS)[]) {
      expect(WEB_AGENT_EFFORT_OPTIONS[agent]).toEqual([...AGENT_EFFORT_OPTIONS[agent]]);
    }
  });
});

describe("preference error messages", () => {
  it("gives each server code its own wording", () => {
    const codes = [
      "oauth_required",
      "oauth_required_for_scope",
      "forbidden",
      "access_check_unavailable",
      "legacy_file_unavailable",
      "default_agent_unavailable",
    ];
    const texts = codes.map((code) => preferenceErrorMessage(new CodedApiError(503, "raw", code)));
    // Collapsing these into one sentence would send an operator to the wrong
    // fix: an allowlist, a mount, and a retry are different actions.
    expect(new Set(texts).size).toBe(codes.length);
    expect(preferenceErrorMessage(new CodedApiError(500, "boom", "unknown_code"))).toBe("boom");
  });
});

describe("preference API client", () => {
  it("puts the whole body to the system scope without touching the legacy route", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(view({ scopeKind: "system" })));
    await savePreference({ kind: "system" }, preferenceBodyFromDraft({
      defaultAgent: "claude",
      perAgent: {
        codex: { model: "gpt-5", effort: "high" },
        claude: { model: "", effort: "" },
        opencode: { model: "", effort: "" },
        cursor: { model: "", effort: "" },
      },
    }, "system"));

    expect(fetchMock).toHaveBeenCalledWith("/api/preferences/system", expect.objectContaining({
      method: "PUT",
      credentials: "same-origin",
    }));
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as { body: string }).body) as Record<string, unknown>;
    // The wire contract is `{ model, effort }` for every agent: the route 400s
    // on `reasoningEffort` / `variant`.
    expect(body.perAgent).toMatchObject({ codex: { model: "gpt-5", effort: "high" } });
    expect(JSON.stringify(body)).not.toContain("reasoningEffort");
    expect(JSON.stringify(body)).not.toContain("variant");
    for (const [url] of fetchMock.mock.calls) expect(url).not.toBe("/api/runners/default");
  });

  it("encodes a group scope into a single path segment on write", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(view({ scopeKind: "group" })));
    await savePreference({ kind: "group", ref: "a/b" }, { defaultAgent: null, perAgent: {} });
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/preferences/group/a%2Fb");
  });

  it("carries the project's parent group into the effective read", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(effectiveView()));
    await fetchEffectivePreference({ projectId: "7", groupPath: "fe/alpha" });
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/preferences/effective?projectId=7&groupPath=fe%2Falpha");
  });

  it("retries without the group layer when the caller cannot read it", async () => {
    // Maintainer on the project but not on its parent group is a common GitLab
    // layout, and the server gates each layer separately: without the retry the
    // whole effective read would vanish for those users.
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ error: "no", code: "forbidden" }, { status: 403 }))
      .mockResolvedValueOnce(Response.json(effectiveView()));
    const result = await fetchEffectivePreference({ projectId: "7", groupPath: "fe/alpha" });
    expect(fetchMock.mock.calls[1]![0]).toBe("/api/preferences/effective?projectId=7");
    expect(result.groupPathMissing).toBe(true);

    vi.restoreAllMocks();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ error: "no", code: "forbidden" }, { status: 403 }));
    await expect(fetchEffectivePreference({ projectId: "7", groupPath: "fe/alpha" })).rejects.toBeInstanceOf(CodedApiError);
  });

  it("derives a project's parent group from its path_with_namespace label", () => {
    expect(parentGroupPath("sample-infra/cli/ci-agent")).toBe("sample-infra/cli");
    expect(parentGroupPath("toplevel")).toBeUndefined();
    expect(parentGroupPath(undefined)).toBeUndefined();
  });
});

describe("field source chip", () => {
  const base = { draftValue: "", savedValue: "", layeredOff: false, scopeKind: "project" as const };

  it("calls a value set on this layer its own, and marks an unsaved edit", () => {
    expect(fieldSource({ ...base, draftValue: "gpt-5", savedValue: "gpt-5" }))
      .toEqual({ kind: "own", dirty: false });
    expect(fieldSource({ ...base, draftValue: "gpt-5", savedValue: "gpt-4" }))
      .toEqual({ kind: "own", dirty: true });
  });

  it("names the upper layer's value when this layer is empty", () => {
    expect(fieldSource({
      ...base,
      effective: { value: "gpt-5-codex", source: { scopeKind: "system", scopeRef: null } },
    })).toEqual({ kind: "inherit", value: "gpt-5-codex", layer: "系统", dirty: false });
  });

  it("drops the upper value once this layer is cleared but not yet saved", () => {
    // The effective read still points at this layer's saved value, so naming an
    // upper value here would state one the console cannot know: only a second
    // resolve excluding this layer could answer, and there is no such endpoint.
    const source = fieldSource({ ...base, draftValue: "", savedValue: "gpt-5" });
    expect(source).toEqual({ kind: "inherit", dirty: true });
    expect(source.value).toBeUndefined();
  });

  it("renders no chip for a scoped source while the layers are off", () => {
    expect(fieldSource({
      ...base,
      layeredOff: true,
      effective: { value: "gpt-5", source: { scopeKind: "group", scopeRef: "fe" } },
    })).toEqual({ kind: "suppressed", dirty: false });
    // The system layer applies under legacy too, so it keeps its value.
    expect(fieldSource({
      ...base,
      layeredOff: true,
      effective: { value: "gpt-5", source: { scopeKind: "system", scopeRef: null } },
    })).toMatchObject({ kind: "inherit", value: "gpt-5" });
  });

  it("refuses to call a lower layer an upper one", () => {
    // A system page must not call a project value an inherited upper layer.
    const system = fieldSource({
      ...base,
      scopeKind: "system",
      effective: { value: "gpt-5-codex", source: { scopeKind: "project", scopeRef: "7" } },
    });
    expect(system).toEqual({ kind: "suppressed", dirty: false });
    expect(system.value).toBeUndefined();
    // A group source really is above the project layer.
    expect(fieldSource({
      ...base,
      effective: { value: "gpt-5-codex", source: { scopeKind: "group", scopeRef: "fe" } },
    })).toMatchObject({ kind: "inherit", value: "gpt-5-codex", layer: "群组 fe" });
  });

  it("treats an ancestor of the selected subgroup as an inherited source", () => {
    const subgroup = { ...base, scopeKind: "group" as const, scopeRef: "sample/platform/ui" };
    expect(fieldSource({
      ...subgroup,
      effective: { value: "parent-model", source: { scopeKind: "group", scopeRef: "sample/platform" } },
    })).toMatchObject({ kind: "inherit", value: "parent-model", layer: "群组 sample/platform" });
    expect(fieldSource({
      ...subgroup,
      effective: { value: "same-group-model", source: { scopeKind: "group", scopeRef: subgroup.scopeRef } },
    })).toEqual({ kind: "suppressed", dirty: false });
  });

  it("tells a deployment file value apart from one someone set in the console", () => {
    // The system view merges models.json into perAgent, so a draft being
    // non-empty proves nothing about who chose it.
    expect(fieldSource({
      ...base,
      scopeKind: "system",
      valueSource: "legacyFile",
      draftValue: "gpt-5-codex",
      savedValue: "gpt-5-codex",
    })).toEqual({ kind: "deployFile", dirty: false });
    expect(fieldSource({
      ...base,
      scopeKind: "system",
      valueSource: "row",
      draftValue: "gpt-5-codex",
      savedValue: "gpt-5-codex",
    })).toEqual({ kind: "own", dirty: false });
    expect(fieldSource({
      ...base,
      scopeKind: "system",
      valueSource: "unset",
      effective: { value: "gpt-5", source: { scopeKind: "default", scopeRef: null } },
    })).toMatchObject({ kind: "inherit", value: "gpt-5" });
  });

  it("keeps an empty field on the inherit path whatever the agent-level valueSource says", () => {
    // `effectiveSource.perAgent[agent]` is per AGENT: an agent with only `model`
    // in models.json reports "legacyFile" for its empty `effort` as well, and
    // labelling that empty box 「部署文件」/「本层自定义」 names a value nobody set.
    for (const valueSource of ["legacyFile", "row"] as const) {
      expect(fieldSource({
        ...base,
        scopeKind: "system",
        valueSource,
        effective: { value: "gpt-5", source: { scopeKind: "default", scopeRef: null } },
      })).toMatchObject({ kind: "inherit", value: "gpt-5" });
    }
    // Cleared but unsaved reads the same on the system layer as on the others.
    expect(fieldSource({
      ...base,
      scopeKind: "system",
      valueSource: "row",
      savedValue: "gpt-5",
    })).toEqual({ kind: "inherit", dirty: true });
  });

  it("words every chip state, and gives the suppressed one no text at all", () => {
    expect(fieldSourceText({ kind: "own", dirty: false })).toBe("本层自定义");
    expect(fieldSourceText({ kind: "own", dirty: true })).toBe("本层自定义（未保存）");
    expect(fieldSourceText({ kind: "deployFile", dirty: false })).toBe("部署文件");
    expect(fieldSourceText({ kind: "inherit", value: "gpt-5-codex", layer: "system", dirty: false }))
      .toBe("沿用上层：gpt-5-codex（system）");
    expect(fieldSourceText({ kind: "inherit", value: "gpt-5-codex", layer: "部署默认", dirty: false }, "system"))
      .toBe("使用默认：gpt-5-codex");
    expect(fieldSourceText({ kind: "inherit", dirty: true })).toBe("沿用上层（未保存）");
    expect(fieldSourceText({ kind: "suppressed", dirty: false })).toBe("");
  });

  it("names the upper value in the first option only when it is known", () => {
    expect(inheritOptionLabel({ kind: "inherit", value: "gpt-5-codex", layer: "system", dirty: false }))
      .toBe("沿用上层：gpt-5-codex");
    expect(inheritOptionLabel({ kind: "inherit", dirty: true })).toBe("沿用上层");
    expect(inheritOptionLabel({ kind: "inherit", dirty: true }, "system")).toBe("使用默认");
  });
});

describe("run preference block", () => {
  it("uses scope-specific copy and reserves 使用默认 for the system layer", () => {
    const project = renderForm();
    const group = renderForm({ scopeKind: "group", scopeLabel: "fe" });
    const system = renderForm({ scopeKind: "system", scopeLabel: "部署", view: view({ scopeKind: "system" }) });
    expect(project).toContain("设置项目 fe/alpha");
    expect(group).toContain("设置群组 fe");
    expect(system).toContain("设置整个部署的默认 Agent");
    expect(system).toContain("使用默认");
    expect(system).not.toContain("沿用上层");
    // Without this the block reads as a soft suggestion; it is not.
    expect(project).toContain("任务会硬失败，不会自动切换到其它 agent");
  });

  it("renders the effective value and its source layer beside each field", () => {
    const html = renderForm({ effective: effectiveView() });
    expect(html).toContain("沿用上层：gpt-5-codex（系统）");
    expect(html).toContain("沿用上层：high（系统）");
    // A value nobody configured comes from the deployment, not from a layer.
    expect(html).toContain("沿用上层：Codex（部署默认）");
    // The old wording is gone everywhere, not just on the fields asserted above.
    expect(html).not.toContain("生效：");
    expect(sourceLabel({ scopeKind: "group", scopeRef: "fe/alpha" })).toBe("群组 fe/alpha");
  });

  it("does not expose the removed shadow/legacy mode notices", () => {
    const html = renderForm({ view: view({ layeredPreferenceEffective: false }) });
    expect(html).not.toContain("当前部署未启用分层偏好");
    expect(html).not.toContain("服务端偏好写入已降级");
  });

  it("does not print a scoped source layer as effective while the layers are off", () => {
    // 「生效：gpt-5（项目）」 beside 「此配置暂不生效」 is the block contradicting
    // itself: under legacy the launch reads the system files alone, so a
    // project-sourced value is one no task will ever get.
    const html = renderForm({
      view: view({ layeredPreferenceEffective: false }),
      effective: effectiveView({
        layeredPreferenceEffective: false,
        defaultAgent: { value: "claude", source: { scopeKind: "project", scopeRef: "7" } },
        perAgent: {
          codex: {
            model: { value: "gpt-5", source: { scopeKind: "project", scopeRef: "7" } },
            effort: { value: "high", source: { scopeKind: "system", scopeRef: null } },
          },
        },
      }),
    });
    expect(html).not.toContain("当前部署未启用分层偏好");
    expect(html).not.toContain("（项目）");
    // The chip is not rendered at all for a suppressed source: printing a bare
    // 「沿用上层」 beside 「此配置暂不生效」 would claim a layer that does not
    // take part in the resolution today.
    expect(html).not.toContain("run-preference-effective-codex-model");
    // A value that really does come from the system layer still applies today.
    expect(html).toContain("沿用上层：high（系统）");
  });

  it("does not expose degraded mirror state", () => {
    const html = renderForm({
      view: view({ layeredPreferenceEffective: false, preferenceMirrorDegraded: true }),
    });
    expect(html).not.toContain("服务端偏好写入已降级");
    expect(html).not.toContain("当前部署未启用分层偏好");
  });

  it("never warns about layering on the system scope, which applies under legacy too", () => {
    const html = renderForm({
      scopeKind: "system",
      scopeLabel: "system",
      view: view({ scopeKind: "system", layeredPreferenceEffective: false }),
    });
    expect(html).not.toContain("当前部署未启用分层偏好");
  });

  it("does not render shadowed-row or legacy mirror hints", () => {
    const shadowed = renderForm({ view: view({ legacyRowShadowed: true }) });
    expect(shadowed).not.toContain("已保存的偏好行不会被启动采用");
    expect(shadowed).not.toContain("数据库写入失败");

    const failed = renderForm({ view: view({ preferenceMirrorFailed: true }) });
    expect(failed).not.toContain("偏好记录未同步（数据库写入失败）");

    const skipped = renderForm({ view: view({ legacyMirrorSkipped: { models: true } }) });
    expect(skipped).not.toContain("模型选择未写入 models.json");
    expect(skipped).not.toContain("未写入 default-agent.json");
  });

  it("does not report a failed preference row write as saved", () => {
    const component = source("components/RunPreferenceSection.tsx");
    expect(component).toContain("next.preferenceMirrorFailed");
    expect(component).toContain("保存未完成：运行偏好记录写入失败，下一次任务不会使用本次修改");
  });

  it("says so when the group layer could not be included", () => {
    const html = renderForm({ effective: effectiveView({ groupPathMissing: true }) });
    expect(html).toContain("未包含群组层配置");
    expect(html).not.toContain("gpt-5-codex");
  });

  it("renders inherited Agent, model and effort from a subgroup's ancestor", () => {
    const source = { scopeKind: "group", scopeRef: "sample/platform" } as const;
    const html = renderForm({
      scopeKind: "group", scopeLabel: "sample/platform/ui",
      view: view({ scopeKind: "group", scopeRef: "sample/platform/ui" }),
      effective: effectiveView({
        defaultAgent: { value: "claude", source },
        perAgent: { claude: { model: { value: "parent-model", source }, effort: { value: "high", source } } },
      }),
    });
    expect(html).toContain("沿用上层：Claude Code（群组 sample/platform）");
    expect(html).toContain("沿用上层：parent-model（群组 sample/platform）");
    expect(html).toContain("沿用上层：high（群组 sample/platform）");
  });

  it("offers a fixed list where one exists and free text where it does not", () => {
    const system = renderForm({
      scopeKind: "system",
      effortCatalog: { codex: ["low", "high"], opencode: [] },
      draft: { ...emptyPreferenceDraft(), perAgent: { opencode: { model: "provider/no-tiers", effort: "" } } },
      opencodeCatalog: [{ id: "provider/no-tiers", variants: [] }],
      view: view({ scopeKind: "system" }),
    });
    expect(system).toContain("使用默认</option>");
    expect(system).toContain("<option value=\"high\">high</option>");
    // An empty opencode list is a fact about the saved model, not a missing
    // catalog — the control locks and says why rather than inviting a value
    // that would only fail at container start.
    expect(system).toMatch(/data-testid="run-preference-effort-opencode"[^>]*disabled/);
    expect(system).toContain("该模型无推理档位");

    const project = renderForm({ effortCatalog: undefined });
    // No catalog on this layer, so opencode's variant is a free text field.
    expect(project).toMatch(/<input[^>]*data-testid="run-preference-effort-opencode"/);
    expect(project).toContain("当前模型的档位未知，可手动输入 variant");
    // codex/claude publish a fixed enum the server validates, so they stay lists.
    expect(project).toMatch(/<select[^>]*data-testid="run-preference-effort-codex"/);
  });

  it.each(["group", "project", "system"])("uses the draft model's variants on the %s scope", (scopeKind) => {
    const catalog = [
      { id: "provider/a", variants: ["low", "high"] },
      { id: "provider/b", variants: ["fast", "max"] },
    ];
    const props = { scopeKind, effortCatalog: { opencode: ["low", "high"] }, opencodeCatalog: catalog };
    const a = renderForm({ ...props, draft: { ...emptyPreferenceDraft(), perAgent: { opencode: { model: "provider/a", effort: "" } } } });
    const b = renderForm({ ...props, draft: { ...emptyPreferenceDraft(), perAgent: { opencode: { model: "provider/b", effort: "" } } } });
    const effortSelect = (html: string) => html.match(/<select[^>]*data-testid="run-preference-effort-opencode"[^>]*>(.*?)<\/select>/)![1];
    expect(effortSelect(a)).toContain('value="high"');
    expect(effortSelect(b)).toContain('value="fast"');
    expect(effortSelect(b)).toContain('value="max"');
    expect(effortSelect(b)).not.toContain('value="high"');
  });

  it("uses a known inherited model, but keeps cleared or unknown model variants free-form", () => {
    const props = {
      effortCatalog: { opencode: ["low", "high"] },
      opencodeCatalog: [{ id: "provider/b", variants: ["fast", "max"] }],
      effective: effectiveView({ perAgent: { opencode: {
        model: { value: "provider/b", source: { scopeKind: "system", scopeRef: null } },
        effort: { value: null, source: { scopeKind: "default", scopeRef: null } },
      } } }),
    };
    expect(renderForm(props)).toMatch(/data-testid="run-preference-effort-opencode"[^>]*>.*value="fast"/);
    for (const unknown of [
      { view: view({ perAgent: { opencode: { model: "provider/b", effort: null } } }) },
      { effective: null },
      { scopeKind: "system" },
      { providerRoutedAgents: ["opencode"] },
      { draft: { ...emptyPreferenceDraft(), perAgent: { opencode: { model: "provider/missing", effort: "" } } } },
    ]) {
      const html = renderForm({ ...props, ...unknown });
      expect(html).toMatch(/<input[^>]*data-testid="run-preference-effort-opencode"/);
      const opencodeRow = html.slice(html.indexOf("<strong>opencode"), html.indexOf("<strong>Cursor"));
      expect(opencodeRow).not.toContain("该模型无推理档位");
    }
  });

  it("locks every control once the server has refused the write", () => {
    // Project/group writability is decided by the server's 403, not guessed
    // from an access level the targets API does not even report for groups.
    const html = renderForm({ locked: true, notice: { tone: "err", text: "你在该范围没有 Developer 及以上权限" } });
    expect(html).toContain("你在该范围没有 Developer 及以上权限");
    for (const testId of ["run-preference-default-agent", "run-preference-model-codex", "run-preference-save"]) {
      expect(html).toMatch(new RegExp(`data-testid="${testId}"[^>]*disabled`));
    }
  });

  it("disables only the default-agent control when the selection cannot persist", () => {
    const html = renderForm({
      scopeKind: "system",
      defaultAgentState: "unwritable",
      view: view({ scopeKind: "system" }),
    });
    expect(html).toContain("服务端未配置 PROVIDER_AUTH_DIR，选择无法持久化");
    expect(html).toMatch(/data-testid="run-preference-default-agent"[^>]*disabled/);
    // The models still persist through models.json, so locking them too would
    // take away a capability this deployment has.
    expect(html).not.toMatch(/data-testid="run-preference-model-codex"[^>]*disabled/);
  });

  it("keeps the three default-agent restrictions apart instead of assuming writable", () => {
    // A deployment that never enabled the switch and one whose runner read just
    // failed are different facts; today's UI names the first one, and falling
    // back to "writable" for the second would present unknown as fine.
    const unsupported = renderForm({
      scopeKind: "system",
      defaultAgentState: "unsupported",
      view: view({ scopeKind: "system" }),
    });
    expect(unsupported).toContain("此部署未启用默认 Runner 切换");
    expect(unsupported).toMatch(/data-testid="run-preference-default-agent"[^>]*disabled/);

    const unknown = renderForm({
      scopeKind: "system",
      defaultAgentState: "unknown",
      view: view({ scopeKind: "system" }),
    });
    expect(unknown).toContain("Runner 状态未取到");
    expect(unknown).toMatch(/data-testid="run-preference-default-agent"[^>]*disabled/);

    const writable = renderForm({
      scopeKind: "system",
      defaultAgentState: "writable",
      view: view({ scopeKind: "system" }),
    });
    expect(writable).not.toMatch(/data-testid="run-preference-default-agent"[^>]*disabled/);
  });

  it("blocks the model of a provider-routed agent, which the launch would ignore", () => {
    // Provider routes map the model on their binding and take only the effort from
    // here, so an editable model box would accept a value nothing reads.
    const html = renderForm({
      scopeKind: "system",
      providerRoutedAgents: ["claude"],
      view: view({ scopeKind: "system" }),
    });
    expect(html).toContain("该 Agent 经 Provider 路由，模型由凭证路由的模型映射决定");
    expect(html).toMatch(/data-testid="run-preference-model-claude"[^>]*disabled/);
    expect(html).not.toMatch(/data-testid="run-preference-model-codex"[^>]*disabled/);
  });

  it.each(["project", "group"] as const)("uses the %s API's effective routes, not the deployment catalog, for model controls", (scopeKind) => {
    const props = {
      scopeKind,
      draft: { ...emptyPreferenceDraft(), perAgent: { opencode: { model: "provider/a", effort: "" } } },
      opencodeCatalog: [{ id: "provider/a", variants: ["low", "high"] }],
    };
    const provider = renderForm({ ...props, view: view({ scopeKind, providerRoutedAgents: ["opencode", "claude"] }) });
    expect(provider).toMatch(/data-testid="run-preference-model-opencode"[^>]*disabled/);
    expect(provider).toMatch(/data-testid="run-preference-model-claude"[^>]*disabled/);
    expect(provider).not.toMatch(/data-testid="run-preference-model-codex"[^>]*disabled/);
    expect(provider).toMatch(/<input[^>]*data-testid="run-preference-effort-opencode"/);
    expect(provider).toContain("该 Agent 经 Provider 路由");
    const native = renderForm({ ...props, view: view({ scopeKind, providerRoutedAgents: [] }) });
    expect(native).not.toMatch(/data-testid="run-preference-model-opencode"[^>]*disabled/);
    expect(native).toMatch(/<select[^>]*data-testid="run-preference-effort-opencode"/);
  });

  it("does not require a second opencode model when its provider binding already maps one", () => {
    const html = renderForm({
      scopeKind: "system",
      providerRoutedAgents: ["opencode"],
      view: view({ scopeKind: "system" }),
    });
    expect(html).toMatch(/data-testid="run-preference-model-opencode"[^>]*disabled/);
    expect(html).not.toContain("opencode 模型为必填项");
    expect(html).not.toMatch(/data-testid="run-preference-save"[^>]*disabled/);
  });

  it("suggests probed opencode ids and spells out the provider/model shape", () => {
    // A bare model id is rejected by the opencode CLI, and the runner-probed
    // catalog is the only place the console can learn the legal ids.
    const html = renderForm({
      scopeKind: "system",
      opencodeCatalog: [{ id: "github-copilot/claude-fable-5.1", variants: [] }],
      view: view({ scopeKind: "system" }),
    });
    expect(html).toContain("provider/model");
    expect(html).toContain("<datalist id=\"run-pref-models-opencode\">");
    expect(html).toContain("value=\"github-copilot/claude-fable-5.1\"");
  });

  it("shows real values behind a lock for a non-manager", () => {
    const html = renderForm({
      locked: true,
      scopeKind: "system",
      draft: preferenceDraftFromView(view({ scopeKind: "system", perAgent: { codex: { model: "gpt-5", effort: null } } })),
      view: view({ scopeKind: "system" }),
    });
    expect(html).toContain("value=\"gpt-5\"");
    expect(html).toMatch(/data-testid="run-preference-model-codex"[^>]*disabled/);
  });

  it("marks only the edited field unsaved", () => {
    const draft = emptyPreferenceDraft();
    draft.perAgent.codex = { model: "gpt-5", effort: "" };
    const html = renderForm({ draft, effective: effectiveView() });
    expect(html).toMatch(/run-preference-effective-codex-model"[^>]*>本层自定义（未保存）/);
    // A dirty flag computed once for the whole form would smear onto every chip.
    expect(html).toMatch(/run-preference-effective-codex-effort"[^>]*>沿用上层：high（系统）</);
  });

  it("names the inherited default agent in Chinese, as the control does", () => {
    // The select's other options read 「Codex」; a first option saying 「codex」
    // would look like a different, lower-case agent.
    const html = renderForm({ effective: effectiveView() });
    expect(html).toMatch(/<option value=""[^>]*>沿用上层：Codex<\/option>/);
  });

  it("says 沿用上层 everywhere, never 继承上层", () => {
    // Two words for one concept on the same card reads as two concepts.
    const html = renderForm({ effective: effectiveView() });
    expect(html).not.toContain("继承上层");
  });

  it("renders no source chip on the system page for a value from the project layer", () => {
    const html = renderForm({
      scopeKind: "system",
      scopeLabel: "system",
      view: view({ scopeKind: "system" }),
      effective: effectiveView({
        defaultAgent: { value: "claude", source: { scopeKind: "project", scopeRef: "7" } },
        perAgent: {
          codex: {
            model: { value: "gpt-5-codex", source: { scopeKind: "project", scopeRef: "7" } },
            effort: { value: "high", source: { scopeKind: "project", scopeRef: "7" } },
          },
        },
      }),
    });
    expect(html).not.toContain("沿用上层：");
    expect(html).not.toContain("run-preference-effective-codex-model");
    expect(html).not.toContain("run-preference-effective-defaultAgent");
  });

  it("calls a models.json value a deployment file rather than this layer's own", () => {
    const perAgent = { codex: { model: "gpt-5-codex", effort: null } };
    const fromFile = renderForm({
      scopeKind: "system",
      scopeLabel: "system",
      draft: preferenceDraftFromView(view({ scopeKind: "system", perAgent })),
      view: view({
        scopeKind: "system",
        perAgent,
        effectiveSource: { defaultAgent: "unset", perAgent: { codex: "legacyFile" } },
      }),
    });
    expect(fromFile).toContain("部署文件");
    expect(fromFile).not.toContain("本层自定义");

    const fromRow = renderForm({
      scopeKind: "system",
      scopeLabel: "system",
      draft: preferenceDraftFromView(view({ scopeKind: "system", perAgent })),
      view: view({
        scopeKind: "system",
        perAgent,
        effectiveSource: { defaultAgent: "unset", perAgent: { codex: "row" } },
      }),
    });
    expect(fromRow).toContain("本层自定义");
  });
});

describe("run preference loading state", () => {
  const CONTROLS = [
    "run-preference-default-agent",
    "run-preference-model-codex",
    "run-preference-effort-codex",
    "run-preference-save",
    "run-preference-clear",
  ];

  /** A draft with something in it, so a disabled 清除本层 is not just `untouched`. */
  function filledDraft(): PreferenceDraft {
    const draft = emptyPreferenceDraft();
    draft.defaultAgent = "claude";
    return draft;
  }

  it("refuses every edit and the save while the first read is pending", () => {
    // The PUT replaces the whole scope, and before the read lands the draft is
    // empty only because nothing arrived — saving it would clear the stored
    // default agent, models and efforts.
    const html = renderForm({ loadState: "loading", view: null, draft: filledDraft() });
    for (const testId of CONTROLS) {
      expect(html).toMatch(new RegExp(`data-testid="${testId}"[^>]*disabled`));
    }
    expect(html).toContain("正在读取该层的运行偏好");
    expect(html).not.toContain("data-testid=\"run-preference-retry\"");
  });

  it("offers 重试 on a failed read and still refuses to save", () => {
    const html = renderForm({
      loadState: "error",
      view: null,
      notice: { tone: "err", text: "读取运行偏好失败" },
      onRetry: () => undefined,
    });
    expect(html).toContain("读取运行偏好失败");
    expect(html).toMatch(/data-testid="run-preference-retry"[^>]*>\s*重试/);
    expect(html).toMatch(/data-testid="run-preference-save"[^>]*disabled/);
  });

  it("unlocks the form only once the read has succeeded", () => {
    const html = renderForm({ loadState: "ready" });
    for (const testId of ["run-preference-default-agent", "run-preference-model-codex", "run-preference-save"]) {
      expect(html).not.toMatch(new RegExp(`data-testid="${testId}"[^>]*disabled`));
    }
    expect(html).not.toContain("data-testid=\"run-preference-retry\"");
  });

  it("keeps the form inert until the read resolves, then takes the server values", () => {
    expect(pendingPreferenceLoad()).toMatchObject({ loadState: "loading", view: null, retryable: false });
    expect(preferenceDraftFromLoad(pendingPreferenceLoad())).toEqual(emptyPreferenceDraft());

    const loaded = view({ defaultAgent: "claude", perAgent: { codex: { model: "gpt-5-codex", effort: "high" } } });
    const ready = preferenceLoadResult({ ok: true, view: loaded });
    expect(ready.loadState).toBe("ready");
    // Only a successful read seeds the draft; that is what keeps the untouched
    // fields in the next full-scope PUT.
    expect(preferenceDraftFromLoad(ready)).toMatchObject({
      defaultAgent: "claude",
      perAgent: { codex: { model: "gpt-5-codex", effort: "high" } },
    });
  });

  it("offers a retry for transient failures only, never for a refusal that will repeat", () => {
    const transient = preferenceLoadResult({ ok: false, error: new Error("network down") });
    expect(transient).toMatchObject({ loadState: "error", view: null, retryable: true });
    expect(preferenceDraftFromLoad(transient)).toEqual(emptyPreferenceDraft());
    // An OAuth-less deployment and a group the caller cannot read answer the
    // same way every time; a 「重试」 there would call the refusal temporary.
    for (const error of [
      new CodedApiError(503, "", "oauth_required"),
      new CodedApiError(403, "", "oauth_required_for_scope"),
      new CodedApiError(403, "", "forbidden"),
    ]) {
      const refused = preferenceLoadResult({ ok: false, error });
      expect(refused.loadState).toBe("error");
      expect(refused.retryable).toBe(false);
      expect(refused.loadError).toBe(preferenceErrorMessage(error));
    }
  });

  it("re-reads the effective values on a retry, so the source chips come back", () => {
    const wrapper = source("components/RunPreferenceSection.tsx");
    // A blip takes both reads down; restoring only the form would leave the
    // chips missing until a full page reload.
    expect(wrapper).toMatch(/useEffect\(\(\) => loadEffective\(\), \[loadEffective, refreshToken, retryToken\]\)/);
  });
});

describe("settings pages wiring", () => {
  it("mounts the block on project and system settings only", () => {
    for (const page of ["ProjectSettingsPage", "SystemSettingsPage"]) {
      expect(source(`views/settings/${page}.tsx`)).toContain("<RunPreferenceSection");
    }
    expect(source("views/settings/PersonalSettingsPage.tsx")).not.toContain("<RunPreferenceSection");
    // The project page must consume the TargetPicker already on the page; a
    // second selector would let the two blocks disagree about the scope.
    expect(source("views/settings/ProjectSettingsPage.tsx")).toContain("scopeLabel={targetItem.label}");
  });

  it("keeps the system block writable on an OAuth-less deployment", () => {
    // `GET /api/auth/gitlab/me` cannot answer without OAuth, so `App.tsx`
    // settles on `canManageAgentAuth: false` and the context's `readOnly` is
    // true — while the server's own `isAgentAuthManager` says the deployment is
    // wide open. Taking the session's answer would lock a page writable today.
    const html = renderSystemPage({
      canManageAgentAuth: false,
      readOnly: true,
      overview: authSourcesOverview({ readOnly: false }),
      runners: { runners: [], defaultAgent: "codex", readOnly: false, defaultAgentSelection: { agent: "codex", source: "deployment", deploymentDefault: "codex", writable: true } },
    });
    for (const testId of ["run-preference-default-agent", "run-preference-model-codex", "run-preference-save"]) {
      expect(html).toMatch(new RegExp(`data-testid="${testId}"[^>]*>`));
    }
    // Effects do not run here, so the controls are disabled by the pending read
    // rather than by a lock; the lock itself is asserted on the derivation.
    expect(html).toContain("正在读取该层的运行偏好");
    expect(source("views/settings/SystemSettingsPage.tsx")).toContain("readOnly={systemPreferenceReadOnly(overview)}");
    // The server says the deployment is writable, so the block must not lock —
    // taking the session's `canManageAgentAuth: false` would lock it instead.
    expect(systemPreferenceReadOnly(authSourcesOverview({ readOnly: false }) as { readOnly: boolean })).toBe(false);
    expect(systemPreferenceReadOnly(authSourcesOverview({ readOnly: true }) as { readOnly: boolean })).toBe(true);
    // Nothing known yet is not "writable".
    expect(systemPreferenceReadOnly(null)).toBe(true);
    // The read landed and the deployment is writable; only the explicitly
    // required opencode model keeps the save disabled.
    const loaded = renderForm({ scopeKind: "system", scopeLabel: "system", view: view({ scopeKind: "system" }), locked: false, defaultAgentState: "writable" });
    for (const testId of ["run-preference-default-agent", "run-preference-model-codex"]) {
      expect(loaded).not.toMatch(new RegExp(`data-testid="${testId}"[^>]*disabled`));
    }
    expect(loaded).toMatch(/data-testid="run-preference-save"[^>]*disabled/);
    expect(loaded).toContain("opencode 模型为必填项");
  });

  it("locks the system block when the server says the caller may not write", () => {
    const html = renderSystemPage({
      canManageAgentAuth: true,
      readOnly: false,
      overview: authSourcesOverview({ readOnly: true }),
      runners: { runners: [], defaultAgent: "codex", readOnly: true },
    });
    expect(html).toMatch(/data-testid="run-preference-model-codex"[^>]*disabled/);
  });

  it("does not claim the opencode effort list is empty before the catalog arrives", () => {
    // An empty array is a fact about the saved model; a pending fetch is not.
    // Rendering 「该模型无推理档位」 on the first frame states a conclusion the
    // page has not reached.
    const loading = renderSystemPage({ overview: null, runners: null });
    const opencodeRow = (html: string) => html.slice(html.indexOf("<strong>opencode"), html.indexOf("<strong>Cursor"));
    expect(opencodeRow(loading)).not.toContain("该模型无推理档位");

    const loaded = renderSystemPage({ overview: authSourcesOverview(), runners: null });
    expect(opencodeRow(loaded)).not.toContain("该模型无推理档位");
  });

  it("allows a free-form opencode variant for a custom Provider route", () => {
    const overview = authSourcesOverview();
    overview.agents = overview.agents.map((entry) => entry.agent === "opencode"
      ? { ...entry, source: "custom" }
      : entry);

    const html = renderSystemPage({ overview, runners: null });
    expect(html).toMatch(/<input[^>]*data-testid="run-preference-effort-opencode"/);
    expect(html.slice(html.indexOf("<strong>opencode"), html.indexOf("<strong>Cursor")))
      .not.toContain("该模型无推理档位");
  });

  it("says the default-agent status is unknown while the runner read is pending", () => {
    const pending = renderSystemPage({ overview: authSourcesOverview({ readOnly: false }), runners: null });
    expect(pending).toContain("Runner 状态未取到");
    expect(pending).toMatch(/data-testid="run-preference-default-agent"[^>]*disabled/);

    // A deployment that never enabled the switch keeps today's wording.
    const unsupported = renderSystemPage({
      overview: authSourcesOverview({ readOnly: false }),
      runners: { runners: [], defaultAgent: "codex", readOnly: false },
    });
    expect(unsupported).toContain("此部署未启用默认 Runner 切换");
  });

  it("reads the runner status once, from the layout, rather than per section", () => {
    const page = source("views/settings/SystemSettingsPage.tsx");
    // Two fetches let one response decide the runner card's 部署默认 badge and
    // another decide whether the control is writable, from answers that need
    // not agree — the exact pattern SettingsLayout's comment warns about.
    expect(page).not.toContain("fetchRunners");
    expect(source("views/settings/SettingsLayout.tsx")).toContain("fetchRunners");
  });

  it("refreshes the runner cards as well as the auth sources after a save", () => {
    const page = source("views/settings/SystemSettingsPage.tsx");
    // Refetching only the auth sources leaves the runner card's
    // 部署默认 / 控制台覆盖 badge asserting the previous default on the same screen.
    expect(page).toContain("onReloadRunners()");
    expect(page).toContain("onReloadOverview()");
    expect(page).not.toContain("fetchAuthSources");
  });

  it("shows an unavailable credential route instead of retaining a verified badge", () => {
    const html = renderSystemPage({
      overview: null,
      overviewError: "暂时无法确认 Runner 凭证路由，请稍后重试",
      runners: { runners: [], defaultAgent: "codex", readOnly: false },
    });
    expect(html).toContain("凭证路由加载失败：暂时无法确认 Runner 凭证路由，请稍后重试");
    expect(html).not.toContain("已验证可用");
    const layout = source("views/settings/SettingsLayout.tsx");
    expect(layout).toMatch(/\.catch\(\(caught: unknown\) => \{\s*if \(cancelled\) return;\s*setOverview\(null\);\s*setOverviewError/);
    expect(layout).toContain("[reloadOverview, runnersRefreshToken, overviewBump]");
  });

  it("leaves no second writer for the default agent or the per-agent models", () => {
    // Both old controls wrote the same models.json / default-agent.json the new
    // whole-scope PUT replaces; keeping either would clear the other's save.
    expect(settingsViewSource).not.toContain("setDefaultAgent");
    expect(settingsViewSource).not.toContain("updateAuthSourceModel");
    expect(settingsViewSource).not.toContain("DefaultAgentControl");
  });

  it("shows the deployment variables to an allowlisted manager only", () => {
    const outsider = renderSystemPage({ canManageAgentAuth: false });
    expect(outsider).not.toContain("部署变量");
    // Only the new block hides. The two pre-existing ones lock read-only, and
    // the old authentication-source cards have been removed.
    expect(outsider).toContain("Runner 状态");
    expect(outsider).not.toContain("<h3>Runner 凭证路由</h3>");

    const manager = renderSystemPage({ canManageAgentAuth: true });
    expect(manager).toContain("部署变量");
    expect(manager).toContain("<h3>Runner 凭证路由</h3>");
    expect(manager).toContain("仅管理员可见");
  });

  it("keeps the deployment-level headings in order after the extraction", () => {
    // `DeploymentVariablesSection` must be declared below `SystemSettingsPage`,
    // or the heading moves above Runner 凭证路由 in source order and the settings
    // tests that read that order start asserting a layout nobody sees.
    const page = source("views/settings/SystemSettingsPage.tsx");
    expect(page.indexOf("<h3>Runner 状态</h3>")).toBeLessThan(page.indexOf("<h3>Runner 凭证路由</h3>"));
    expect(page.indexOf("<h3>Runner 凭证路由</h3>")).toBeLessThan(page.indexOf("<h3>部署变量</h3>"));
  });

  it("lets long values wrap instead of overflowing their row", () => {
    // The suite renders to static markup, so a wrap is not observable from a
    // test; the rule existing is the only machine-checkable half of this, and
    // the visual half is checked by hand once before merge.
    const css = readFileSync(new URL("../apps/web/src/styles.css", import.meta.url), "utf8");
    const rule = (selector: string) => {
      const start = css.indexOf(`${selector} {`);
      expect(start, selector).toBeGreaterThan(-1);
      return css.slice(start, css.indexOf("}", start));
    };
    expect(rule(".cred-sub")).toContain("overflow-wrap: anywhere");
    expect(rule(".binding-main")).toContain("min-width: 0");
    // Agent controls reserve their full row; the source chip sits below instead
    // of competing with a long model value for horizontal space.
    expect(rule(".run-pref-agent .run-pref-control-line")).toContain("grid-template-columns: minmax(0, 1fr)");
    expect(rule(".run-pref-agent .run-pref-src-chip")).toContain("overflow-wrap: anywhere");
  });
});
