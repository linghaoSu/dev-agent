import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ApiError,
  deleteAdminCredential,
  fetchAdminCredentials,
  type AdminCredentialRow,
} from "../apps/web/src/api.ts";

// React lives in the web workspace only; a root-level import would rely on
// accidental hoisting and break on a clean install.
const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props?: Record<string, unknown> | null) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};

const sectionSource = readFileSync(
  new URL("../apps/web/src/components/AdminCredentialsSection.tsx", import.meta.url),
  "utf8",
);
const settingsSource = readFileSync(new URL("../apps/web/src/views/settings/SystemSettingsPage.tsx", import.meta.url), "utf8");

const rows: AdminCredentialRow[] = [
  {
    id: "c1",
    agent: "codex",
    method: "apikey",
    label: "mine",
    ownerGitlabUserId: 7,
    ownerUsername: "alice",
    verifiedOk: true,
    systemBound: false,
    createdAt: "2024-05-05T00:00:00.000Z",
    updatedAt: "2024-05-05T00:00:00.000Z",
  },
  {
    id: "c2",
    method: "copilot",
    label: "migrated",
    ownerGitlabUserId: 99,
    ownerUsername: "bob",
    readOnlyMigrated: true,
    systemBound: true,
    createdAt: "2024-05-06T00:00:00.000Z",
    updatedAt: "2024-05-06T00:00:00.000Z",
  },
];

afterEach(() => {
  vi.restoreAllMocks();
});

describe("admin credentials API client", () => {
  it("reads the deployment-wide list over a same-origin GET", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ credentials: rows }));
    await expect(fetchAdminCredentials()).resolves.toEqual(rows);
    expect(fetchMock).toHaveBeenCalledWith("/api/admin/credentials", { credentials: "same-origin" });
  });

  it("names the allowlist on 403 and OAuth on 503", async () => {
    // 503 is depth only: without OAuth the app renders the login page and this
    // section never mounts. The assertion covers the wrapper, not a screen.
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ error: "nope" }, { status: 403 }));
    await expect(fetchAdminCredentials()).rejects.toThrow(/AGENT_AUTH_MANAGER_USERS/);
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ error: "x", code: "oauth_required" }, { status: 503 }));
    await expect(fetchAdminCredentials()).rejects.toThrow("凭证管理需要配置 GitLab OAuth");
  });

  it("deletes by id through the admin route", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
    await expect(deleteAdminCredential("c 1")).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledWith("/api/admin/credentials/c%201", {
      method: "DELETE",
      credentials: "same-origin",
    });
  });

  it("surfaces a refused delete as an ApiError", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ error: "no" }, { status: 403 }));
    await expect(deleteAdminCredential("c1")).rejects.toBeInstanceOf(ApiError);
  });
});

