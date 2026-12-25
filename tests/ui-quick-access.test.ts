import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  buildQuickAccessApprovals,
  buildQuickAccessPages,
  buildQuickAccessProjects,
  buildQuickAccessTasks,
  DEFAULT_APPROVALS_LIMIT,
  DEFAULT_RECENT_PROJECTS_LIMIT,
  extractQuickAccessGroups,
  isQuickAccessShortcut,
} from "../apps/web/src/components/QuickAccessPalette.tsx";
import {
  getQuickAccessMessages,
  QUICK_ACCESS_MESSAGES,
  resolveQuickAccessLocale,
} from "../apps/web/src/components/quick-access-i18n.ts";
import type { ApprovalItem, AuthSession, Task } from "../apps/web/src/api.ts";

const appSource = readFileSync(new URL("../apps/web/src/App.tsx", import.meta.url), "utf8");
const stylesSource = readFileSync(new URL("../apps/web/src/styles.css", import.meta.url), "utf8");
const vitepressConfigSource = readFileSync(new URL("../docs/.vitepress/config.mts", import.meta.url), "utf8");

function sampleAuth(overrides: Partial<AuthSession> = {}): AuthSession {
  return {
    user: {
      id: 7,
      username: "alice",
      profileUrl: "https://gitlab.example/alice",
      scopes: ["api"],
      accessTokenExpiresAt: "2026-12-31T00:00:00.000Z",
    },
    docsUrl: "https://docs.example/",
    canWrite: true,
    canManageAgentAuth: true,
    skillRegistryEnabled: true,
    ...overrides,
  };
}

function sampleTask(id: string, projectId: number, path: string): Task {
  return {
    id,
    trigger: "MR_ASSIGNED_REVIEW",
    status: "COMPLETED",
    project: { id: projectId, pathWithNamespace: path, webUrl: `https://gitlab.example/${path}` },
    mergeRequest: {
      iid: 12,
      title: `Fix ${id}`,
      sourceBranch: "feat/demo",
      targetBranch: "main",
      webUrl: `https://gitlab.example/${path}/-/merge_requests/12`,
    },
    agent: "codex",
    dedupeKey: `dedupe-${id}`,
    payload: {},
    createdAt: "2026-12-25T00:00:00.000Z",
  };
}

function sampleApproval(id: string, overrides: Partial<ApprovalItem> = {}): ApprovalItem {
  const task = sampleTask(`task-${id}`, 10, "org/app");
  return {
    id,
    type: "issue",
    approvalStatus: "PENDING",
    planHash: `hash-${id}`,
    createdAt: "2026-12-25T00:00:00.000Z",
    updatedAt: "2026-12-25T00:00:00.000Z",
    project: task.project,
    task,
    target: { kind: "issue", iid: 4, title: `Plan ${id}` },
    links: {
      plannotatorPending: false,
      planArchiveUrl: `/api/approvals/${id}/plan`,
    },
    ...overrides,
  };
}

describe("quick access shortcut matching", () => {
  it("matches Cmd+K and Ctrl+K including under non-Latin IME via KeyK", () => {
    expect(isQuickAccessShortcut({ key: "k", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false })).toBe(true);
    expect(isQuickAccessShortcut({ key: "K", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false })).toBe(true);
    expect(isQuickAccessShortcut({ key: "Process", code: "KeyK", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false })).toBe(true);
    expect(isQuickAccessShortcut({ key: "k", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false })).toBe(false);
    expect(isQuickAccessShortcut({ key: "k", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true })).toBe(false);
    expect(isQuickAccessShortcut({ key: "k", metaKey: true, ctrlKey: false, altKey: true, shiftKey: false })).toBe(false);
  });

  it("lets Ctrl+K pass through inside xterm while keeping Cmd+K active", () => {
    const xtermTarget = { closest: (selector: string) => (selector === ".xterm" ? {} : null) } as unknown as EventTarget;
    expect(isQuickAccessShortcut({ key: "k", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false, target: xtermTarget })).toBe(false);
    expect(isQuickAccessShortcut({ key: "k", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, target: xtermTarget })).toBe(true);
  });
});

describe("quick access i18n", () => {
  it("resolves zh-CN and en locales and keeps message catalogs symmetric", () => {
    expect(resolveQuickAccessLocale("zh-CN")).toBe("zh-CN");
    expect(resolveQuickAccessLocale("en-US")).toBe("en");
    expect(resolveQuickAccessLocale("en")).toBe("en");
    expect(resolveQuickAccessLocale("")).toBe("zh-CN");

    expect(Object.keys(QUICK_ACCESS_MESSAGES.en).sort()).toEqual(Object.keys(QUICK_ACCESS_MESSAGES["zh-CN"]).sort());
    expect(Object.keys(QUICK_ACCESS_MESSAGES.en.groups).sort()).toEqual(Object.keys(QUICK_ACCESS_MESSAGES["zh-CN"].groups).sort());
    expect(Object.keys(QUICK_ACCESS_MESSAGES.en.pages).sort()).toEqual(Object.keys(QUICK_ACCESS_MESSAGES["zh-CN"].pages).sort());
    expect(Object.keys(QUICK_ACCESS_MESSAGES.en.actions).sort()).toEqual(Object.keys(QUICK_ACCESS_MESSAGES["zh-CN"].actions).sort());
    expect(getQuickAccessMessages("en").triggerLabel).toBe("Quick access");
    expect(getQuickAccessMessages("zh-CN").triggerLabel).toBe("快速访问");
  });
});

