import { CodingAgentAddons } from "../apps/web/src/coding-agent-addons.ts";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ApiError,
  CodedApiError,
  createCredential,
  deleteCredential,
  verifyCredential,
  type CredentialView,
} from "../apps/web/src/api.ts";
import {
  AGENT_LABEL,
  CopilotDeviceDialog,
  CredentialDialog,
  CredentialRow,
  METHOD_LABEL,
  MyCredentialsSection,
  SESSION_EXPIRED_TEXT,
  catalogTestSuccessText,
  copilotFlowErrorMessage,
  credentialDialogCanClose,
  credentialDialogInitialState,
  credentialDialogReset,
  credentialLabelError,
  credentialStatus,
  credentialValueError,
  createErrorMessage,
  deleteErrorMessage,
  dialogKindOf,
  disabledReasonText,
  interactiveCreateBlockReason,
  groupCredentials,
  interactiveLoginBlockReason,
  interactiveLoginErrorMessage,
  isSessionExpired,
  listErrorMessage,
  verifyBlockReason,
  withDialogKind,
  verifyErrorMessage,
  withProbeDetail,
  withVerifying,
  withoutProbeDetail,
  withoutVerifying,
} from "../apps/web/src/components/credentials/MyCredentialsSection.tsx";
import { attachedElsewhere, InteractiveLoginDialog } from "../apps/web/src/components/credentials/InteractiveLoginDialog.tsx";

const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props: Record<string, unknown>) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};

const componentSource = readFileSync(
  new URL("../apps/web/src/components/credentials/MyCredentialsSection.tsx", import.meta.url),
  "utf8",
);
const apiSource = readFileSync(new URL("../apps/web/src/api.ts", import.meta.url), "utf8");
const loginDialogSource = readFileSync(
  new URL("../apps/web/src/components/credentials/InteractiveLoginDialog.tsx", import.meta.url),
  "utf8",
);
const personalPageSource = readFileSync(
  new URL("../apps/web/src/views/settings/PersonalSettingsPage.tsx", import.meta.url),
  "utf8",
);
const appSource = readFileSync(new URL("../apps/web/src/App.tsx", import.meta.url), "utf8");
const serverSource = readFileSync(new URL("../apps/server/src/http/credentials.ts", import.meta.url), "utf8");

