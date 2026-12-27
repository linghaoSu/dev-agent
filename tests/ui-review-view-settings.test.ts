import { createRequire } from "node:module";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CodedApiError,
  fetchReviewViewUsage,
  reviewViewSettingsPath,
  reviewViewTimingPath,
  saveReviewViewSettings,
  type GroupReviewViewSettings,
  type ProjectReviewViewSettings,
  type ReviewViewUsageSummary,
  type SystemReviewViewSettings,
} from "../apps/web/src/api.ts";
import {
  REVIEW_VIEW_NO_DATA_TEXT,
  REVIEW_VIEW_REFERENCE_TEXT,
  REVIEW_VIEW_SWITCH_HINT,
  REVIEW_VIEW_SCOPE_HINT,
  REVIEW_VIEW_ADMIN_TEXT,
  REVIEW_VIEW_SYSTEM_HINT,
  parseAdminScopeInput,
  reviewViewScopeLoadKey,
  ReviewViewScopeCard,
  SystemReviewViewCard,
  formatUsageRatio,
  reviewViewEffectiveText,
  reviewViewErrorMessage,
  reviewViewInheritText,
  reviewViewLockText,
  reviewViewSavedText,
  reviewViewSourceText,
  reviewViewUsageLines,
  reviewViewTimingDisabledText,
  systemReviewViewTimingDisabledText,
  reviewViewTimingEffectiveText,
  reviewViewTimingInheritText,
  systemReviewViewNoticeText,
} from "../apps/web/src/components/ReviewViewSettingSection.tsx";
import { ReviewAutoResolveScopeCard } from "../apps/web/src/components/ReviewAutoResolveSettingSection.tsx";

// React lives in the web workspace only; a root-level import would rely on
// accidental hoisting and break on a clean install.
const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};

/** review-view-design §14.8: the three-way controls, the 「来源」 text and the project's 30-day figures. */

const SYSTEM_DEFAULT_OFF = { enabled: false, source: { layer: "system" as const, mode: "default_off" as const } };

function project(patch: Partial<ProjectReviewViewSettings> = {}): ProjectReviewViewSettings {
  return {
    scope: "project",
    projectId: 7,
    mode: "inherit",
    deploymentEnabled: true,
    systemMode: "default_off",
    operatorDisabled: false,
    effective: SYSTEM_DEFAULT_OFF,
    inherited: SYSTEM_DEFAULT_OFF,
    lock: null,
    updatedAt: null,
    updatedByUserId: null,
    ...patch,
  };
}

function group(patch: Partial<GroupReviewViewSettings> = {}): GroupReviewViewSettings {
  return {
    scope: "group",
    groupPath: "org/team",
    mode: "inherit",
    deploymentEnabled: true,
    systemMode: "default_off",
    effective: SYSTEM_DEFAULT_OFF,
    inherited: SYSTEM_DEFAULT_OFF,
    lock: null,
    updatedAt: null,
    updatedByUserId: null,
    ...patch,
  };
}

function system(patch: Partial<SystemReviewViewSettings> = {}): SystemReviewViewSettings {
  return {
    scope: "system",
    mode: "default_off",
    deploymentEnabled: true,
    systemMode: "default_off",
    effective: SYSTEM_DEFAULT_OFF,
    lock: null,
    readOnly: false,
    updatedAt: null,
    updatedByUserId: null,
    ...patch,
  };
}

function usage(patch: Partial<ReviewViewUsageSummary> = {}): ReviewViewUsageSummary {
  return {
    windowDays: 30,
    since: "2026-10-10T00:00:00.000Z",
    until: "2026-11-09T00:00:00.000Z",
    view: { taskCount: 12, totalTokens: 7_663_000, uncachedTokens: 900_000 },
    viewParts: {
      generate: { taskCount: 12, totalTokens: 7_663_000, uncachedTokens: 900_000 },
      autoCompare: { taskCount: 0, totalTokens: 0, uncachedTokens: 0 },
      manualCompare: { taskCount: 0, totalTokens: 0, uncachedTokens: 0 },
    },
    review: { taskCount: 14, totalTokens: 6_014_000, uncachedTokens: 3_000_000 },
    ratio: { total: 7_663_000 / 6_014_000, uncached: 0.3 },
    ...patch,
  };
}