describe("admin credentials section source contract", () => {
  it("never renders storage or secret fields", () => {
    for (const key of ["fingerprint", "verificationCode", "storageDir", "encryptedMaterial"]) {
      expect(sectionSource).not.toContain(key);
    }
  });

  it("offers no verify, interactive-login or owner-editing control", () => {
    expect(sectionSource).not.toContain("verifyAuthSource");
    expect(sectionSource).not.toContain("interactive");
    expect(sectionSource).not.toContain("ownerGitlabUserId =");
  });

  it("hides the whole section from a non-manager without touching the locked-card sections", async () => {
    const { AdminCredentialsSection } = await import("../apps/web/src/components/AdminCredentialsSection.tsx");
    // Nothing at all: no heading, and no bordered empty section frame either.
    expect(renderToStaticMarkup(createElement(AdminCredentialsSection, { canManage: false }))).toBe("");
    // The section element and its heading belong to the component, so the null
    // return takes them away with it.
    expect(sectionSource).toContain("<h3>全部凭证</h3>");
    expect(settingsSource).not.toContain("<h3>全部凭证</h3>");
    // The three pre-existing deployment cards stay locked-but-visible (D3).
    expect(settingsSource).not.toContain("canManageAgentAuth ? (");
  });

  /**
   * The manager's only route into a credential's history: the row carries no
   * bindingCount, so the drawer is opened without one rather than with a 0 that
   * would wrongly accuse the credential of being unbound.
   */
  it("opens the usage-history drawer from the actions column (#82 P4-1)", () => {
    expect(sectionSource).toContain("CredentialAuditDrawer");
    expect(sectionSource).toContain("admin-cred-audit-");
    expect(sectionSource).toContain("使用历史");
    expect(sectionSource).not.toContain("bindingCount");
  });

  it("renders the heading for a manager", async () => {
    const { AdminCredentialsSection } = await import("../apps/web/src/components/AdminCredentialsSection.tsx");
    expect(renderToStaticMarkup(createElement(AdminCredentialsSection, { canManage: true }))).toContain("全部凭证");
  });

  it("imports its display helpers from components, never back from views", () => {
    // components -> views would close an ESM cycle that only survives today
    // because the helpers are hoisted function declarations.
    expect(sectionSource).not.toContain("../views/");
    const sharedSource = readFileSync(new URL("../apps/web/src/components/shared.ts", import.meta.url), "utf8");
    expect(sharedSource).toContain("export function labelForAgent");
    expect(sharedSource).toContain("export function formatTimestamp");
  });

  it("renders the server-resolved disabled reason rather than the stored enum", () => {
    expect(sectionSource).not.toContain("（${row.disabledReason}）");
    expect(sectionSource).toContain("row.disabledReasonText");
  });

  it("confirms the delete in its own dialog rather than window.confirm", () => {
    expect(sectionSource).not.toContain("window.confirm(");
    expect(sectionSource).toContain("showModal()");
    expect(sectionSource).toContain("impacts");
    // The auth-source dialog derives its impacts from `kind` + AuthSourceEntry[],
    // neither of which a credential row can supply honestly.
    expect(sectionSource).not.toContain("DestructiveConfirmDialog");
  });

  it("gives the dialog's initial focus to 取消", () => {
    expect(sectionSource).toContain("cancelRef.current?.focus()");
  });

  it("no longer warns that a deleted migration row is re-registered on restart", () => {
    expect(sectionSource).not.toContain("下次重启服务端会重新登记一条");
    expect(sectionSource).toContain("isStartupMigrated(row)");
    expect(sectionSource).toContain("method !== \"copilot\"");
    expect(sectionSource).toContain("`migrated-${");
  });

  it("warns about losing the system fallback, keyed on systemBound", () => {
    expect(sectionSource).toContain("未单独绑定凭证的项目将没有可用凭证");
    expect(sectionSource).toContain("row.systemBound");
  });

  it("mounts on the system page after Runner 凭证路由", () => {
    const routes = settingsSource.indexOf("<RunnerCredentialRoutesSection");
    const credentials = settingsSource.indexOf("<AdminCredentialsSection");
    expect(routes).toBeGreaterThan(-1);
    expect(credentials).toBeGreaterThan(-1);
    expect(routes).toBeLessThan(credentials);
    expect(settingsSource).toContain("<AdminCredentialsSection canManage={canManageAgentAuth} />");
  });
});

describe("isStartupMigrated", () => {
  it("badges exactly the rows the startup migration registered", async () => {
    const { isStartupMigrated } = await import("../apps/web/src/components/AdminCredentialsSection.tsx");
    const base = { id: "x", ownerGitlabUserId: 1, ownerUsername: "a", createdAt: "", updatedAt: "" };
    expect(isStartupMigrated({ ...base, method: "oauth", agent: "codex", label: "migrated-codex" })).toBe(true);
    // Copilot rows are a different population (`readOnlyMigrated`).
    expect(isStartupMigrated({ ...base, method: "copilot", agent: "codex", label: "migrated-codex" })).toBe(false);
    expect(isStartupMigrated({ ...base, method: "apikey", agent: "codex", label: "my-key" })).toBe(false);
    expect(isStartupMigrated({ ...base, method: "apikey", label: "migrated-codex" })).toBe(false);
  });
});

describe("admin credential list", () => {
  it("renders the same row anatomy as the binding list, without a 最近使用 field", () => {
    expect(sectionSource).not.toContain("最近使用");
    expect(sectionSource).not.toContain("<table");
    // Same classes as CredentialBindingsSection so 个人 / 项目 / 系统 lists match.
    for (const cls of ["binding-list", "binding-item", "binding-dot", "binding-title", "binding-meta", "binding-act"]) {
      expect(sectionSource).toContain(cls);
    }
    // Every former column still surfaces on the row.
    expect(sectionSource).toContain("labelForAgent(row.agent)");
    expect(sectionSource).toContain("adminCredentialMethodText(row.method)");
    expect(sectionSource).toContain("@{row.ownerUsername}");
    expect(sectionSource).toContain("formatTimestamp(row.updatedAt)");
    expect(sectionSource).toContain("{status.text}");
  });

  it("labels custom Provider protocols separately from GitHub Copilot", async () => {
    const { adminCredentialMethodText, adminCredentialTypeText } = await import(
      "../apps/web/src/components/AdminCredentialsSection.tsx"
    );
    expect(adminCredentialTypeText({ method: "copilot" })).toBe("GitHub Copilot");
    for (const [method, label] of [
      ["openai_responses", "OpenAI Responses"],
      ["openai_chat", "OpenAI Chat Completions"],
      ["anthropic_messages", "Anthropic Messages"],
    ] as const) {
      expect(adminCredentialTypeText({ method })).toBe("自定义 Provider");
      expect(adminCredentialMethodText(method)).toBe(label);
    }
  });
});