function row(overrides: Partial<CredentialView> = {}): CredentialView {
  return {
    id: "c1",
    agent: "codex",
    method: "apikey",
    label: "my-key",
    ownerGitlabUserId: 7,
    ownerUsername: "alice",
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("CredentialView shape", () => {
  it("mirrors the server projection and carries no secret-bearing field", () => {
    // The web app cannot import from apps/server, so the two definitions are
    // kept in step by asserting against the server's own source text.
    const outbound = serverSource.slice(serverSource.indexOf("export interface CredentialView"));
    for (const key of [
      "id",
      "agent",
      "method",
      "label",
      "ownerGitlabUserId",
      "ownerUsername",
      "verifiedOk",
      "verifiedAt",
      "verificationText",
      "disabledReason",
      "readOnlyMigrated",
      "copilotPending",
      "copilotPendingExpired",
      "createdAt",
      "updatedAt",
      "bindingCount",
    ]) {
      expect(outbound).toContain(`${key}`);
      expect(apiSource).toContain(`  ${key}`);
    }
    const clientView = apiSource.slice(
      apiSource.indexOf("export interface CredentialView"),
      apiSource.indexOf("export class CodedApiError"),
    );
    for (const forbidden of ["storageDir", "fingerprint", "verificationCode", "encryptedMaterial", "detail"]) {
      expect(clientView).not.toContain(forbidden);
    }
  });
});

describe("credentialLabelError", () => {
  it("trims before validating, matching parseCreateBody", () => {
    expect(credentialLabelError("", [])).toBe("请填写名称");
    expect(credentialLabelError("a".repeat(33), [])).toContain("1-32");
    expect(credentialLabelError("a b", [])).toContain("1-32");
    expect(credentialLabelError("名称", [])).toContain("1-32");
    expect(credentialLabelError("my-key_1", [])).toBeNull();
    // Leading/trailing space is what the server trims, so the console must not
    // reject a name the server would happily accept.
    expect(credentialLabelError(" abc ", [])).toBeNull();
  });

  it("rejects a duplicate on the trimmed value", () => {
    expect(credentialLabelError("abc", ["abc"])).toBe("该名称已被占用");
    expect(credentialLabelError(" abc ", ["abc"])).toBe("该名称已被占用");
    expect(credentialLabelError("abc", [" abc "])).toBe("该名称已被占用");
    expect(credentialLabelError("abd", ["abc"])).toBeNull();
  });

  it("rejects the migration-reserved labels with the server's wording", () => {
    for (const label of ["migrated-codex", "migrated-claude", "migrated-opencode", "migrated-copilot"]) {
      expect(credentialLabelError(label, [])).toBe("该名称为系统迁移保留，请换一个");
    }
    expect(credentialLabelError("migrated-other", [])).toBeNull();
  });
});

describe("credential row layout", () => {
  it("gives the verify notice and the probe detail separate grid rows", () => {
    const css = readFileSync(new URL("../apps/web/src/styles.css", import.meta.url), "utf8");
    // 验证 writes rowNotice AND probeDetail together; two children in one named
    // area would stack and hide the notice under the <pre>.
    expect(css).toMatch(/\.credential-list \.cred-row \{\s*grid-template-areas: "main state binding acts" "note note note note" "detail detail detail detail"/);
    expect(css).toMatch(/"main main" "state binding" "acts acts" "note note" "detail detail"/);
    expect(css).toMatch(/\.cred-row > \.cred-note \{\s*grid-area: note;/);
    expect(css).toMatch(/\.cred-row > \.cred-detail \{\s*grid-area: detail;/);
  });

  /**
   * Grid `row-gap` also separates empty explicit tracks, so a row with neither
   * note nor detail still carried two gaps and sat 12px lower than it looked
   * (!123 review). The spacing belongs on the optional children instead.
   */
  it("spaces note and detail with margins rather than a row-gap that empty rows would keep", () => {
    const css = readFileSync(new URL("../apps/web/src/styles.css", import.meta.url), "utf8");
    const layouts = [...css.matchAll(/\.credential-list \.cred-row \{([^}]+)\}/g)];
    expect(layouts.length).toBeGreaterThanOrEqual(2);
    for (const [, layout] of layouts) expect(layout).not.toMatch(/^\s*row-gap:/m);
    expect(css).toMatch(/\.cred-row > \.cred-note \{\s*grid-area: note;\s*margin: 6px 0 0;/);
    expect(css).toMatch(/\.cred-row > \.cred-detail \{\s*grid-area: detail;\s*margin: 6px 0 0;/);
  });
});

describe("special flows as 新建凭证 kinds", () => {
  it("maps the third 类型 button onto oauth + interactive and clears pasted material", () => {
    const start = { ...credentialDialogInitialState(), value: "sk-pasted" };
    const interactive = withDialogKind(start, "interactive");
    expect(interactive).toMatchObject({ method: "oauth", source: "interactive", value: "" });
    expect(dialogKindOf(interactive)).toBe("interactive");
    const back = withDialogKind(interactive, "oauth");
    expect(back).toMatchObject({ method: "oauth", source: "pasted" });
    expect(dialogKindOf(back)).toBe("oauth");
    expect(dialogKindOf(withDialogKind(back, "apikey"))).toBe("apikey");
    const copilot = withDialogKind({ ...back, value: "secret" }, "copilot");
    expect(copilot).toMatchObject({ source: "copilot", value: "" });
    expect(dialogKindOf(copilot)).toBe("copilot");
  });

  it("clears Provider secrets and probe state when returning to a native source", () => {
    const custom = {
      ...credentialDialogInitialState(),
      source: "custom" as const,
      value: "provider-secret",
      baseUrl: "https://provider.example/v1",
      providerTest: { state: "ok" as const, text: "已读取 3 个模型" },
      error: "旧错误",
    };

    for (const kind of ["apikey", "oauth", "interactive", "copilot"] as const) {
      expect(withDialogKind(custom, kind)).toMatchObject({
        value: "",
        baseUrl: "",
        providerTest: undefined,
        error: null,
      });
    }
  });

  it("blocks interactive creation for Claude and falls back to pasting when the agent switches", () => {
    expect(interactiveCreateBlockReason("claude")).toContain("登录产物 JSON");
    expect(interactiveCreateBlockReason("codex")).toBeUndefined();
    expect(interactiveCreateBlockReason("opencode")).toBeUndefined();
    const source = readFileSync(new URL("../apps/web/src/components/credentials/MyCredentialsSection.tsx", import.meta.url), "utf8");
    const html = renderToStaticMarkup(createElement(CredentialDialog, {
      existingLabels: [], state: { ...credentialDialogInitialState(), agent: "claude" },
      onChange() {}, onClose() {}, onSubmit() {},
    }));
    expect(html).toMatch(/<button[^>]+data-testid="cred-kind-interactive"[^>]+disabled/);
    expect(source).not.toContain('source: interactiveCreateBlockReason(source) ? "pasted" : state.source');
  });

  it("does not require pasted content for an interactive row", () => {
    expect(credentialValueError("oauth", "", "interactive")).toBeNull();
    expect(credentialValueError("oauth", "", "pasted")).toBe("凭证内容不能为空");
  });

  it("submits source=interactive and starts the login container right after creating", () => {
    const source = readFileSync(new URL("../apps/web/src/components/credentials/MyCredentialsSection.tsx", import.meta.url), "utf8");
    expect(source).toContain('data-testid="cred-kind-interactive"');
    expect(source).toContain('{ source: "interactive" as const }');
    expect(source).toContain('if (state.source === "interactive") await runInteractiveLogin(created);');
    expect(source).toContain("保存并登录");
  });
});

describe("credentialValueError", () => {
  it("rejects an API key the server's assertBareSecret would reject", () => {
    // These all reach the server, throw inside create's try-block and come back
    // as a flat 500「凭证写入失败，请稍后重试」that never names the real cause.
    expect(credentialValueError("apikey", "   ")).not.toBeNull();
    for (const bad of ["sk-x y", '"sk-x"', "sk-x\\y", "sk-x\u0001"]) {
      // A *trailing* newline is not here on purpose: submit sends the trimmed
      // value, so "sk-x \n" reaches the server as a clean token.
      const message = credentialValueError("apikey", bad);
      expect(message).not.toBeNull();
      expect(message).toMatch(/空格|引号|换行/);
    }
    // Surrounding whitespace alone is fine — the submit path trims it, as the
    // server does, so the user is not blocked on an invisible character.
    expect(credentialValueError("apikey", " sk-x ")).toBeNull();
    expect(credentialValueError("apikey", "sk-x")).toBeNull();
  });

  it("requires a JSON object for the oauth form", () => {
    expect(credentialValueError("oauth", "{")).toBe("内容不是合法 JSON");
    expect(credentialValueError("oauth", "[]")).toBe("内容必须是 JSON 对象");
    expect(credentialValueError("oauth", "null")).not.toBeNull();
    expect(credentialValueError("oauth", '"str"')).toBe("内容必须是 JSON 对象");
    expect(credentialValueError("oauth", '{"a":1}')).toBeNull();
  });
});

describe("credentialStatus", () => {
  it("orders the four states so a disabled row never reads as usable", () => {
    expect(credentialStatus(row({ disabledReason: "manual", verifiedOk: true }))).toEqual({
      tone: "off",
      text: "已手动禁用",
    });
    expect(credentialStatus(row())).toEqual({ tone: "unset", text: "未验证" });
    expect(credentialStatus(row({ verifiedOk: true }))).toEqual({ tone: "ok", text: "已验证可用" });
    expect(credentialStatus(row({ verifiedOk: false, verificationText: "密钥无效" }))).toEqual({
      tone: "warn",
      text: "密钥无效",
    });
    // A historical code the server could not resolve still gets a sentence.
    expect(credentialStatus(row({ verifiedOk: false })).text).toBe("上次验证未通过");
  });
});

describe("disabledReasonText", () => {
  it("explains incompatible addon sign-in without offering to overwrite a JSON import", () => {
    const state = credentialStatus(row({ verifiedOk: true, disabledReason: "addon_login_changed",
      disabledReasonText: "登录方式已变更，请重新授权" }));
    expect(state).toEqual({ tone: "off", text: "登录方式已变更，请重新授权" });
    expect(interactiveLoginBlockReason(row({ method: "oauth", interactiveLoginBlocked: true }))).toContain("新建凭证");
  });
  it("names the known reasons and keeps an unknown one visible", () => {
    expect(disabledReasonText("migration_owner_missing")).toBe("迁移时未找到归属用户");
    expect(disabledReasonText("owner_blocked")).toBe("归属用户已被封禁");
    expect(disabledReasonText("owner_deleted")).toBe("归属用户已注销");
    expect(disabledReasonText("manual")).toBe("已手动禁用");
    expect(disabledReasonText("weird")).toContain("weird");
  });
});

describe("verifyErrorMessage", () => {
  it("never reports a refusal or an unavailable runner as a failed verdict", () => {
    const cases = [
      new CodedApiError(503, "x", "runner_unavailable"),
      new CodedApiError(409, "x", "credential_disabled"),
      new CodedApiError(409, "x", "credential_not_verifiable"),
    ];
    for (const error of cases) {
      const text = verifyErrorMessage(error);
      expect(text).not.toContain("验证未通过");
      expect(text).not.toContain("验证失败");
    }
    expect(verifyErrorMessage(cases[0])).toContain("凭证状态未改变");
    expect(verifyErrorMessage(new CodedApiError(404, "x"))).toContain("已不存在");
    expect(verifyErrorMessage(new Error("boom"))).toBe("boom");
  });
});

describe("api client", () => {
  it("posts the frozen create body with a lowercase apikey method", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(row()), { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    await createCredential({ agent: "codex", method: "apikey", label: "k", value: "sk-x" });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/credentials");
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("same-origin");
    expect(JSON.parse(String(init.body))).toEqual({ agent: "codex", method: "apikey", label: "k", value: "sk-x" });
  });

  it("lifts the server code onto the error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "名称重复", code: "invalid_label" }), { status: 400 })),
    );
    await expect(createCredential({ agent: "codex", method: "apikey", label: "k", value: "v" })).rejects.toMatchObject({
      status: 400,
      code: "invalid_label",
      message: "名称重复",
    });
  });

  it("resolves a 204 delete without parsing a body, and codes a 503 verify", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })));
    await expect(deleteCredential("c1")).resolves.toBeUndefined();

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "无 Runner", code: "runner_unavailable" }), { status: 503 })),
    );
    await expect(verifyCredential("c1")).rejects.toMatchObject({ code: "runner_unavailable", status: 503 });
  });
});

