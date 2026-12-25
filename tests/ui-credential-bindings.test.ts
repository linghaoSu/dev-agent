import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CodedApiError,
  bindingBasePath,
  bindingErrorMessage,
  createCredentialBinding,
  deleteCredentialBinding,
  fetchCredentialBindingModels,
  fetchCredentialBindings,
  fetchCredentialTargets,
  prioritizeCredentialBinding,
  saveBindingModelMapping,
  updateCredentialBindingModelMapping,
  type CredentialBinding,
  type CredentialView,
} from "../apps/web/src/api.ts";
import {
  CredentialBindingsSection,
  bindingMatchesRunner,
  cancelModelMapping,
  credentialMatchesRunner,
  selectedRunnerBinding,
} from "../apps/web/src/components/CredentialBindingsSection.tsx";
import {
  applyBindingCountChange,
  applyBindingCountChangeToBound,
  boundSummary,
  permissionText,
  rankTargets,
} from "../apps/web/src/components/TargetPicker.tsx";
import { SystemSettingsPage } from "../apps/web/src/views/settings/SystemSettingsPage.tsx";

// React is a dependency of the web workspace only; a root-level import would
// rely on accidental hoisting and fail on a clean install.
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

/** The real page through the real outlet context, so the gate is exercised. */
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
    onOverview: () => undefined,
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

const systemPageSource = readFileSync(
  new URL("../apps/web/src/views/settings/SystemSettingsPage.tsx", import.meta.url),
  "utf8",
);

function binding(overrides: Partial<CredentialBinding> = {}): CredentialBinding {
  return {
    id: "b1",
    credentialId: "c1",
    label: "Alice codex",
    ownerUsername: "alice",
    ownerGitlabUserId: 42,
    agent: "codex",
    method: "apikey",
    verifiedOk: true,
    targetKind: "project",
    targetRef: "7",
    boundByUserId: 42,
    boundAt: "2026-09-01T00:00:00.000Z",
    ...overrides,
  };
}