describe("quick access item builders", () => {
  it("shows core pages by default and expands secondary/external pages when searching", () => {
    const messages = getQuickAccessMessages("en");
    const defaultPages = buildQuickAccessPages(sampleAuth(), messages, { searching: false, approvalCount: 2 });
    const searchPages = buildQuickAccessPages(sampleAuth(), messages, { searching: true, approvalCount: 2 });

    expect(defaultPages.some((item) => item.id === "page-tasks")).toBe(true);
    expect(defaultPages.some((item) => item.id === "page-projects-manage")).toBe(false);
    expect(defaultPages.find((item) => item.id === "page-approvals")?.badge).toBe("2");

    expect(searchPages.some((item) => item.id === "page-projects-manage")).toBe(true);
    expect(searchPages.some((item) => item.id === "page-profile-integrated")).toBe(true);
    expect(searchPages.some((item) => item.id === "page-docs")).toBe(true);
    expect(searchPages.some((item) => item.id === "page-gitlab-profile")).toBe(true);

    const noSkills = buildQuickAccessPages(sampleAuth({ skillRegistryEnabled: false, canManageAgentAuth: false }), messages, {
      searching: false,
      approvalCount: 0,
    });
    expect(noSkills.some((item) => item.id === "page-skills")).toBe(false);
    expect(noSkills.find((item) => item.id === "page-settings-system")?.label).toBe(messages.pages.deploymentStatus);
  });

  it("prioritizes starred and recent projects and caps default view to five", () => {
    const connected = Array.from({ length: 8 }, (_, index) => ({
      projectId: index + 1,
      path: `org/team/repo-${index + 1}`,
    }));
    const recent = [
      { id: 4, pathWithNamespace: "org/team/repo-4", webUrl: "https://gitlab.example/org/team/repo-4" },
      { id: 2, pathWithNamespace: "org/team/repo-2", webUrl: "https://gitlab.example/org/team/repo-2" },
    ];
    const defaultProjects = buildQuickAccessProjects({
      recentProjects: recent,
      connectedProjects: connected,
      starredIds: [7, 2],
      searching: false,
    });
    expect(defaultProjects).toHaveLength(DEFAULT_RECENT_PROJECTS_LIMIT);
    // Starred + recent (2) first, then starred (7), then recent (4).
    expect(defaultProjects.slice(0, 3).map((item) => item.projectId)).toEqual([2, 7, 4]);

    const allProjects = buildQuickAccessProjects({
      recentProjects: recent,
      connectedProjects: connected,
      starredIds: [7, 2],
      searching: true,
    });
    expect(allProjects).toHaveLength(8);
  });

  it("extracts sorted deduplicated group paths from connected projects", () => {
    const groups = extractQuickAccessGroups([
      { projectId: 1, path: "acme/platform/web" },
      { projectId: 2, path: "acme/platform/api" },
      { projectId: 3, path: "beta/core" },
    ]);
    expect(groups).toEqual(["acme", "acme/platform", "beta"]);
  });

  it("prioritizes approvals needing review and limits default view", () => {
    const approvals = [
      sampleApproval("a1", { updatedAt: "2026-12-25T01:00:00.000Z" }),
      sampleApproval("a2", { needsYourReview: true, updatedAt: "2026-12-25T00:30:00.000Z" }),
      sampleApproval("a3", { updatedAt: "2026-12-25T03:00:00.000Z" }),
      sampleApproval("a4", { updatedAt: "2026-12-25T02:00:00.000Z" }),
    ];
    const defaultList = buildQuickAccessApprovals(approvals, false);
    expect(defaultList).toHaveLength(DEFAULT_APPROVALS_LIMIT);
    expect(defaultList[0]?.id).toBe("a2");
    expect(buildQuickAccessApprovals(approvals, true)).toHaveLength(4);
  });

  it("hides tasks in default view and deduplicates them when searching", () => {
    const t1 = sampleTask("t1", 1, "org/a");
    const t2 = sampleTask("t2", 1, "org/a");
    expect(buildQuickAccessTasks([t1, t2], false)).toEqual([]);
    expect(buildQuickAccessTasks([t1, t1, t2], true).map((item) => item.id)).toEqual(["t1", "t2"]);
  });
});

describe("console and docs quick access wiring", () => {
  it("mounts QuickAccessPalette in App and excludes command-input from global focus outline", () => {
    expect(appSource).toContain("<QuickAccessPalette");
    expect(appSource).toContain('aria-keyshortcuts="Meta+K Control+K"');
    expect(stylesSource).toContain('input:not([data-slot="command-input"]):focus-visible');
  });

  it("configures VitePress local search with CJK tokenization and bilingual translations", () => {
    expect(vitepressConfigSource).toContain("provider: 'local'");
    expect(vitepressConfigSource).toContain("Intl.Segmenter");
    expect(vitepressConfigSource).toContain("buttonText: 'Quick access'");
    expect(vitepressConfigSource).toContain("buttonText: '快速访问'");
  });
});