describe("dialog state hygiene", () => {
  it("resets the secret on every close path", () => {
    const dirty = {
      agent: "claude" as const,
      method: "apikey" as const,
      source: "pasted" as const,
      label: "x",
      value: "sk-secret",
      submitting: true,
      error: "boom",
    };
    expect(credentialDialogReset(dirty).value).toBe("");
    expect(credentialDialogInitialState().value).toBe("");
    expect(JSON.stringify(credentialDialogReset(dirty))).not.toContain("sk-secret");
    expect(JSON.stringify(credentialDialogReset(dirty))).not.toContain("boom");
  });

  it("routes every close through the reset helper, not an inline object", () => {
    // An inline `setDialog({...state, value: something})` on a close path would
    // leave the plaintext in state with no test noticing.
    expect(componentSource).toContain("setDialog(credentialDialogReset)");
    expect(componentSource).not.toMatch(/setDialog\(\{[^}]*value:\s*[^"']/);
  });

  it("locks every edit and close control while a credential is being saved", () => {
    const state = {
      ...credentialDialogInitialState(),
      source: "custom" as const,
      label: "provider",
      baseUrl: "https://api.example.com/v1",
      value: "sk-secret",
      submitting: true,
    };
    expect(credentialDialogCanClose(state)).toBe(false);
    expect(credentialDialogCanClose({ submitting: false })).toBe(true);
    const html = renderToStaticMarkup(createElement(CredentialDialog, {
      existingLabels: [],
      state,
      onChange() {},
      onClose() {},
      onSubmit() {},
    }));
    const controls = html.match(/<(?:button|input|select|textarea)\b[^>]*>/g) ?? [];
    expect(controls.length).toBeGreaterThan(0);
    expect(controls.every((control) => control.includes("disabled"))).toBe(true);
  });
});

describe("busy and probe-detail bookkeeping", () => {
  it("tracks verifying rows independently and never mutates in place", () => {
    const base = new Set<string>();
    const one = withVerifying(base, "a");
    expect(one.has("a")).toBe(true);
    expect(base.size).toBe(0);
    const two = withVerifying(one, "b");
    expect([...two].sort()).toEqual(["a", "b"]);
    expect([...withoutVerifying(two, "a")]).toEqual(["b"]);
    expect(() => withoutVerifying(base, "missing")).not.toThrow();
  });

  it("keeps one row's diagnosis out of another's and clears on undefined", () => {
    const one = withProbeDetail({}, "a", "stderr-a");
    const two = withProbeDetail(one, "b", "stderr-b");
    expect(two).toEqual({ a: "stderr-a", b: "stderr-b" });
    expect(one).toEqual({ a: "stderr-a" });
    expect(withoutProbeDetail(two, "a")).toEqual({ b: "stderr-b" });
    // undefined must clear rather than leave a key that renders an empty <pre>.
    expect(withProbeDetail(two, "b", undefined)).toEqual({ a: "stderr-a" });
  });
});

describe("section rendering", () => {
  it("renders the prefetch frame without a dialog", () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ credentials: [] }), { status: 200 })));
    const html = renderToStaticMarkup(createElement(MyCredentialsSection, {}));
    expect(html).toContain("我的凭证");
    expect(html).toContain("新建凭证");
    expect(html).not.toContain("<dialog");
  });

  it("keeps secrets out of storage and the row out of the DOM contract", () => {
    expect(componentSource).not.toContain("localStorage");
    expect(componentSource).not.toContain("sessionStorage");
    expect(componentSource).not.toContain("storageDir");
    expect(componentSource).not.toContain("fingerprint");
    expect(componentSource).not.toContain("window.confirm(");
    // probeDetail lives in component state only; it is never serialised.
    expect(componentSource).not.toMatch(/JSON\.stringify\([^)]*probeDetail/);
  });

  it("handles a deployment without OAuth by code, and offers no retry there", () => {
    expect(componentSource).toContain('code === "oauth_required"');
    expect(componentSource).toContain("本部署未启用 GitLab OAuth");
    const branch = componentSource.slice(
      componentSource.indexOf("if (oauthMissing)"),
      componentSource.indexOf("const verified ="),
    );
    expect(branch).not.toContain("新建凭证");
    expect(branch).not.toContain("重试");
  });

  it("removes the obsolete stage, shadow and legacy copy", () => {
    expect(componentSource).not.toMatch(/阶段 2|shadow|legacy/i);
  });

  it("uses a modal dialog with a masked, non-autofilled key field", () => {
    expect(componentSource).toContain("showModal()");
    expect(componentSource).toContain('type="password"');
    expect(componentSource).toContain('autoComplete="new-password"');
    expect(componentSource).toContain("spellCheck={false}");
  });

  it("asks for a Gemini key on the registered Antigravity credential form", () => {
    const agent = "addon-agy";
    const html = renderToStaticMarkup(createElement(CodingAgentAddons.Provider, {
      value: [{ id: agent, displayName: "Google Antigravity CLI", login: ["apikey"] }],
      children: createElement(CredentialDialog, {
        existingLabels: [],
        state: { ...credentialDialogInitialState(), agent, method: "apikey", source: "pasted" },
        onChange() {}, onClose() {}, onSubmit() {},
      }),
    }));
    expect(html).toContain("Google Antigravity CLI · addon-agy");
    expect(html).toContain("Google AI Studio 的 Gemini API Key");
    expect(html).toContain('type="password"');
    expect(html).not.toContain("dev-agent-addon auth login");
    expect(html).toMatch(/<button[^>]*disabled[^>]*>交互式登录<\/button>/);
  });

  it("guides interactive AGY users through Google authorization without a JSON or key input", () => {
    const agent = "addon-agy";
    const html = renderToStaticMarkup(createElement(CodingAgentAddons.Provider, {
      value: [{ id: agent, displayName: "AGY", login: ["apikey", "interactive"] }],
      children: createElement(CredentialDialog, {
        existingLabels: [],
        state: { ...credentialDialogInitialState(), agent, method: "oauth", source: "interactive" },
        onChange() {}, onClose() {}, onSubmit() {},
      }),
    }));
    expect(html).toContain("将授权码粘贴回终端");
    expect(html).not.toContain('type="password"');
    expect(html).toMatch(/<button[^>]*disabled[^>]*>登录产物 JSON<\/button>/);
    expect(html).toMatch(/<button(?![^>]*disabled)[^>]*aria-pressed="true"[^>]*>交互式登录<\/button>/);
    const dialog = renderToStaticMarkup(createElement(InteractiveLoginDialog, {
      credential: row({ agent, method: "oauth" }),
      session: { agent, expiresAt: "2030-01-01T00:00:00Z" },
      onClose() {}, onDetach() {},
    }));
    expect(dialog).toContain("把授权码粘贴回终端并按回车");
    expect(dialog).not.toContain("输入设备码");
  });

  it("lists addon credentials after uninstall and offers only installed login methods", () => {
    const agent = "addon-ink";
    expect(groupCredentials([row({ agent })])[0]?.agent).toBe(agent);
    const html = renderToStaticMarkup(createElement(CodingAgentAddons.Provider, {
      value: [{ id: agent, displayName: "Ink", login: ["interactive"] }],
      children: createElement(CredentialDialog, {
        existingLabels: [],
        state: { ...credentialDialogInitialState(), agent, method: "oauth", source: "interactive" },
        onChange() {}, onClose() {}, onSubmit() {},
      }),
    }));
    expect(html).toContain("Ink · addon-ink");
    expect(html).toContain("dev-agent-addon auth login");
    expect(html.match(/<button[^>]*disabled[^>]*>(?:API Key|登录产物 JSON)<\/button>/g)).toHaveLength(2);
  });

  it("groups by agent with the copilot bucket last and drops empty buckets", () => {
    const grouped = groupCredentials([
      row({ id: "a", agent: "opencode" }),
      row({ id: "b", agent: undefined, method: "copilot" }),
      row({ id: "c", agent: "codex" }),
      row({ id: "d", agent: "codex" }),
      row({ id: "e", agent: undefined, method: "openai_chat" }),
    ]);
    expect(grouped.map((group) => group.agent)).toEqual(["codex", "opencode", "copilot", "custom"]);
    expect(grouped[0].rows.map((item) => item.id)).toEqual(["c", "d"]);
    expect(groupCredentials([])).toEqual([]);
    const html = renderToStaticMarkup(
      createElement(CredentialRow, {
        credential: row({ agent: undefined, method: "copilot" }),
        verifying: false,
        onDelete() {},
        onDismissDetail() {},
        onVerify() {},
      }),
    );
    expect(html).toContain(METHOD_LABEL.copilot);
  });

  it("exports the label tables so the admin view need not restate them", () => {
    expect(AGENT_LABEL).toEqual({ codex: "Codex", claude: "Claude Code", opencode: "opencode" });
    expect(METHOD_LABEL).toEqual({
      apikey: "API Key",
      oauth: "登录产物 JSON",
      copilot: "GitHub Copilot",
      openai_responses: "OpenAI Responses",
      openai_chat: "OpenAI Chat Completions",
      anthropic_messages: "Anthropic Messages",
      openai_chat_as_anthropic: "OpenAI Chat（桥接为 Claude 兼容）",
    });
  });

  it("distinguishes a failed load from an empty list", () => {
    expect(componentSource).toMatch(/listState === "loaded" && credentials\.length === 0/);
    expect(componentSource).toContain("cred-error");
    expect(componentSource).toContain("重试");
    const errorBranch = componentSource.slice(
      componentSource.indexOf('listState === "error"'),
      componentSource.indexOf('listState === "loaded"'),
    );
    expect(errorBranch).not.toContain("你还没有凭证");
  });
});