function credential(overrides: Partial<CredentialView> = {}): CredentialView {
  return {
    id: "c1",
    label: "Alice codex",
    agent: "codex",
    method: "apikey",
    ownerGitlabUserId: 42,
    ownerUsername: "alice",
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("credential binding API client", () => {
  it("encodes a target into the route prefix the server matches on", () => {
    expect(bindingBasePath({ kind: "project", ref: "7" })).toBe("/api/projects/7/credential-bindings");
    // Group paths contain slashes and must land in one path segment, with case
    // preserved: either mistake binds a scope that never resolves.
    expect(bindingBasePath({ kind: "group", ref: "fe/Alpha" })).toBe("/api/groups/fe%2FAlpha/credential-bindings");
    expect(bindingBasePath({ kind: "system" })).toBe("/api/system/credential-bindings");
  });

  it("posts the credential id and runner to the scope URL with the session cookie", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(binding()));
    await createCredentialBinding({ kind: "group", ref: "fe/Alpha" }, "c1", "codex");

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/groups/fe%2FAlpha/credential-bindings",
      expect.objectContaining({
        method: "POST",
        credentials: "same-origin",
        body: JSON.stringify({ credentialId: "c1", runnerAgent: "codex" }),
      }),
    );
  });

  it("prioritizes an existing binding without deleting it", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(binding()));
    await prioritizeCredentialBinding({ kind: "project", ref: "7" }, "b1");
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/projects/7/credential-bindings/b1/priority",
      expect.objectContaining({ method: "PUT", credentials: "same-origin" }),
    );
  });

  it("deletes a binding under the same scope prefix", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
    await deleteCredentialBinding({ kind: "system" }, "b1");

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/system/credential-bindings/b1",
      expect.objectContaining({ method: "DELETE", credentials: "same-origin" }),
    );
  });

  it("reads and saves the model mapping under the selected runner binding", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ models: [{ id: "gpt-5.1" }], fetchedAt: "now" }))
      .mockResolvedValueOnce(Response.json(binding({ modelMapping: { model: "gpt-5.1" } })));

    await fetchCredentialBindingModels({ kind: "project", ref: "7" }, "b/1", true);
    await updateCredentialBindingModelMapping({ kind: "project", ref: "7" }, "b/1", { model: "gpt-5.1" });

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "/api/projects/7/credential-bindings/b%2F1/models?refresh=1",
      { credentials: "same-origin" },
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "/api/projects/7/credential-bindings/b%2F1/model-mapping",
      expect.objectContaining({
        method: "PUT",
        credentials: "same-origin",
        body: JSON.stringify({ models: { model: "gpt-5.1" } }),
      }),
    );
  });

  it("prioritizes an existing binding after completing the mapping selected from the runner", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json(binding({ modelMapping: { model: "gpt-5.1" } })))
      .mockResolvedValueOnce(Response.json(binding({ modelMapping: { model: "gpt-5.1" } })));

    await saveBindingModelMapping({ kind: "project", ref: "7" }, "b1", { model: "gpt-5.1" }, true);

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "/api/projects/7/credential-bindings/b1/model-mapping",
      expect.objectContaining({ method: "PUT" }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "/api/projects/7/credential-bindings/b1/priority",
      expect.objectContaining({ method: "PUT" }),
    );
  });

  it("prevents Escape from closing a mapping dialog while its save is pending", async () => {
    let completeSave!: (response: Response) => void;
    vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { completeSave = resolve; }))
      .mockResolvedValueOnce(Response.json(binding()));
    const onCancel = vi.fn();
    const onSaved = vi.fn();
    const event = { preventDefault: vi.fn() };
    const saving = saveBindingModelMapping({ kind: "project", ref: "7" }, "b1", { model: "gpt-5.1" }, true).then(onSaved);

    cancelModelMapping(event, true, onCancel);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(onCancel).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
    completeSave(Response.json(binding()));
    await saving;
    expect(onSaved).toHaveBeenCalledOnce();
    expect(onCancel).not.toHaveBeenCalled();

    event.preventDefault.mockClear();
    cancelModelMapping(event, false, onCancel);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("captures a mapping input value before React runs the deferred state updater", () => {
    const source = readFileSync(new URL("../apps/web/src/components/CredentialBindingsSection.tsx", import.meta.url), "utf8");
    // React clears currentTarget after dispatch. The browser regression fills
    // this real input; this guard keeps event reads out of its updater.
    expect(source).toContain("const value = event.currentTarget.value;");
    expect(source).toContain("setDraft((current) => ({ ...current, [slot.key]: value }))");
    expect(source).not.toMatch(/setDraft\(\(current\)[^\n]*event\.currentTarget/);
  });

  it("sends an encoded server-side target search", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ targets: [], truncated: false }));
    await fetchCredentialTargets("group", 2, " fe/Alpha ");

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/credential-targets?kind=group&page=2&search=fe%2FAlpha",
      { credentials: "same-origin" },
    );
  });

  it("keeps the server's unbind capability with the binding list", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
      bindings: [binding()],
      canUnbindOthers: true,
    }));
    await expect(fetchCredentialBindings({ kind: "group", ref: "fe/alpha" })).resolves.toEqual({
      bindings: [binding()],
      canUnbindOthers: true,
    });
  });

  it("carries the server code so the caller can branch on the reason", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ error: "已绑定", code: "binding_exists" }, { status: 409 }));
    await expect(createCredentialBinding({ kind: "project", ref: "7" }, "c1")).rejects.toBeInstanceOf(CodedApiError);
  });

  it("rejects an unavailable route lookup instead of treating it as an empty binding list", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
      error: "暂时无法确认凭证所有者权限，请稍后重试", code: "access_check_unavailable",
    }, { status: 503 }));
    await expect(fetchCredentialBindings({ kind: "project", ref: "7" })).rejects.toMatchObject({
      status: 503, code: "access_check_unavailable",
    });
  });
});

describe("binding error messages", () => {
  it("maps every server code to its own wording", () => {
    const cases: Array<[string | undefined, string]> = [
      ["forbidden", "你在该作用域没有 Developer 及以上权限"],
      ["not_binding_owner", "只能解绑自己的绑定"],
      ["not_credential_owner", "只能绑定自己的凭证"],
      ["credential_disabled", "该凭证已失效，请先在「我的凭证」中处理"],
      ["binding_exists", "该凭证已绑定到此作用域"],
      ["binding_not_found", "该记录已不存在，列表已刷新"],
      ["access_check_unavailable", "暂时无法向 GitLab 确认凭证访问权限，请稍后重试"],
      ["oauth_required", "本部署未启用 GitLab OAuth，凭证绑定不可用"],
    ];
    for (const [code, text] of cases) {
      expect(bindingErrorMessage(new CodedApiError(400, "服务端原始文案", code))).toBe(text);
    }
    // An unknown or absent code must not swallow the server's own message.
    expect(bindingErrorMessage(new CodedApiError(500, "服务端原始文案"))).toBe("服务端原始文案");
  });
});