/** The three-way control's buttons, keyed by mode. */
function buttons(html: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const tag of html.match(/<button[^>]*role="radio"[^>]*>/g) ?? []) {
    const mode = tag.match(/data-mode="([^"]+)"/)?.[1];
    if (mode) result[mode] = tag;
  }
  return result;
}

function renderScope(props: Partial<Parameters<typeof ReviewViewScopeCard>[0]> = {}): string {
  return renderToStaticMarkup(createElement(ReviewViewScopeCard, {
    settings: project(),
    self: { projectId: 7 },
    usage: { summary: null, failed: false },
    loadState: "ready",
    loadError: null,
    saving: false,
    feedback: null,
    onChange: () => undefined,
    ...props,
  }));
}

function renderSystem(props: Partial<Parameters<typeof SystemReviewViewCard>[0]> = {}): string {
  return renderToStaticMarkup(createElement(SystemReviewViewCard, {
    settings: system(),
    loadState: "ready",
    loadError: null,
    saving: false,
    feedback: null,
    onChange: () => undefined,
    ...props,
  }));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("review view source text", () => {
  it.each([
    [{ enabled: false, source: { layer: "deployment" } }, "部署变量 REVIEW_VIEW_ENABLED=false"],
    [{ enabled: false, source: { layer: "operator" } }, "运维强制关闭名单 REVIEW_VIEW_DISABLED_PROJECTS"],
    [{ enabled: false, source: { layer: "system", mode: "disabled" } }, "系统设置「关闭」"],
    [{ enabled: true, source: { layer: "system", mode: "default_on" } }, "系统设置「默认开启」"],
    [SYSTEM_DEFAULT_OFF, "系统设置「默认关闭」"],
    [{ enabled: true, source: { layer: "group", groupPath: "org" } }, "群组 org"],
    [{ enabled: true, source: { layer: "project", projectId: 9 } }, "项目 9"],
  ] as const)("%j → %s", (decision, text) => {
    expect(reviewViewSourceText(decision)).toBe(text);
  });

  it("calls the scope on screen 「本 …」", () => {
    expect(reviewViewSourceText({ enabled: true, source: { layer: "group", groupPath: "org" } }, { groupPath: "org" })).toBe("本群组设置");
    expect(reviewViewSourceText({ enabled: true, source: { layer: "group", groupPath: "sample/moved" } }, { groupPath: "sample/moved/team" }))
      .toBe("群组 sample/moved");
    expect(reviewViewSourceText({ enabled: true, source: { layer: "project", projectId: 7 } }, { projectId: 7 })).toBe("本项目设置");
  });

  it("states what is in effect and where it came from", () => {
    expect(reviewViewEffectiveText({ enabled: true, source: { layer: "group", groupPath: "org/team" } }))
      .toBe("当前生效：开启（来自群组 org/team）");
    expect(reviewViewEffectiveText(SYSTEM_DEFAULT_OFF)).toBe("当前生效：关闭（来自系统设置「默认关闭」）");
    expect(reviewViewInheritText({ enabled: true, source: { layer: "group", groupPath: "org" } }))
      .toBe("继承时为开启（来自群组 org）");
  });

  it("explains each lock", () => {
    expect(reviewViewLockText(null)).toBeNull();
    expect(reviewViewLockText("deployment")).toContain("REVIEW_VIEW_ENABLED=false");
    expect(reviewViewLockText("system")).toContain("系统设置为「关闭」");
    expect(reviewViewLockText("operator")).toContain("REVIEW_VIEW_DISABLED_PROJECTS");
    expect(systemReviewViewNoticeText(system())).toBeNull();
    expect(systemReviewViewNoticeText(system({ deploymentEnabled: false }))).toContain("REVIEW_VIEW_ENABLED=false");
  });

  it("says what a save did", () => {
    expect(reviewViewSavedText(project({ effective: { enabled: true, source: { layer: "project", projectId: 7 } } }), { projectId: 7 }))
      .toBe("已保存 · 当前生效：开启（来自本项目设置） · 从下一次 bot review 起生效");
  });

  it("maps the server's refusals to readable text", () => {
    expect(reviewViewErrorMessage(new CodedApiError(403, "x", "forbidden"))).toBe("你没有修改这一层设置的权限");
    expect(reviewViewErrorMessage(new CodedApiError(409, "系统设置已关闭审查视图", "locked_by_system"))).toBe("系统设置已关闭审查视图");
    expect(reviewViewErrorMessage(new CodedApiError(500, "boom"))).toBe("boom");
  });
});

describe("usage figures", () => {
  it("formats ratios as whole percent, one decimal below 10%", () => {
    expect(formatUsageRatio(1.274)).toBe("127%");
    expect(formatUsageRatio(8.97)).toBe("897%");
    expect(formatUsageRatio(0.3)).toBe("30%");
    expect(formatUsageRatio(0.064)).toBe("6.4%");
    expect(formatUsageRatio(0.05)).toBe("5%");
  });

  it("shows no figures for a project whose views never ran in the window", () => {
    expect(reviewViewUsageLines(null)).toBeNull();
    expect(reviewViewUsageLines(usage({
      view: { taskCount: 0, totalTokens: 0, uncachedTokens: 0 },
      ratio: { total: null, uncached: null },
    }))).toBeNull();
  });

  it("lists both ratios and each side's counts", () => {
    expect(reviewViewUsageLines(usage())).toEqual([
      { label: "视图 / review token", value: "127%" },
      { label: "其中不走缓存的部分", value: "30%" },
      { label: "视图", value: "12 次 · 7.66M token（不走缓存 900k）" },
      { label: "review", value: "14 次 · 6.01M token（不走缓存 3M）" },
    ]);
    expect(reviewViewUsageLines(usage({ ratio: { total: null, uncached: null } }))?.[0]?.value).toBe("—");
  });

  it("§20.4 adds the open-on-demand counts, also for a project that spent nothing yet", () => {
    const opens = { generatedViews: 0, neverOpenedViews: 0, neverOpenedTokens: 0, neverOpenedUncachedTokens: 0, waitingViews: 2, notGeneratedViews: 5 };
    const lines = reviewViewUsageLines(usage({
      view: { taskCount: 0, totalTokens: 0, uncachedTokens: 0 },
      ratio: { total: null, uncached: null },
      opens,
    }));
    expect(lines?.at(-1)).toEqual({ label: "打开时生成", value: "等待打开 2 个 · 从未打开、因此未生成 5 个" });
    expect(lines?.[0]?.value).toBe("—");
  });

  it("§20.8 adds the never-opened line once a tracked view was generated", () => {
    const none = { generatedViews: 0, neverOpenedViews: 0, neverOpenedTokens: 0, neverOpenedUncachedTokens: 0 };
    expect(reviewViewUsageLines(usage({ opens: none }))).toHaveLength(4);
    expect(reviewViewUsageLines(usage({
      opens: { generatedViews: 38, neverOpenedViews: 21, neverOpenedTokens: 8_120_000, neverOpenedUncachedTokens: 900_000 },
    }))?.[4]).toEqual({ label: "生成后从未打开（自启用打开记录起）", value: "21 / 38 个视图 · 8.12M token（不走缓存 900k）" });
  });
});

describe("project / group card", () => {
  it("selects the saved mode and shows the effective value with its source", () => {
    const html = renderScope({
      settings: project({
        mode: "inherit",
        effective: { enabled: true, source: { layer: "group", groupPath: "org" } },
        inherited: { enabled: true, source: { layer: "group", groupPath: "org" } },
      }),
    });
    const options = buttons(html);
    expect(Object.keys(options)).toEqual(["inherit", "on", "off"]);
    expect(options.inherit).toContain('aria-checked="true"');
    expect(options.on).toContain('aria-checked="false"');
    expect(options.off).not.toContain("disabled");
    expect(html).toContain("当前生效：开启（来自群组 org）");
    expect(html).not.toContain("继承时为");
    expect(html).toContain(REVIEW_VIEW_SWITCH_HINT);
    expect(html).toContain(REVIEW_VIEW_SCOPE_HINT);
  });

  it("retains the parent even when a project override has the same value", () => {
    const html = renderScope({ settings: project({
      mode: "on",
      effective: { enabled: true, source: { layer: "project", projectId: 7 } },
      inherited: { enabled: true, source: { layer: "group", groupPath: "org" } },
    }) });
    expect(html).toContain("当前生效：开启（来自本项目设置）");
    expect(html).toContain("继承时为开启（来自群组 org）");
  });

  it("keeps the project's 30-day figures, and 「暂无数据」 without views", () => {
    const empty = renderScope({ usage: { summary: usage({ view: { taskCount: 0, totalTokens: 0, uncachedTokens: 0 } }), failed: false } });
    expect(empty).toContain(REVIEW_VIEW_REFERENCE_TEXT);
    expect(empty).toContain(REVIEW_VIEW_NO_DATA_TEXT);
    const full = renderScope({ usage: { summary: usage(), failed: false } });
    expect(full).toContain("127%");
    expect(full).toContain("12 次");
    expect(renderScope({ usage: { summary: null, failed: true } })).toContain("用量暂时读取失败");
  });

  it("has no usage block on a group, and names its own choice 「本群组设置」", () => {
    const html = renderToStaticMarkup(createElement(ReviewViewScopeCard, {
      settings: group({ mode: "on", effective: { enabled: true, source: { layer: "group", groupPath: "org/team" } } }),
      self: { groupPath: "org/team" },
      loadState: "ready",
      loadError: null,
      saving: false,
      feedback: null,
      onChange: () => undefined,
    }));
    expect(html).not.toContain("review-view-usage");
    expect(html).toContain("当前生效：开启（来自本群组设置）");
    expect(buttons(html).on).toContain('aria-checked="true"');
  });

  it.each([
    ["system", { lock: "system" as const, systemMode: "disabled" as const }, "系统设置为「关闭」"],
    ["deployment", { lock: "deployment" as const, deploymentEnabled: false }, "REVIEW_VIEW_ENABLED=false"],
    ["operator", { lock: "operator" as const, operatorDisabled: true }, "REVIEW_VIEW_DISABLED_PROJECTS"],
  ])("disables every option under a %s lock and says why", (_label, patch, text) => {
    const html = renderScope({ settings: project(patch) });
    for (const tag of Object.values(buttons(html))) expect(tag).toContain('disabled=""');
    expect(html).toContain(text);
  });

  it.each([
    ["loading", { loadState: "loading" as const, settings: null }],
    ["failed to load", { loadState: "error" as const, settings: null, loadError: "无法读取审查视图设置" }],
    ["saving", { saving: true }],
  ])("is inert while %s", (_label, props) => {
    for (const tag of Object.values(buttons(renderScope(props)))) expect(tag).toContain('disabled=""');
  });

  it("says when the manager is editing as a system manager", () => {
    expect(renderScope()).not.toContain(REVIEW_VIEW_ADMIN_TEXT);
    const html = renderScope({ settings: project({ actingAsSystemManager: true }) });
    expect(html).toContain(REVIEW_VIEW_ADMIN_TEXT);
    for (const tag of Object.values(buttons(html))) expect(tag).not.toContain("disabled=");
  });

  it("warns when the project's path was not available", () => {
    const unknown = renderScope({ settings: project({ groupPathMissing: true }) });
    expect(unknown).toContain("无法读取所属群组的设置");
    expect(unknown).toContain("生效值未确认");
    expect(unknown).not.toContain("来自系统设置");
    const locked = renderScope({ settings: project({ groupPathMissing: true, lock: "operator",
      effective: { enabled: false, source: { layer: "operator" } },
    }) });
    expect(locked).toContain("运维强制关闭名单");
    for (const tag of Object.values(buttons(locked))) expect(tag).toContain("disabled");
  });
});

describe("system card", () => {
  it("offers 默认开启 / 默认关闭 / 关闭 with its explanation", () => {
    const html = renderSystem({ settings: system({ mode: "default_on", effective: { enabled: true, source: { layer: "system", mode: "default_on" } } }) });
    const options = buttons(html);
    expect(Object.keys(options)).toEqual(["default_on", "default_off", "disabled"]);
    expect(html).toContain(">默认开启<");
    expect(html).toContain(">默认关闭<");
    expect(html).toContain(">关闭<");
    expect(options.default_on).toContain('aria-checked="true"');
    expect(options.disabled).not.toContain("disabled=");
    expect(html).toContain(REVIEW_VIEW_SYSTEM_HINT);
    expect(html).toContain("当前生效：开启（来自系统设置「默认开启」）");
  });

  it("is read-only for a non-manager", () => {
    const html = renderSystem({ settings: system({ readOnly: true }) });
    for (const tag of Object.values(buttons(html))) expect(tag).toContain('disabled=""');
    expect(html).toContain("AGENT_AUTH_MANAGER_USERS");
  });

  it("stays editable under REVIEW_VIEW_ENABLED=false but says the choice waits for it", () => {
    const html = renderSystem({ settings: system({ deploymentEnabled: false, lock: "deployment", effective: { enabled: false, source: { layer: "deployment" } } }) });
    expect(buttons(html).default_on).not.toContain("disabled=");
    expect(html).toContain("恢复后才生效");
  });
});

describe("system manager scope input", () => {
  it("opens a group by its full path", () => {
    expect(parseAdminScopeInput("group", " /org/team/ ", "")).toEqual({ scope: "group", groupPath: "org/team" });
    expect(parseAdminScopeInput("group", "org//team", "")).toHaveProperty("error");
    expect(parseAdminScopeInput("group", "  ", "")).toHaveProperty("error");
  });

  it("opens a project by its id, with an optional path for the group chain", () => {
    expect(parseAdminScopeInput("project", "1002", "")).toEqual({ scope: "project", projectId: "1002" });
    expect(parseAdminScopeInput("project", "1002", "/demo/app/")).toEqual({ scope: "project", projectId: "1002", projectPath: "demo/app" });
    expect(parseAdminScopeInput("project", "demo/app", "")).toEqual({ error: "请输入项目的数字 ID" });
    expect(parseAdminScopeInput("project", "007", "")).toHaveProperty("error");
  });
});

describe("scope card reload", () => {
  it("re-reads after a system save or a re-open, not only when the scope changes", () => {
    const opened = { scope: "project" as const, projectId: "9", projectPath: "secret/app" };
    const before = reviewViewScopeLoadKey({ ...opened, refreshToken: 0 });
    // The system card bumps the token after saving 关闭 → 默认开启, so a card
    // locked by the old system mode reloads and unlocks.
    expect(reviewViewScopeLoadKey({ ...opened, refreshToken: 1 })).not.toBe(before);
    expect(reviewViewScopeLoadKey({ ...opened, refreshToken: 0 })).toBe(before);
    expect(reviewViewScopeLoadKey({ scope: "group", groupPath: "secret", refreshToken: 1 }))
      .not.toBe(reviewViewScopeLoadKey({ scope: "group", groupPath: "secret", refreshToken: 2 }));
    expect(reviewViewScopeLoadKey({ scope: "group", groupPath: "9" })).not.toBe(reviewViewScopeLoadKey({ scope: "project", projectId: "9" }));
  });
});

describe("review view settings API client", () => {
  it("addresses each layer and PUTs only the mode", async () => {
    expect(reviewViewSettingsPath({ kind: "system" })).toBe("/api/system/review-view");
    expect(reviewViewSettingsPath({ kind: "group", groupPath: "org/team" })).toBe("/api/groups/org%2Fteam/review-view");
    expect(reviewViewSettingsPath({ kind: "project", projectId: "7" })).toBe("/api/projects/7/review-view");
    expect(reviewViewSettingsPath({ kind: "project", projectId: "7", projectPath: "group/app" }))
      .toBe("/api/projects/7/review-view?path=group%2Fapp");

    const fetchMock = vi.fn(async () => new Response(JSON.stringify(project({ mode: "on" })), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await saveReviewViewSettings({ kind: "project", projectId: "7", projectPath: "group/app" }, "on");
    expect(fetchMock).toHaveBeenCalledWith("/api/projects/7/review-view?path=group%2Fapp", expect.objectContaining({
      method: "PUT",
      body: JSON.stringify({ mode: "on" }),
    }));
  });

  it("surfaces the server's error code", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ error: "需要该项目的 Developer 及以上权限", code: "forbidden" }), { status: 403 })));
    await expect(fetchReviewViewUsage("7")).rejects.toMatchObject({ status: 403, code: "forbidden" });
  });
});