describe("连接我的 Copilot", () => {
  it("reads pending ahead of disabledReason so a half-finished flow is not shown as dead", () => {
    expect(credentialStatus(row({ method: "copilot", agent: undefined, copilotPending: true, disabledReason: "copilot_pending" })))
      .toEqual({ tone: "warn", text: "待完成 GitHub 授权" });
    expect(credentialStatus(row({
      method: "copilot",
      agent: undefined,
      copilotPending: true,
      copilotPendingExpired: true,
    }))).toEqual({ tone: "warn", text: "授权已超时，可重新授权" });
    expect(disabledReasonText("copilot_pending")).toBe("待完成 GitHub 授权");
  });

  it("offers completion to the owner with write access and keeps delete in the menu", () => {
    expect(verifyBlockReason(row({ method: "copilot", agent: undefined, copilotPending: true })))
      .toBe("尚未完成 GitHub 授权，无法验证");
    const pendingRow = (canWrite: boolean) => renderToStaticMarkup(
      createElement(CredentialRow, {
        credential: row({ id: "p1", method: "copilot", agent: undefined, copilotPending: true }),
        canWrite,
        onCompleteCopilot() {},
        verifying: false,
        onDelete() {},
        onDismissDetail() {},
        onVerify() {},
      }),
    );
    const html = pendingRow(true);
    expect(html).toContain('data-testid="cred-complete-p1"');
    expect(pendingRow(false)).not.toContain('data-testid="cred-complete-p1"');
    expect(html).not.toContain('data-testid="cred-verify-p1"');
    expect(html).toContain('data-testid="cred-delete-p1"');
    expect(html).not.toContain('data-testid="cred-delete-p1" disabled');
  });

  it("verifies a connected personal copilot row", () => {
    expect(verifyBlockReason(row({ method: "copilot", agent: undefined }))).toBeUndefined();
  });

  it("names an unconfigured encryption key rather than a generic retry", () => {
    expect(copilotFlowErrorMessage(new CodedApiError(503, "本部署未配置凭证加密密钥（GITLAB_USER_TOKEN_ENCRYPTION_KEY），无法连接 Copilot", "encryption_key_missing")))
      .toContain("本部署未配置凭证加密密钥");
    expect(copilotFlowErrorMessage(new ApiError(401, "Unauthorized"))).toBe(SESSION_EXPIRED_TEXT);
    expect(copilotFlowErrorMessage(new TypeError("network"))).toBe("连接 GitHub Copilot 失败，请稍后重试");
  });

  it("shows the pairing code and the GitHub link, and never a token", () => {
    const html = renderToStaticMarkup(
      createElement(CopilotDeviceDialog, {
        state: {
          flow: {
            credentialId: "c1",
            deviceCode: "dev-secret-1",
            userCode: "ABCD-1234",
            verificationUri: "https://github.com/login/device",
            intervalSeconds: 5,
            expiresInSeconds: 900,
          },
          error: null,
          done: false,
        },
        onClose() {},
      }),
    );
    expect(html).toContain("ABCD-1234");
    expect(html).toContain("https://github.com/login/device");
    // The device code is a protocol handle the user never types; showing it
    // would only invite pasting it somewhere.
    expect(html).not.toContain("dev-secret-1");
  });

  it("offers Copilot inside the shared create dialog", () => {
    expect(componentSource).toContain('data-testid="cred-source-select"');
    expect(componentSource).toContain('<option value="copilot">{METHOD_LABEL.copilot}</option>');
    expect(componentSource).toContain("连接 GitHub");
    expect(componentSource).not.toContain('data-testid="cred-connect-copilot"');
    // Every close path refreshes the list: the row exists from the first
    // request onward, so cancelling must not leave the console showing none.
    expect(componentSource).toMatch(/closeCopilot[\s\S]{0,300}void reload\(\)/);
  });

  it("uses compact selects for the credential source and custom provider protocol", () => {
    expect(componentSource).toContain('data-testid="cred-source-select"');
    expect(componentSource).toContain('data-testid="cred-provider-protocol"');
    expect(componentSource).not.toContain("cred-provider-picker");
    expect(componentSource).not.toContain("cred-provider-protocols");
    expect(componentSource).toContain("const matchesRequest = (current: CredentialDialogState)");
    expect(componentSource).toMatch(/fetchCustomProviderModels\(request\)[\s\S]+matchesRequest\(current\)/);
    expect(componentSource).toContain("catalogTestSuccessText(request.method, catalog.models.length)");
    expect(catalogTestSuccessText("anthropic_messages", 3)).toBe(
      "已按 Anthropic Messages 连接（Claude 兼容；不转换 OpenAI 协议），获取到 3 个模型",
    );
    expect(catalogTestSuccessText("openai_chat", 2)).toBe(
      "已按 OpenAI Chat Completions 连接（OpenAI 兼容），获取到 2 个模型",
    );
    expect(catalogTestSuccessText("openai_responses", 1)).toBe(
      "已按 OpenAI Responses 连接（OpenAI 兼容），获取到 1 个模型",
    );
    expect(catalogTestSuccessText("anthropic_messages", 1)).not.toContain("claude_compatible");
  });
});