describe("credential bindings section", () => {
  it("does not declare runners unconfigured before the binding lookup completes", () => {
    const html = renderToStaticMarkup(createElement(CredentialBindingsSection, {
      target: { kind: "project", ref: "7" }, targetLabel: "fe/alpha", heading: "当前范围",
    }));
    expect(html).toContain("正在读取凭证路由");
    expect(html).not.toContain("未配置");
    expect(html).not.toContain("还没有可选凭证");
    expect(html).not.toContain("<select");
  });

  it.each(["empty", "previously effective"])("hides an %s snapshot when binding lookup fails", (snapshot) => {
    const html = renderToStaticMarkup(createElement(CredentialBindingsSection, {
      target: { kind: "group", ref: "fe/alpha" }, targetLabel: "fe/alpha", heading: "当前范围",
      initialBindings: snapshot === "empty" ? [] : [binding({ effective: true })],
      initialCredentials: [credential()],
      initialBindingsError: "暂时无法向 GitLab 确认凭证访问权限，请稍后重试",
    }));
    expect(html).toContain("无法确认凭证路由");
    expect(html).toContain("暂时无法向 GitLab 确认凭证访问权限");
    expect(html).toContain('role="alert"');
    expect(html).toContain("重试</button>");
    expect(html).not.toContain("当前生效");
    expect(html).not.toContain("未配置");
    expect(html).not.toContain("还没有可选凭证");
    expect(html).not.toContain("<select");
  });

  it("shows unconfigured runners only after a successful empty lookup", () => {
    const html = renderToStaticMarkup(createElement(CredentialBindingsSection, {
      target: { kind: "project", ref: "7" }, targetLabel: "fe/alpha", heading: "当前范围",
      initialBindings: [], initialCredentials: [],
    }));
    expect(html.match(/未配置/g)).toHaveLength(3);
    expect(html).toContain("还没有可选凭证，请先在「我的凭证」中新建凭证。");
    expect(html.match(/<select/g)).toHaveLength(3);
    for (const runner of ["codex", "claude", "opencode"]) {
      expect(html).toContain(`data-testid="runner-credential-${runner}"`);
    }
    expect(html).not.toContain("无法确认凭证路由");
  });

  it("renders one add selector for each runner and never any secret material", () => {
    const html = renderToStaticMarkup(createElement(CredentialBindingsSection, {
      target: { kind: "project", ref: "7" },
      targetLabel: "fe/alpha",
      heading: "当前范围",
      currentUserId: 42,
      initialBindings: [
        binding({ runnerAgent: "codex" }),
        binding({ id: "hidden", label: "Bob private", ownerGitlabUserId: 7, runnerAgent: "codex" }),
        binding({ id: "b2", credentialId: "c2", label: "Bob claude", ownerUsername: "bob", ownerGitlabUserId: 7, agent: "claude", runnerAgent: "claude", boundByUserId: 7, verifiedOk: false }),
      ],
      initialCredentials: [credential()],
    }));

    expect(html).toContain("Alice codex");
    expect(html).toContain("Bob claude");
    expect(html).not.toContain("Bob private");
    expect(html).toMatch(/<option[^>]*disabled[^>]*value="binding:b2"/);
    expect(html).toContain('data-testid="runner-route-codex"');
    expect(html).toContain('data-testid="runner-route-claude"');
    expect(html).toContain('data-testid="runner-route-opencode"');
    expect(html).not.toContain('data-testid="runner-route-cursor"');
    expect(html.match(/<select/g)).toHaveLength(3);
    for (const runner of ["codex", "claude", "opencode"]) {
      expect(html).toContain(`data-testid="runner-credential-${runner}"`);
    }
    expect(html).toContain("Claude Code");
    expect(html).toContain('class="runner-route-unbind"');
    expect(html).toContain('aria-label="解绑「Alice codex」"');
    for (const secret of ["fingerprint", "verificationCode", "storageDir", "encryptedMaterial"]) {
      expect(html).not.toContain(secret);
    }
    expect(html).toContain('data-testid="unbind-b1"');
    expect(html).not.toContain('data-testid="unbind-b2"');
  });

  it("shows unbind on someone else's project row when the viewer is a Maintainer", () => {
    const html = renderToStaticMarkup(createElement(CredentialBindingsSection, {
      target: { kind: "project", ref: "7" },
      targetLabel: "fe/alpha",
      heading: "凭证绑定",
      currentUserId: 42,
      initialCanUnbindOthers: true,
      initialBindings: [binding(), binding({ id: "b2", credentialId: "c2", label: "Bob claude", ownerUsername: "bob", ownerGitlabUserId: 7, agent: "claude", boundByUserId: 7 })],
      initialCredentials: [credential()],
    }));
    expect(html).toContain('data-testid="unbind-b1"');
    expect(html).toContain('data-testid="unbind-b2"');
  });

  it("shows unbind on someone else's group row when canUnbindOthers is set", () => {
    const html = renderToStaticMarkup(createElement(CredentialBindingsSection, {
      target: { kind: "group", ref: "fe/alpha" },
      targetLabel: "fe/alpha",
      heading: "凭证绑定",
      currentUserId: 42,
      initialCanUnbindOthers: true,
      initialBindings: [binding({ targetKind: "group", targetRef: "fe/alpha" }), binding({ id: "b2", credentialId: "c2", label: "Bob claude", ownerUsername: "bob", ownerGitlabUserId: 7, agent: "claude", boundByUserId: 7, targetKind: "group", targetRef: "fe/alpha" })],
      initialCredentials: [credential()],
    }));
    expect(html).toContain('data-testid="unbind-b1"');
    expect(html).toContain('data-testid="unbind-b2"');
  });

  it("keeps Copilot routes independent and shows the final model mapping", () => {
    const codexCopilot = binding({
      id: "cp-codex",
      credentialId: "cp",
      label: "Work Copilot",
      agent: undefined,
      method: "copilot",
      runnerAgent: "codex",
      modelSlots: [{ key: "model", label: "模型", defaultModel: "gpt-5.1" }],
    });
    const claudeNative = binding({
      id: "native-claude",
      credentialId: "claude-native",
      label: "Claude native",
      agent: "claude",
      runnerAgent: "claude",
    });
    expect(selectedRunnerBinding([codexCopilot, claudeNative], "codex")?.id).toBe("cp-codex");
    expect(selectedRunnerBinding([codexCopilot, claudeNative], "claude")?.id).toBe("native-claude");
    expect(bindingMatchesRunner(codexCopilot, "claude")).toBe(false);
    expect(credentialMatchesRunner(credential({ agent: undefined, method: "copilot" }), "claude")).toBe(true);
    expect(credentialMatchesRunner(credential({ agent: undefined, method: "copilot" }), "opencode")).toBe(false);

    const html = renderToStaticMarkup(createElement(CredentialBindingsSection, {
      target: { kind: "project", ref: "7" },
      targetLabel: "fe/alpha",
      heading: "当前范围",
      currentUserId: 42,
      initialBindings: [codexCopilot, claudeNative],
      initialCredentials: [credential({ id: "cp", label: "Work Copilot", agent: undefined, method: "copilot" })],
    }));
    expect(html).toContain("模型 gpt-5.1");
    expect(html).toContain("模型映射");
    expect(html).toContain("GitHub Copilot");
  });

  it("keeps a binding with a required missing model out of the active route", () => {
    const pending = binding({
      agent: undefined,
      method: "anthropic_messages",
      runnerAgent: "opencode",
      modelSlots: [{ key: "model", label: "模型", defaultModel: "", required: true }],
    });
    expect(selectedRunnerBinding([pending], "opencode")).toBeUndefined();

    const html = renderToStaticMarkup(createElement(CredentialBindingsSection, {
      target: { kind: "project", ref: "7" },
      targetLabel: "fe/alpha",
      heading: "当前范围",
      currentUserId: 42,
      initialBindings: [pending],
      initialCredentials: [],
    }));
    expect(html).toContain("未配置");
    expect(html).toContain("需模型映射");
    expect(html).toContain("模型映射");
  });

  it("uses the server-resolved eligible fallback instead of the newest invalid binding", () => {
    const invalid = binding({ id: "new-invalid", effective: false, boundAt: "2026-09-02T00:00:00.000Z" });
    const fallback = binding({ id: "old-valid", effective: true, boundAt: "2026-09-01T00:00:00.000Z" });
    expect(selectedRunnerBinding([invalid, fallback], "codex")?.id).toBe("old-valid");
  });

  it("does not display a wildcard winner for another runner as this runner's current credential", () => {
    const wildcard = binding({
      id: "legacy-copilot", agent: undefined, method: "copilot", effective: true,
      effectiveForAgents: ["claude"], boundAt: "2026-09-02T00:00:00.000Z",
    });
    const exact = binding({
      id: "exact-codex", runnerAgent: "codex", effective: true,
      effectiveForAgents: ["codex"], boundAt: "2026-09-01T00:00:00.000Z",
    });
    expect(selectedRunnerBinding([wildcard, exact], "codex")?.id).toBe(exact.id);
    expect(selectedRunnerBinding([wildcard, exact], "claude")?.id).toBe(wildcard.id);
    expect(selectedRunnerBinding([wildcard, exact], "opencode")).toBeUndefined();
    expect(selectedRunnerBinding([{ ...wildcard, effectiveForAgents: [] }], "claude")).toBeUndefined();
  });

  it.each([
    ["project", true],
    ["project", false],
    ["group", true],
    ["group", false],
  ] as const)("shows other members' shared fallbacks and quota with promotion limited by role (%s, %s)", (kind, canPromote) => {
    const html = renderToStaticMarkup(createElement(CredentialBindingsSection, {
      target: kind === "project" ? { kind: "project", ref: "7" } : { kind: "group", ref: "example" },
      targetLabel: "example", heading: "凭证", currentUserId: 42,
      initialCanPrioritize: canPromote,
      initialBindings: [binding({ runnerAgent: "codex", effective: true }),
        binding({
          id: "other", ownerGitlabUserId: 99, label: "Bob shared", projectFallback: true, runnerAgent: "codex",
          effective: false, method: "oauth",
          quota: { source: "codex", observedAt: Date.now(), windows: [{ unit: "percent", minutes: 300, remaining: 55 }] },
        })],
      initialCredentials: [],
    }));
    expect(html).toContain("Bob shared");
    expect(html).toContain("5 小时已用 45% · 剩余 55%");
    expect(html).not.toContain("验证并刷新用量");
    expect(html.includes("设为主凭证</button>")).toBe(canPromote);

    const ownFallbackHtml = renderToStaticMarkup(createElement(CredentialBindingsSection, {
      target: kind === "project" ? { kind: "project", ref: "7" } : { kind: "group", ref: "example" },
      targetLabel: "example", heading: "凭证", currentUserId: 42,
      initialCanPrioritize: false,
      initialBindings: [
        binding({ id: "primary", ownerGitlabUserId: 99, label: "Bob main", runnerAgent: "codex", effective: true }),
        binding({ id: "mine", ownerGitlabUserId: 42, label: "My fallback", projectFallback: true, runnerAgent: "codex", effective: false }),
      ],
      initialCredentials: [],
    }));
    expect(ownFallbackHtml).toContain("My fallback");
    expect(ownFallbackHtml).toContain("设为主凭证</button>");
  });

  it("enables rejoining a paused binding owned by the current Developer", () => {
    const html = renderToStaticMarkup(createElement(CredentialBindingsSection, {
      target: { kind: "project", ref: "7" }, targetLabel: "example", heading: "凭证", currentUserId: 42,
      initialBindings: [binding({ runnerAgent: "codex", primary: false, effective: false })],
      initialCredentials: [credential()],
    }));
    expect(html).toContain('<option value="resume:b1">重新加入');
    expect(html).not.toContain("设为主凭证</button>");
  });

  it("offers a project contribution without switching another owner's primary", () => {
    const html = renderToStaticMarkup(createElement(CredentialBindingsSection, {
      target: { kind: "project", ref: "7" }, targetLabel: "example", heading: "凭证", currentUserId: 42,
      initialBindings: [binding({ runnerAgent: "codex", effective: true, ownerGitlabUserId: 99 })],
      initialCredentials: [credential({ id: "new", label: "My Codex", agent: "codex" })],
    }));
    expect(html).toContain("Codex 添加凭证");
    expect(html).toContain("My Codex · 我的未绑定凭证 · API Key");
  });

  it("shows existing bindings and compatible unbound credentials in the runner selector", () => {
    const html = renderToStaticMarkup(createElement(CredentialBindingsSection, {
      target: { kind: "project", ref: "7" },
      targetLabel: "fe/alpha",
      heading: "当前范围",
      currentUserId: 42,
      initialBindings: [binding({ runnerAgent: "codex" })],
      initialCredentials: [
        credential(),
        credential({ id: "c9", label: "Second Codex", agent: "codex" }),
        credential({ id: "c10", label: "Dead", disabledReason: "owner_blocked" }),
      ],
    }));
    expect(html).toContain("Alice codex · 我 · API Key");
    expect(html).toContain("Second Codex · 我的未绑定凭证 · API Key");
    expect(html).not.toContain("Dead");
  });

  it("renders one unnumbered primary and ordered promotion controls on system scope", () => {
    const html = renderToStaticMarkup(createElement(CredentialBindingsSection, {
      target: { kind: "system" }, targetLabel: "system", heading: "凭证", currentUserId: 42,
      routeRequest: { agent: "codex" },
      initialBindings: [
        binding({ id: "a", label: "Primary", runnerAgent: "codex", primary: true, fallbackIds: ["c", "b"], targetKind: "system", targetRef: undefined }),
        binding({ id: "b", label: "Second", runnerAgent: "codex", primary: false, targetKind: "system", targetRef: undefined }),
        binding({ id: "c", label: "First", runnerAgent: "codex", primary: false, targetKind: "system", targetRef: undefined }),
      ], initialCredentials: [credential({ method: "oauth", quota: {
        source: "codex", observedAt: Date.now(), windows: [{ unit: "percent", minutes: 300, remaining: 63 }],
      } })],
    }));
    expect(html).toContain("5 小时已用 37% · 剩余 63%");
    expect(html).toContain("验证并刷新用量");
    expect(html).toContain("下个任务预计使用");
    expect(html.indexOf("＋ 添加兜底凭证")).toBeGreaterThan(html.indexOf("Second"));
    expect(html).toContain('class="credential-main">主凭证');
    expect(html.indexOf("First")).toBeLessThan(html.indexOf("Second"));
    expect(html.match(/设为主要<\/button>/g)).toHaveLength(2);
    expect(html).toContain("上移");
    expect(html).toContain("下移");
  });

  it("keeps a lone disabled binding removable", () => {
    const html = renderToStaticMarkup(createElement(CredentialBindingsSection, {
      target: { kind: "project", ref: "7" },
      targetLabel: "fe/alpha",
      heading: "当前范围",
      currentUserId: 42,
      initialBindings: [binding({ runnerAgent: "codex", disabledReason: "owner_blocked" })],
      initialCredentials: [],
    }));
    expect(html).toContain("已绑定 1 份凭证");
    expect(html).toContain("移除");
  });

  it("renders load distribution selector, plan-weighted shares, reserve badge, and inherited parent-group fallbacks", () => {
    const now = Date.now();
    const html = renderToStaticMarkup(createElement(CredentialBindingsSection, {
      target: { kind: "project", ref: "7" },
      targetLabel: "fe/alpha/web",
      heading: "凭证",
      currentUserId: 42,
      initialCanPrioritize: true,
      initialDistributionModes: { codex: "weighted_quota" },
      initialBindings: [
        binding({
          id: "b-plus",
          label: "Plus",
          runnerAgent: "codex",
          method: "oauth",
          primary: true,
          effective: true,
          reserveQuotaPercent: 20,
          quotaState: "ok",
          quota: { source: "codex", planType: "plus", observedAt: now, windows: [{ unit: "percent", minutes: 300, remaining: 80, resetsAt: now + 3600_000 }] },
        }),
        binding({
          id: "b-pro",
          label: "Pro",
          ownerGitlabUserId: 99,
          ownerUsername: "bob",
          runnerAgent: "codex",
          method: "oauth",
          projectFallback: true,
          effective: false,
          quotaState: "ok",
          quota: { source: "codex", planType: "pro", observedAt: now, windows: [{ unit: "percent", minutes: 300, remaining: 60, resetsAt: now + 3600_000 }] },
        }),
      ],
      initialInheritedFallbacks: {
        codex: [{
          source: "group",
          layerRef: "fe/alpha",
          activeFallback: false,
          availableCount: 1,
          totalCount: 1,
          items: [{ id: "g1", label: "GroupPool", ownerUsername: "carol", method: "oauth", quotaState: "ok" }],
        }],
      },
      initialCredentials: [],
    }));
    expect(html).toContain('data-testid="runner-distribution-codex"');
    expect(html).toContain("按剩余额度加权");
    expect(html).toContain("Pro (20x)");
    expect(html).toContain("5h 保底 20%");
    expect(html).toContain("预计占比 95%");
    expect(html).toContain("预计占比 5%");
    expect(html).toContain("上级兜底");
    expect(html).toContain("群组 fe/alpha");
    expect(html).toContain("GroupPool");
  });

  it("declares every hook before the oauthMissing early return", () => {
    // oauth_required flips `oauthMissing` on the SECOND render; a hook declared
    // after that early return changes the hook count and React throws
    // "Rendered fewer hooks than expected" (!123 review). The component body
    // must therefore contain no hook call after the `if (oauthMissing)` line.
    const source = readFileSync(new URL("../apps/web/src/components/CredentialBindingsSection.tsx", import.meta.url), "utf8");
    const body = source.slice(source.indexOf("export function CredentialBindingsSection"), source.indexOf("function ModelMappingDialog"));
    const earlyReturn = body.indexOf("if (oauthMissing) {");
    expect(earlyReturn).toBeGreaterThan(0);
    const afterReturn = body.slice(earlyReturn);
    expect(afterReturn).not.toMatch(/\buse(State|Ref|Effect|Callback|Memo)\(/);
  });

  it("does not render the removed phase, shadow or legacy copy", () => {
    const html = renderToStaticMarkup(createElement(CredentialBindingsSection, {
      target: { kind: "system" },
      targetLabel: "system",
      heading: "部署级路由",
    }));
    expect(html).not.toMatch(/阶段 2|shadow|legacy/i);
  });
});

describe("target permission label", () => {
  it("names a project level and states the enforced floor for a group", () => {
    expect(permissionText({ kind: "project", ref: "7", label: "fe/alpha", accessLevel: 40, bindingCount: 0 })).toBe("Maintainer");
    expect(permissionText({ kind: "project", ref: "8", label: "fe/beta", accessLevel: 50, bindingCount: 0 })).toBe("Owner");
    expect(permissionText({ kind: "project", ref: "9", label: "fe/gamma", accessLevel: 30, bindingCount: 0 })).toBe("Developer");
    // GET /groups reports no exact membership level, but the server applies the
    // same Developer floor before returning the row.
    expect(permissionText({ kind: "group", ref: "fe/alpha", label: "fe/alpha", bindingCount: 0 })).toBe("Developer 及以上");
  });
});

describe("target autocomplete ranking", () => {
  const items = [
    { kind: "group" as const, ref: "tools/demo/sample-mirror", label: "tools/demo/sample-mirror", bindingCount: 0 },
    { kind: "group" as const, ref: "demo/platform", label: "demo/platform", bindingCount: 0 },
    { kind: "group" as const, ref: "demo/sample-infra", label: "demo/sample-infra", bindingCount: 0 },
    { kind: "group" as const, ref: "ops", label: "ops", bindingCount: 0 },
  ];

  it("puts prefix matches first, then earliest match, case-insensitively", () => {
    expect(rankTargets(items, " DEMO/sample ").map((item) => item.ref)).toEqual(["demo/sample-infra", "tools/demo/sample-mirror"]);
    expect(rankTargets(items, "").map((item) => item.ref)).toEqual(items.map((item) => item.ref));
    expect(rankTargets(items, "zzz")).toEqual([]);
  });

  it("summarises bound scopes from the dedicated endpoint and flags a degraded read", () => {
    const bound = { kind: "group" as const, ref: "g", label: "g", bindingCount: 2 };
    expect(boundSummary(null)).toBe("加载中…");
    expect(boundSummary(null, "读不到")).toBe("读取失败");
    expect(boundSummary({ targets: [], degraded: false })).toBe("暂无");
    expect(boundSummary({ targets: [], degraded: true })).toBe("暂无（可能不完整）");
    expect(boundSummary({ targets: [bound], degraded: false })).toBe("1 个范围已绑定");
    expect(boundSummary({ targets: [bound, items[0]], degraded: true })).toBe("2 个范围已绑定（可能不完整）");
  });

  it("adds, updates and drops rows in the bound list as bindings change", () => {
    const project = { kind: "project" as const, ref: "7", label: "fe/alpha", bindingCount: 0 };
    const start = { targets: [{ ...items[1], bindingCount: 1 }], degraded: false };
    // A scope that reaches zero leaves the list: the fold lists bound scopes.
    expect(
      applyBindingCountChangeToBound(start, { target: { kind: "group", ref: "demo/platform" }, delta: -1, seq: 1 })?.targets,
    ).toEqual([]);
    expect(
      applyBindingCountChangeToBound(start, { target: { kind: "group", ref: "demo/platform" }, delta: 1, seq: 2 })?.targets[0]?.bindingCount,
    ).toBe(2);
    // A first binding needs the label, which only the picker's selection has.
    expect(
      applyBindingCountChangeToBound(start, { target: { kind: "project", ref: "7" }, delta: 1, seq: 3 }, project)?.targets,
    ).toEqual([{ ...items[1], bindingCount: 1 }, { ...project, bindingCount: 1 }]);
    expect(
      applyBindingCountChangeToBound(start, { target: { kind: "project", ref: "7" }, delta: 1, seq: 4 }),
    ).toBe(start);
    // Unbinding a scope the list never carried, and the system scope, are no-ops.
    expect(
      applyBindingCountChangeToBound(start, { target: { kind: "project", ref: "7" }, delta: -1, seq: 5 }, project),
    ).toBe(start);
    expect(applyBindingCountChangeToBound(start, { target: { kind: "system" }, delta: 1, seq: 6 })).toBe(start);
    expect(applyBindingCountChangeToBound(null, { target: { kind: "project", ref: "7" }, delta: 1, seq: 7 }, project)).toBe(null);
  });

  it("follows bind/unbind events into the cached counts without refetching", () => {
    const cache = { group: { items: [{ ...items[1], bindingCount: 1 }, items[2]], truncated: false } };
    const bound = applyBindingCountChange(cache, { target: { kind: "group", ref: "demo/sample-infra" }, delta: 1, seq: 1 });
    expect(bound.group?.items.map((item) => item.bindingCount)).toEqual([1, 1]);
    const unbound = applyBindingCountChange(bound, { target: { kind: "group", ref: "demo/platform" }, delta: -1, seq: 2 });
    expect(unbound.group?.items.map((item) => item.bindingCount)).toEqual([0, 1]);
    // Never below zero, and kinds not yet fetched are left for the fetch itself.
    expect(applyBindingCountChange(unbound, { target: { kind: "group", ref: "demo/platform" }, delta: -1, seq: 3 }).group?.items[0]?.bindingCount).toBe(0);
    expect(applyBindingCountChange(cache, { target: { kind: "project", ref: "7" }, delta: 1, seq: 4 })).toBe(cache);
    expect(applyBindingCountChange(cache, { target: { kind: "system" }, delta: 1, seq: 5 })).toBe(cache);
  });

  it("remounts the scope picker with fresh counts after leaving a project and lets the list overflow its card", () => {
    const page = readFileSync(new URL("../apps/web/src/views/settings/ProjectManagement.tsx", import.meta.url), "utf8");
    const bindings = readFileSync(new URL("../apps/web/src/components/CredentialBindingsSection.tsx", import.meta.url), "utf8");
    const css = readFileSync(new URL("../apps/web/src/styles.css", import.meta.url), "utf8");
    const picker = readFileSync(new URL("../apps/web/src/components/TargetPicker.tsx", import.meta.url), "utf8");
    expect(page).toContain("<TargetPicker value={null}");
    expect(page).toContain("navigate(scopeSettingsLink(item,");
    expect(picker).toContain("void fetchBoundCredentialTargets()");
    expect(picker).toContain("void fetchCredentialTargets(fetching, 1)");
    expect(page).not.toContain("canUnbindOthers");
    expect(bindings).toContain("onBindingsChanged?.(target, 1)");
    expect(bindings).toContain("onBindingsChanged?.(target, -1)");
    expect(bindings).toContain("list.value.canUnbindOthers");
    // The suggestion list is absolutely positioned; the hosting card must not clip it.
    expect(css).toMatch(/\.settings-card:has\(> \.target-picker\) \{\s*overflow: visible;/);
  });

  it("renders a combobox with a suggestion list instead of a select", () => {
    const source = readFileSync(new URL("../apps/web/src/components/TargetPicker.tsx", import.meta.url), "utf8");
    expect(source).toContain('role="combobox"');
    expect(source).toContain('role="listbox"');
    expect(source).not.toContain("<select");
    // mousedown, not click: the input blurs first and would close the list.
    expect(source).toContain("onMouseDown=");
    expect(source).toContain("onScroll=");
    expect(source).toContain("LOAD_MORE_THRESHOLD_PX");
    expect(source).toContain("fetchCredentialTargets(fetching, 1, search)");
    expect(source).toContain("fetchCredentialTargets(fetching, nextPage, fetchingSearch)");
    expect(source).toContain("已加载部分结果，向下滚动加载更多。");
    expect(source).toContain("没有你拥有 Developer 及以上权限的");
    // The bound-scopes fold must not be rebuilt from the paged cache: a scope
    // bound on a later page read as "nothing bound here" (#85).
    expect(source).toContain("fetchBoundCredentialTargets()");
    expect(source).not.toContain("（仅已加载部分）");
    // A search box that reads as static text is the other half of #85.
    expect(source).toContain("target-search-icon");
    expect(source).toContain("搜索${kind === \"project\" ? \"项目\" : \" group \"}路径");
    expect(source).toContain("SEARCH_DELAY_MS");
    expect(source).toContain('data-testid="target-load-more"');
    expect(source).toContain("加载更多");
  });
});

describe("system settings page gating", () => {
  it("keeps runner status visible and gates deployment routing to managers", () => {
    expect(systemPageSource).toContain("Runner 凭证路由");
    expect(systemPageSource).toContain("canManage");
    expect(systemPageSource).toContain("<RunnerSection");
    expect(systemPageSource).not.toContain("<AuthSourcesSection");
    expect(systemPageSource).toContain("onChanged={reloadAfterSettingsChange}");
    expect(systemPageSource).toContain("onChanged={onChanged}");
  });

  it("renders runner status but not the manager-only routing panel for a non-manager", () => {
    const html = renderSystemPage({ canManageAgentAuth: false });
    expect(html).toContain("Runner 状态");
    expect(html).not.toContain("<h3>Runner 凭证路由</h3>");
    expect(html).not.toContain("全部凭证");
    expect(html).not.toContain("system-registry");
    expect(html).not.toContain("system-workers");
  });

  it("renders both the credentials destination and section for a manager", () => {
    const html = renderSystemPage({ canManageAgentAuth: true });
    expect(html).toContain('aria-controls="system-registry"');
    expect(html).toContain("<h3>全部凭证</h3>");
  });

  it.each([false, true])("gates the skill destination and editor together for manager=%s", (canManageAgentAuth) => {
    const disabled = renderSystemPage({ canManageAgentAuth, skillRegistryEnabled: false });
    expect(disabled).not.toContain("system-skills");
    expect(disabled).not.toContain('id="skill-binding"');
    const enabled = renderSystemPage({ canManageAgentAuth, skillRegistryEnabled: true });
    expect(enabled).toContain('aria-controls="system-skills"');
    expect(enabled).toContain('id="system-skills"');
    expect(enabled).toContain('id="skill-binding"');
  });
});