describe("generation timing (§20.2)", () => {
  const ON = { enabled: true, source: { layer: "project" as const, projectId: 7 } };
  const GROUP_ON_OPEN = { timing: "on_open" as const, source: { layer: "group" as const, groupPath: "org" } };
  const withTiming = (patch: Partial<ProjectReviewViewSettings> = {}) => project({
    effective: ON,
    timing: "inherit",
    systemTiming: "immediate",
    effectiveTiming: GROUP_ON_OPEN,
    inheritedTiming: GROUP_ON_OPEN,
    ...patch,
  });

  it("says what is in effect and what 继承 gives", () => {
    expect(reviewViewTimingEffectiveText(GROUP_ON_OPEN)).toBe("生成时机：打开时生成（来自群组 org）");
    expect(reviewViewTimingEffectiveText(GROUP_ON_OPEN, { groupPath: "org" })).toBe("生成时机：打开时生成（来自本群组设置）");
    expect(reviewViewTimingEffectiveText({ timing: "immediate", source: { layer: "project", projectId: 7 } }, { projectId: 7 }))
      .toBe("生成时机：立即生成（来自本项目设置）");
    expect(reviewViewTimingInheritText({ timing: "on_open", source: { layer: "system" } })).toBe("继承时为打开时生成（来自系统设置）");
  });

  it("is disabled while the view is off or locked, with the reason", () => {
    expect(reviewViewTimingDisabledText(withTiming())).toBeNull();
    expect(reviewViewTimingDisabledText(withTiming({ effective: SYSTEM_DEFAULT_OFF }))).toBe("先开启审查视图，再选择「立即生成」或「打开时生成」。");
    expect(reviewViewTimingDisabledText(withTiming({ lock: "system" }))).toBe("审查视图被锁定为关闭，生成时机也不能修改。");
  });

  it("disables the system default timing under REVIEW_VIEW_ENABLED=false or a system-wide off", () => {
    expect(systemReviewViewTimingDisabledText({ lock: null, mode: "default_on" })).toBeNull();
    expect(systemReviewViewTimingDisabledText({ lock: "deployment", mode: "default_on" }))
      .toBe("部署已用 REVIEW_VIEW_ENABLED=false 关闭审查视图，默认生成时机暂不能修改。");
    expect(systemReviewViewTimingDisabledText({ lock: null, mode: "disabled" })).toBe("系统已关闭审查视图，默认生成时机暂不能修改。");
  });

  it("renders the timing row only for a server that sends it, disabled while off", () => {
    expect(renderScope({ onTimingChange: () => undefined })).not.toContain("review-view-timing");
    const on = renderScope({ settings: withTiming(), onTimingChange: () => undefined });
    expect(on).toContain("生成时机：打开时生成（来自群组 org）");
    expect(on).not.toContain("继承时为打开时生成");
    const override = withTiming({ timing: "on_open", effectiveTiming: { timing: "on_open", source: ON.source } });
    expect(renderScope({ settings: override, onTimingChange: () => undefined })).toContain("继承时为打开时生成（来自群组 org）");
    expect(on).toMatch(/data-testid="review-view-timing"[\s\S]*aria-checked="true"[^>]*data-mode="inherit"(?![^>]*disabled)/);
    const off = renderScope({ settings: withTiming({ effective: SYSTEM_DEFAULT_OFF }), onTimingChange: () => undefined });
    expect(off).toContain("先开启审查视图");
    expect(off).toMatch(/data-mode="on_open" disabled=""/);
  });

  it("keeps the source visible but disables the review, timing and auto-resolve controls for read-only members", () => {
    const view = renderScope({ settings: withTiming({ readOnly: true }), onTimingChange: () => undefined });
    expect(view).toContain("生成时机：打开时生成（来自群组 org）");
    expect(buttons(view).on).toContain('disabled=""');
    expect(buttons(view).immediate).toContain('disabled=""');
    const resolve = renderToStaticMarkup(createElement(ReviewAutoResolveScopeCard, {
      settings: group({ readOnly: true }), self: { groupPath: "org/team" }, loadState: "ready",
      loadError: null, saving: false, feedback: null, onChange: () => undefined,
    }));
    expect(buttons(resolve).on).toContain('disabled=""');
  });

  it("renders the system default for managers, read-only otherwise", () => {
    const manager = renderSystem({ settings: system({ timing: "on_open" }), onTimingChange: () => undefined });
    expect(manager).toContain("默认生成时机");
    expect(manager).not.toMatch(/data-mode="immediate" disabled=""/);
    expect(renderSystem({ settings: system({ timing: "on_open", readOnly: true }), onTimingChange: () => undefined }))
      .toMatch(/data-mode="immediate" disabled=""/);
  });

  it("puts the timing route next to the settings path, keeping the project path", () => {
    expect(reviewViewTimingPath({ kind: "system" })).toBe("/api/system/review-view/timing");
    expect(reviewViewTimingPath({ kind: "group", groupPath: "org/team" })).toBe("/api/groups/org%2Fteam/review-view/timing");
    expect(reviewViewTimingPath({ kind: "project", projectId: "7", projectPath: "org/app" })).toBe("/api/projects/7/review-view/timing?path=org%2Fapp");
  });
});