describe("settings wiring", () => {
  it("removes the legacy auth-source panel from the system page", () => {
    const systemPage = readFileSync(
      new URL("../apps/web/src/views/settings/SystemSettingsPage.tsx", import.meta.url),
      "utf8",
    );
    expect(systemPage).not.toContain("AuthSourcesSection");
    expect(systemPage).toContain("RunnerCredentialRoutesSection");
  });

  // 仓库接入 lives on the project sub-page since P1-11, so the mount point is
  // asserted against the personal page alone.
  it("mounts the section on its dedicated personal credentials page", () => {
    expect(personalPageSource.indexOf("function PersonalCredentialsPage")).toBeLessThan(personalPageSource.indexOf("<MyCredentialsSection"));
    expect(personalPageSource).toContain("onUnauthorized={onUnauthorized}");
  });
});

describe("deleteErrorMessage", () => {
  it("keeps the server's English fallback off a Chinese screen", () => {
    // Every branch must produce Chinese: the server's delete failures fall back
    // to operator English, and leaking it here reads as a console fault.
    for (const error of [
      new CodedApiError(500, "Failed to delete credential", "storage_delete_failed"),
      new ApiError(401, "GitLab authentication required"),
      new Error("boom"),
    ]) {
      const text = deleteErrorMessage(error);
      // "GitLab" is the product's own name and is allowed; any other English
      // word means the server's operator string leaked through.
      expect(text.replace(/GitLab/g, "")).not.toMatch(/[A-Za-z]{4,}/);
      expect(text).toMatch(/[一-龥]/);
    }
  });

  it("treats a 404 as already-deleted rather than an error", () => {
    // The delete handler returns before reporting on 404; the text exists only
    // for the shared helper's completeness.
    expect(deleteErrorMessage(new CodedApiError(404, "Credential not found"))).toContain("已不存在");
    const branch = componentSource.slice(componentSource.indexOf("const confirmDelete"));
    expect(branch).toMatch(/status === 404/);
    // No branch of the delete path may surface the raw server message.
    const body = branch.slice(0, branch.indexOf("const rows") + 1 || undefined);
    expect(body).not.toContain("error.message");
  });
});

describe("deployment-level migration rows", () => {
  it("warns before deleting a credential the whole deployment may fall back to", () => {
    // P1-4 mints `migrated-<agent>` rows and binds them to system; nothing else
    // on the row distinguishes them from a self-created credential, and deleting
    // one cascades its bindings away.
    expect(componentSource).toMatch(/\^migrated-\(codex\|claude\|opencode\|copilot\)\$/);
    const dialog = componentSource.slice(componentSource.indexOf("cred-delete-dialog"));
    expect(dialog).toContain("默认凭证");
  });

  it("tells the truth about the deployment-level Copilot row instead of the generic warning", () => {
    // The startup migration is retired, so a deleted row stays deleted — the
    // warning must not promise it comes back on restart.
    const dialog = componentSource.slice(componentSource.indexOf("cred-delete-dialog"));
    const copilotBranch = dialog.slice(dialog.indexOf("MIGRATED_COPILOT_LABEL"), dialog.indexOf("默认凭证"));
    expect(copilotBranch).toContain("删除后不会再自动登记");
    expect(copilotBranch).not.toContain("重新出现");
  });

  it("renders the pending-cutover reason as a waiting state, not a failure", () => {
    // The default branch would print 「已失效（migration_pending_cutover）」,
    // which reads as breakage for a row that is merely not switched on yet.
    expect(disabledReasonText("migration_pending_cutover")).toBe("已登记，待启用");
    expect(disabledReasonText("something_else")).toContain("已失效");
  });

  it("keeps 验证 available on the pending-cutover row and blocked on every other disabled one", () => {
    // The row is disabled only to stay out of credential resolution; whether the
    // deployment's GitHub token still works is exactly what an admin must be
    // able to ask. The server agrees (blocksVerification, credential-verify.ts).
    const pending = row({
      id: "mig",
      method: "copilot",
      agent: undefined,
      label: "migrated-copilot",
      disabledReason: "migration_pending_cutover",
    });
    expect(verifyBlockReason(pending)).toBeUndefined();
    expect(verifyBlockReason(row({ disabledReason: "owner_blocked" }))).toBe("凭证已失效，无法验证");

    const html = renderToStaticMarkup(
      createElement(CredentialRow, {
        credential: pending,
        verifying: false,
        onDelete() {},
        onDismissDetail() {},
        onVerify() {},
      }),
    );
    expect(html).not.toContain('data-testid="cred-verify-mig" disabled');
  });
});

describe("count chip wording", () => {
  it("counts 已验证 rather than 可用", () => {
    // resolveCredentialForTask filters on disabledReason alone — it never reads
    // verifiedOk — so an unverified credential is still used at runtime. Calling
    // this number 「可用」 would diverge from the resolver permanently.
    expect(componentSource).toContain("份已验证");
    expect(componentSource).not.toContain("份可用");
  });
});

describe("session expiry", () => {
  it("recognises the app-wide 401, which carries no code", () => {
    // apps/server/src/app.ts's preHandler answers with a bare
    // {error: "GitLab authentication required"} — no `code` to match on.
    expect(isSessionExpired(new ApiError(401, "GitLab authentication required"))).toBe(true);
    expect(isSessionExpired(new CodedApiError(401, "x", "unauthorized"))).toBe(true);
    expect(isSessionExpired(new CodedApiError(503, "x", "oauth_required"))).toBe(false);
    expect(isSessionExpired(new Error("boom"))).toBe(false);
  });

  it("says so in Chinese on every path, not the server's English", () => {
    const expired = new ApiError(401, "GitLab authentication required");
    for (const text of [
      listErrorMessage(expired),
      createErrorMessage(expired),
      verifyErrorMessage(expired),
      deleteErrorMessage(expired),
    ]) {
      expect(text).toBe(SESSION_EXPIRED_TEXT);
      expect(text).not.toContain("GitLab authentication required");
    }
  });

  it("offers re-login instead of a retry that can only 401 again", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "GitLab authentication required" }), { status: 401 })),
    );
    const seen: unknown[] = [];
    // renderToStaticMarkup cannot await the effect, so drive the same decision
    // through the helpers the component renders from.
    const error = new ApiError(401, "GitLab authentication required");
    if (isSessionExpired(error)) seen.push(error);
    expect(seen).toHaveLength(1);
    expect(componentSource).toContain("cred-relogin");
    expect(componentSource).toContain("重新登录");
    expect(componentSource).toContain("onUnauthorized");
    // The raw server message must not reach any of the three notice paths.
    expect(componentSource).not.toContain("setListError(error instanceof Error");
    expect(componentSource).not.toMatch(/error:\s*error instanceof Error \? error\.message/);
  });

  it("hands the expired session up to App.handleUnauthorized", () => {
    // App owns the return-to-login transition; this section must not invent a
    // second one, and must not be the only view that swallows a 401.
    expect(personalPageSource).toContain("onUnauthorized={onUnauthorized}");
    expect(appSource).toContain("onUnauthorized={handleUnauthorized}");
  });
});

describe("createErrorMessage", () => {
  it("passes the server's own Chinese rejection through and covers the rest", () => {
    expect(createErrorMessage(new CodedApiError(400, "该名称已被你的其他凭证占用", "invalid_label"))).toBe(
      "该名称已被你的其他凭证占用",
    );
    expect(createErrorMessage(new CodedApiError(500, "凭证写入失败，请稍后重试", "storage_write_failed"))).toBe(
      "凭证写入失败，请稍后重试",
    );
    // No code means the failure came from a layer that does not author Chinese.
    expect(createErrorMessage(new ApiError(502, "Bad Gateway"))).toBe("服务端暂时不可用，请稍后重试");
    expect(createErrorMessage(new TypeError("Failed to fetch"))).toBe("创建凭证失败，请稍后重试");
  });
});

describe("listErrorMessage", () => {
  it("never shows the raw transport error", () => {
    expect(listErrorMessage(new ApiError(500, "Internal Server Error"))).toBe("服务端暂时不可用，请稍后重试");
    expect(listErrorMessage(new TypeError("Failed to fetch"))).toBe("加载凭证列表失败，请稍后重试");
  });
});

describe("verifyBlockReason and the rendered row", () => {
  it("blocks verification on both grounds and names which one", () => {
    expect(verifyBlockReason(row())).toBeUndefined();
    expect(verifyBlockReason(row({ disabledReason: "manual" }))).toContain("已失效");
    expect(verifyBlockReason(row({ readOnlyMigrated: true }))).toContain("迁移导入");
    // disabledReason wins: a disabled migrated row is disabled first.
    expect(verifyBlockReason(row({ disabledReason: "manual", readOnlyMigrated: true }))).toContain("已失效");
  });

  it("lets a local login re-verify after an AX backend stop, but not a remote provider", () => {
    const stopped = row({ method: "oauth", disabledReason: "ax_backend_stopped_without_auth_sync" });
    expect(credentialStatus(stopped)).toEqual({ tone: "off", text: "沙箱已停止，认证同步未确认；请验证或重新登录" });
    expect(verifyBlockReason(stopped)).toBeUndefined();
    expect(verifyBlockReason({ ...stopped, method: "apikey" })).toBeUndefined();
    expect(verifyBlockReason(row({ method: "copilot", agent: undefined, disabledReason: stopped.disabledReason })))
      .toContain("已失效");
    // Logging in again is the other recovery path (requireLoginableAgent agrees);
    // an API key row still has no login flow, and any other disable reason blocks.
    expect(interactiveLoginBlockReason(stopped)).toBeUndefined();
    expect(interactiveLoginBlockReason({ ...stopped, method: "apikey" })).toContain("仅 OAuth");
    expect(interactiveLoginBlockReason(row({ method: "oauth", disabledReason: "manual" }))).toBe("该凭证已被禁用");
  });

  function renderRow(credential: CredentialView, extra: Record<string, unknown> = {}): string {
    return renderToStaticMarkup(
      createElement(CredentialRow, {
        credential,
        verifying: false,
        onDelete() {},
        onDismissDetail() {},
        onVerify() {},
        ...extra,
      }),
    );
  }

  /**
   * Never blocked, unlike 验证 / 交互登录: a disabled or migration-produced row
   * is exactly the one whose history an owner wants to read.
   */
  it("offers 使用历史 on every row, healthy or not (#82 P4-1)", () => {
    expect(renderRow(row({ id: "h1" }))).toContain('data-testid="cred-audit-h1"');
    const disabled = renderRow(row({ id: "h2", disabledReason: "manual" }));
    expect(disabled).toContain('data-testid="cred-audit-h2"');
    expect(disabled.slice(disabled.indexOf("cred-audit-h2"))).not.toMatch(/^[^>]*disabled/);
  });

  it("renders both buttons enabled on a healthy row", () => {
    const html = renderRow(row());
    expect(html).toContain(">验证<");
    expect(html).toContain(">删除<");
    // Scoped to the two buttons this describes: the 交互登录 button is disabled
    // on this fixture by design (it is an apikey row) and has its own tests.
    expect(html.slice(html.indexOf("cred-verify-"), html.indexOf("cred-login-"))).not.toContain("disabled");
    expect(html.slice(html.indexOf("cred-delete-"))).not.toContain("disabled");
  });

  /* ---- 交互登录 (#82 P2-9) --------------------------------------------- */

  it("names each ground an interactive login is blocked on", () => {
    expect(interactiveLoginBlockReason(row({ method: "oauth" }))).toBeUndefined();
    expect(interactiveLoginBlockReason(row({ method: "apikey" }))).toContain("仅 OAuth");
    expect(interactiveLoginBlockReason(row({ method: "copilot", agent: undefined }))).toContain("仅 OAuth");
    expect(interactiveLoginBlockReason(row({ method: "oauth", disabledReason: "manual" }))).toContain("已被禁用");
    expect(interactiveLoginBlockReason(row({ method: "oauth", readOnlyMigrated: true }))).toContain("迁移产生");
  });

  it("enables 交互登录 only on an oauth row that is not disabled", () => {
    const enabled = renderRow(row({ method: "oauth" }));
    const button = enabled.slice(enabled.indexOf("cred-login-"), enabled.indexOf("cred-delete-"));
    expect(button).toContain("交互登录");
    expect(button).not.toContain("disabled");
  });

  it("omits the interactive login action when the credential cannot use it", () => {
    for (const blocked of [
      row({ method: "apikey" }),
      row({ method: "copilot", agent: undefined }),
      row({ method: "oauth", disabledReason: "manual" }),
      row({ method: "oauth", readOnlyMigrated: true }),
    ]) {
      expect(renderRow(blocked)).not.toContain(`data-testid="cred-login-${blocked.id}"`);
    }
  });

  it("shows 启动中… while the login container is being started", () => {
    const html = renderRow(row({ method: "oauth" }), { loggingIn: true });
    expect(html).toContain("启动中…");
    expect(html).not.toContain(">交互登录<");
  });

  it("maps the login refusals to actionable Chinese without leaking transport text", () => {
    expect(interactiveLoginErrorMessage(new CodedApiError(409, "x", "login_in_progress")))
      .toContain("正在进行的登录会话");
    expect(interactiveLoginErrorMessage(new CodedApiError(503, "x", "credentials_root_host_unset")))
      .toContain("CREDENTIALS_ROOT_HOST");
    expect(interactiveLoginErrorMessage(new ApiError(401, "Unauthorized"))).toBe(SESSION_EXPIRED_TEXT);
  });

  /**
   * The verdict is produced server-side after the container stops, so the
   * console has to read it back rather than trust the DELETE response.
   */
  it("reloads and surfaces the verdict once the dialog closes", () => {
    expect(componentSource).toContain("const finishInteractiveLogin");
    expect(componentSource).toContain("await reload()");
    expect(componentSource).toContain("readLoginVerdict(credential.id, session.sessionId)");
    // Pending before the request: the server placeholder is the real guard,
    // but a double click should not even reach it.
    const start = componentSource.slice(componentSource.indexOf("const runInteractiveLogin"));
    expect(start.indexOf("setLoginStarting")).toBeLessThan(start.indexOf("startInteractiveLogin("));
  });

  /** The ws carries the credential's plaintext login flow; cookie only. */
  it("connects the login terminal with no token in the URL", () => {
    expect(loginDialogSource).toContain("session.websocketPath");
    // No query string is appended to the server-issued path, and nothing
    // resembling a token is put on the wire.
    expect(loginDialogSource).toContain("${window.location.host}${session.websocketPath}`");
    expect(loginDialogSource).not.toContain("URLSearchParams");
    expect(loginDialogSource).not.toMatch(/token[=:]/);
    expect(apiSource).toContain("/interactive-login");
  });

  /**
   * R2-4. The server stops the container, self-checks the credential directory
   * and re-runs the probe inside the DELETE — several seconds. Firing it and
   * closing immediately means the reload reads rows that have not been
   * re-verified yet and the GET has no verdict, so the row would sit on
   * 「正在刷新验证状态…」 forever and the permission-specific message could
   * never reach the screen at all.
   */
  it("awaits the close request before handing back, and says so while it waits", () => {
    const finish = loginDialogSource.slice(loginDialogSource.indexOf("const finish"));
    expect(finish).toContain("await stopInteractiveLogin(credential.id, { sessionId: session.sessionId })");
    expect(finish.indexOf("await stopInteractiveLogin")).toBeLessThan(finish.indexOf("onClose(session)"));
    // The button cannot be pressed twice, and it names what is happening.
    expect(finish).toContain("正在结束会话并验证…");
    expect(finish).toContain("disabled={closing !== null || !connected");
    expect(loginDialogSource).toContain("if (closing) return;");
  });

  /**
   * A login that hangs (no device code, wrong account) had only 「完成并关闭」
   * before, which re-probes and stamps 验证失败 on a credential that never
   * changed. Only an explicit 「放弃登录」 tears the container down without
   * the probe.
   */
  it("offers 放弃登录 that stops without re-verifying, distinct from 完成并验证", () => {
    expect(loginDialogSource).toContain("放弃登录");
    expect(loginDialogSource).toContain("cred-login-abandon-${credential.id}");
    const abandon = loginDialogSource.slice(loginDialogSource.indexOf("const abandon"));
    expect(abandon).toContain("stopInteractiveLogin(credential.id, { sessionId: session.sessionId, abandon: true })");
    expect(abandon.indexOf("await stopInteractiveLogin")).toBeLessThan(abandon.indexOf("onClose(session)"));
    expect(abandon).toContain("onClick={() => void abandon()}");
    expect(componentSource).toContain('verdict.code === "login_abandoned"');
  });

  it("offers to resume the same login after a temporary dialog dismissal", () => {
    const cancel = loginDialogSource.slice(loginDialogSource.indexOf("onCancel={"), loginDialogSource.indexOf("ref={dialogRef}"));
    expect(cancel).toContain('if (!closing) onDetach(elsewhere ? "elsewhere" : "paused")');
    expect(cancel).not.toContain("abandon()");
    expect(componentSource).toContain("pausedSessionId: login.session.sessionId");
    expect(componentSource).toContain("startInteractiveLogin(credential.id, pausedSessionId)");
    const html = renderRow(row({ method: "oauth", verifiedOk: true }), {
      notice: { tone: "ok", text: "终端已暂时关闭", pausedSessionId: "paused-login" },
    });
    expect(html).toContain(">继续原登录<");
    expect(html).not.toContain(">交互登录<");
  });

  /**
   * Clicking 交互登录 on a second tab now reattaches the running session, and
   * the server refuses that second terminal with 4409. The dialog must then
   * close without the DELETE, or it would end the other tab's login.
   */
  it("leaves a login attached on another page alone instead of ending it", () => {
    expect(attachedElsewhere({ code: 4409, reason: "Login session already attached" })).toBe(true);
    expect(attachedElsewhere({ code: 4409, reason: "Credential disabled" })).toBe(false);
    expect(attachedElsewhere({ code: 1000, reason: "" })).toBe(false);
    expect(loginDialogSource).toContain("if (attachedElsewhere(event))");
    expect(loginDialogSource).toContain('onClick={() => onDetach("elsewhere")}');
    expect(componentSource).toContain("onDetach={detachLogin}");
    const detach = componentSource.slice(componentSource.indexOf("const detachLogin"), componentSource.indexOf("const finishInteractiveLogin"));
    expect(detach).toContain("setLogin(null)");
    expect(detach).not.toContain("stopInteractiveLogin");
    expect(detach).not.toContain("finishInteractiveLogin");
  });

  /** When the verdict still is not there, say so rather than leave a spinner. */
  it("falls back to a manual-verify hint when no verdict can be read", () => {
    expect(componentSource).toContain("LOGIN_VERDICT_POLL_ATTEMPTS");
    expect(componentSource).toContain("请手动点「验证」查看状态");
  });

  it("shows 验证中… and disables delete while a verify is in flight", () => {
    // Acceptance: "进行中按钮显示「验证中…」且删除按钮禁用".
    const html = renderRow(row(), { verifying: true });
    expect(html).toContain("验证中…");
    expect(html).not.toContain(">验证<");
    const deleteButton = html.slice(html.indexOf("cred-delete-"));
    expect(deleteButton).toContain("disabled");
    const verifyButton = html.slice(html.indexOf("cred-verify-"), html.indexOf("cred-delete-"));
    expect(verifyButton).toContain("disabled");
  });

  it("omits 验证 but keeps 删除 for a dead or migration-imported row", () => {
    for (const dead of [row({ disabledReason: "manual" }), row({ readOnlyMigrated: true })]) {
      const html = renderRow(dead);
      expect(html).not.toContain(`data-testid="cred-verify-${dead.id}"`);
      const deleteButton = html.slice(html.indexOf("cred-delete-"));
      expect(deleteButton).not.toContain("disabled");
    }
  });

  it("renders the status word and the probe detail, and no secret", () => {
    const html = renderRow(row({ verifiedOk: false, verificationText: "密钥无效", bindingCount: 2 }), {
      detail: "probe stderr",
      notice: { tone: "err", text: "删除失败，请稍后重试" },
    });
    expect(html).toContain("密钥无效");
    expect(html).toContain("绑定 2 处");
    expect(html).toContain("probe stderr");
    expect(html).toContain('role="alert"');
    expect(html).not.toContain("storageDir");
  });
});

describe("delete confirmation", () => {
  it("gates the DELETE behind a second dialog and locks it while in flight", () => {
    // Acceptance: "删除需经二次确认对话框". The button only opens the dialog;
    // the request lives in confirmDelete, which the dialog's onConfirm calls.
    const rowButton = componentSource.slice(componentSource.indexOf("cred-delete-${credential.id}"));
    expect(rowButton.slice(0, 400)).toContain("onClick={onDelete}");
    expect(rowButton.slice(0, 400)).not.toContain("deleteCredential");
    expect(componentSource).toMatch(/onConfirm=\{\(\) => void confirmDelete\(pendingDelete\)\}/);
    // Double-clicking the confirm button must not fire a second DELETE.
    expect(componentSource).toContain('data-testid="cred-delete-confirm"');
    expect(componentSource).toContain("deleting ? \"删除中…\" : \"删除\"");
    expect(componentSource).toContain("setDeleting(true)");
    expect(componentSource).toContain("setDeleting(false)");
  });
});

describe("credential row columns", () => {
  it("keeps a 最近使用 column off the list row", () => {
    // The design dropped it on purpose: the drawer already shows the full usage
    // history, and a per-row timestamp is the field most likely to be added
    // back by reflex the moment `CredentialView` grows a `lastUsedAt`.
    expect(componentSource).not.toContain("最近使用");
  });
});
