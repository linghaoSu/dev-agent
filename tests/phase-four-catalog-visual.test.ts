import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";

import { expect, it } from "vitest";

import { captureConsoleVisual, consoleVisualChromeArgs } from "./helpers/console-visual-capture.ts";

const chrome = process.env.WEBTTY_TEST_CHROMIUM;
const visual = process.env.CONSOLE_VISUAL_ARTIFACTS;
const webRoot = path.resolve("apps/web");

const scenarios = [
  { area: "project-directory", name: "project-list-desktop", route: "/projects", width: 1440, height: 900 },
  { area: "project-directory", name: "project-list-narrow", route: "/projects", width: 390, height: 844 },
  { area: "project-directory", name: "project-zero-task-narrow", route: "/projects", width: 390, height: 844 },
  { area: "onboarding", name: "connect-default-desktop", route: "/projects", width: 1440, height: 900 },
  { area: "onboarding", name: "connect-default-narrow", route: "/projects", width: 390, height: 844 },
  { area: "onboarding", name: "connect-search-desktop", route: "/projects", width: 1440, height: 900 },
  { area: "onboarding", name: "connect-confirm-desktop", route: "/projects", width: 1440, height: 900 },
  { area: "onboarding", name: "connect-results-desktop", route: "/projects", width: 1440, height: 900 },
  { area: "onboarding", name: "connect-loading-desktop", route: "/projects", width: 1440, height: 900 },
  { area: "onboarding", name: "connect-retry-desktop", route: "/projects", width: 1440, height: 900 },
  { area: "onboarding", name: "connect-retry-narrow", route: "/projects", width: 390, height: 844 },
  { area: "onboarding", name: "connect-search-narrow", route: "/projects", width: 390, height: 844 },
  { area: "onboarding", name: "connect-empty-narrow", route: "/projects", width: 390, height: 844 },
  { area: "onboarding", name: "connect-forbidden-narrow", route: "/projects", width: 390, height: 844 },
  { area: "onboarding", name: "connect-limit-narrow", route: "/projects", width: 390, height: 844 },
  ...["desktop", "narrow", "desktop-light", "narrow-light"].map(name => ({
    area: "groups", name: "group-" + name, route: "/settings/project",
    width: name.startsWith("desktop") ? 1440 : 390, height: name.startsWith("desktop") ? 900 : 844,
  })),
  { area: "groups", name: "group-edit", route: "/settings/project", width: 390, height: 844 },
  { area: "groups", name: "group-agent-desktop", route: "/settings/project", width: 1440, height: 900 },
  { area: "groups", name: "group-model-desktop", route: "/settings/project", width: 1440, height: 900 },
  { area: "groups", name: "group-credential-desktop", route: "/settings/project", width: 1440, height: 900 },
  { area: "groups", name: "group-navigation", route: "/projects", width: 1440, height: 900 },
  { area: "groups", name: "group-navigation-narrow", route: "/projects", width: 390, height: 844 },
] as const;

const actor = {
  user: { id: 2, username: "alice", name: "Alice", scopes: ["api"], accessTokenExpiresAt: "2027-01-01T00:00:00Z" },
  docsUrl: "", canWrite: true, canManageArtifacts: false, canManageAgentAuth: false, skillRegistryEnabled: true,
};
const repoConfig = {
  oauthEnabled: true, gitlabUrl: "https://gitlab.example", publicBaseUrl: "https://console.example",
  webhookUrl: "https://console.example/gitlab/webhook", botUsername: "fixture-bot",
  sslVerification: true, requiredEvents: ["merge_requests_events", "issues_events", "note_events", "pipeline_events"],
};
const repositories = [
  { id: 42, name: "fe-agent", pathWithNamespace: "sample/frontend/fe-agent" },
  { id: 43, name: "fe-sdk", pathWithNamespace: "sample/frontend/fe-sdk" },
  { id: 44, name: "fe-icons", pathWithNamespace: "sample/ui/fe-icons" },
].map((repo) => ({ ...repo, webUrl: `https://gitlab.example/${repo.pathWithNamespace}` }));
const catalog = [
  [42, "ndx/frontend-engineering/vue-cli-plugins/fe-agent", "COMPLETED", 32],
  [43, "ndx/frontend-engineering/vue-cli-plugins/cli-tools", "COMPLETED", 120],
  [44, "ndx/frontend-engineering/apps/internal/ops-dashboard", "COMPLETED", 60],
  [45, "ndx/frontend-engineering/apps/admin-console", "COMPLETED", 180],
  [46, "ndx/frontend-engineering/design-system", "COMPLETED", 1440],
  [47, "infra/platform/observability-alert-routing-and-escalation-service", "BLOCKED_AUTH", 2880],
  [48, "infra/platform/gateway", "BLOCKED_AUTH", 10],
].map(([projectId, path, status, minutes]) => ({
  projectId, path,
  ...(status ? { lastTask: { status, createdAt: new Date(Date.now() - Number(minutes) * 60_000).toISOString() } } : {}),
}));

const group = "ndx/frontend-engineering";
const encoded = encodeURIComponent(group);
const writes: { method: string; path: string; data: unknown }[] = [];
const decision = { enabled: false, source: { layer: "system", mode: "default_off" } };
const timing = { timing: "on_open", source: { layer: "system" } };
const preferenceSource = { scopeKind: "system", scopeRef: null };
const claude = { model: "retained-model", effort: "high" };
const review = { skill: "fe-review:vue-strict" };
function fixtureApi(url: URL, body: string, scenario: string): { status?: number; value: unknown } {
  const modelScenario = scenario === "group-model-desktop";
  const savedAgent = scenario === "group-edit" && writes.length > 0;
  const own = { scopeKind: "group", scopeRef: group };
  if (scenario.startsWith("group-") && url.pathname.includes(encoded + "%2F")) {
    return { status: 403, value: { message: "需要该范围的 Developer 及以上权限", code: "forbidden" } };
  }
  switch (url.pathname) {
    case "/api/auth-sources": return { value: { agents: [], readOnly: true } };
    case "/api/runners": return { value: { runners: [], defaultAgent: "codex", readOnly: true } };
    case "/api/credentials": return { value: { credentials: [] } };
    case "/api/preferences/group/" + encoded + "/prompt-language": return { value: {
      promptLanguage: null, effective: { value: "none", source: { layer: "default" } },
    } };
    case "/api/preferences/group/" + encoded: return { value: {
      ...own, defaultAgent: savedAgent ? "claude" : null,
      perAgent: modelScenario ? { claude, codex: { model: writes.length ? null : "gpt-5", effort: "high" } } : { claude },
      providerRoutedAgents: modelScenario ? ["opencode"] : [],
      layeredPreferenceEffective: true, updatedByUserId: null, updatedAt: null,
    } };
    case "/api/preferences/effective": return { value: {
      defaultAgent: savedAgent ? { value: "claude", source: own }
        : { value: "codex", source: preferenceSource },
      perAgent: modelScenario ? { codex: {
        model: writes.length ? { value: "gpt-5-mini", source: { scopeKind: "group", scopeRef: "ndx" } }
          : { value: "gpt-5", source: own }, effort: { value: "high", source: own },
      } } : {}, chain: [preferenceSource], layeredPreferenceEffective: true,
    } };
    case "/api/groups/" + encoded + "/review-visual-verification": return { value: {
      mode: null, effective: decision, effectiveRules: { all: false, promptKeywords: [], mrKeywords: [], mrLabels: [], issueLabels: [] },
    } };
    case "/api/groups/" + encoded + "/review-auto-resolve":
    case "/api/groups/" + encoded + "/review-view": return { value: {
      scope: "group", groupPath: group, mode: "inherit", systemMode: "default_off", lock: null, timing: "inherit",
      effective: decision, inherited: decision, effectiveTiming: timing, inheritedTiming: timing,
    } };
    case "/api/groups/" + encoded + "/review-view/ignore-rules": return { value: {
      scope: { layer: "group", groupPath: group }, rules: [], inherited: [], effective: [], readOnly: false,
    } };
    case "/api/groups/" + encoded + "/credential-bindings": return { value: {
      bindings: [{ id: "b1", credentialId: "c1", label: "fe-claude", ownerUsername: "alice", ownerGitlabUserId: 2,
        agent: "claude", effectiveForAgents: ["claude"], method: "login", verifiedOk: true,
        targetKind: "group", targetRef: group, boundByUserId: 2, boundAt: "2026-12-01T10:00:00Z" }],
      canUnbindOthers: false,
    } };
    case "/api/skills/v1/roles": return { value: { roles: [
      { id: "review", label: "评审", description: "评审方法", genericMethodology: "通用方法", triggers: [], contract: [] },
    ] } };
    case "/api/skills/v1/sources": return { value: { sources: [{
      scope: "personal", name: "fe-review", owner: "alice", canManage: true, status: "active", kind: "git",
      currentSha: "a".repeat(40), skills: ["vue-strict", "ts-review"].map(name => ({ name, description: name, path: name + "/SKILL.md" })),
    }] } };
    case "/api/skills/v1/bindings/group/" + encoded: return { value: {
      own: { roles: { review }, extraSkills: [], updatedAt: "2026-12-01T00:00:00Z" }, canWrite: true,
      slots: [{ role: "review", own: review, effective: { ...review, scopeKind: "group", scopeRef: group } }], extraSkills: [],
    } };
    case "/api/auth/gitlab/me": return { value: actor };
    case "/api/projects/connected": return { value: { projects: scenario.startsWith("project-zero-task")
      ? catalog.map((project) => project.projectId === 46 ? { projectId: project.projectId, path: project.path } : project)
      : catalog } };
    case "/api/project-stars/45": return { value: {} };
    case "/api/profile/integrated": return { value: {
      all: false, scope: { integrated: 3, upstream: 0, mirrors: 0, lastScannedAt: null }, upstream: [],
      projects: repositories.map((repo) => ({ projectId: repo.id, path: repo.pathWithNamespace })),
    } };
    case "/api/task-groups": return { value: { groups: [], total: 0 } };
    case "/api/approvals": return { value: { plans: [], approvals: [] } };
    case "/api/project-stars": return { value: { projectIds: [42, 45, 48] } };
    case "/api/credential-targets": return { value: { targets: repositories.map((repo) => ({
      kind: "project", ref: String(repo.id), label: repo.pathWithNamespace, accessLevel: 40, bindingCount: 0,
    })), truncated: false } };
    case "/api/credential-targets/bound": return { value: { targets: [], degraded: false } };
    case "/api/gitlab/connect-config": return { value: repoConfig };
    case "/api/gitlab/projects/connect-candidates": {
      const pattern = url.searchParams.get("pattern");
      if (pattern === "private") return { status: 403, value: {
        code: "insufficient_permission", error: "当前账号没有配置该项目的权限",
      } };
      return pattern === "rate" ? {
        status: 429, value: { code: "gitlab_rate_limited", error: "GitLab 搜索请求过多，请稍后重试", retryAfterSeconds: 60 },
      } : pattern === "retry" && url.searchParams.get("page") === "2" ? {
        status: 503, value: { code: "gitlab_unavailable", error: "GitLab 搜索暂时不可用，请稍后重试" },
      } : { value: {
        ...repoConfig, pattern, projects: pattern === "empty" ? [] : repositories, truncated: false,
        ...(pattern === "retry" ? { nextPage: 2 } : {}),
      } };
    }
    case "/api/gitlab/projects/connect-status": {
      const { projectIds } = JSON.parse(body) as { projectIds: number[] };
      return { value: { projects: repositories.filter((repo) => projectIds.includes(repo.id)).map((repo) => ({
        ...repo, status: repo.id === 42 ? "configured" : repo.id === 43 ? "partial" : "unconfigured",
        botAccessLevel: repo.id === 44 ? 0 : 30, missing: repo.id === 42 ? [] : ["webhook"],
      })) } };
    }
    case "/api/gitlab/projects/connect": return { value: { results: [
      { ...repositories[1], status: "ok", member: { action: "added" }, hook: { action: "created" }, audit: { recorded: true } },
      { ...repositories[2], status: "failed", member: { action: "failed", error: "模拟成员配置失败" }, hook: { action: "not_run" }, audit: { recorded: true } },
    ] } };
    default: return { status: 404, value: { message: "Endpoint not used by catalog fixture" } };
  }
}

const retryFitsNarrow = `(() => {
  const retry = document.querySelector(".repo-picker .repo-notice.error button");
  if (!retry) return false;
  const range = document.createRange();
  range.selectNodeContents(retry);
  const dialog = document.querySelector(".repo-picker");
  const button = retry.getBoundingClientRect();
  const frame = dialog.getBoundingClientRect();
  return innerWidth === 390 && range.getClientRects().length === 1 && button.left >= frame.left && button.right <= frame.right;
})()`;
const rowsFit = `(async () => {
  const dialog = document.querySelector(".repo-picker");
  const rows = document.querySelector(".repo-picker .repo-table-wrap");
  const selected = document.querySelector(".repo-picker .repo-row input:checked");
  const primary = document.querySelector(".repo-picker .repo-foot .btn-primary");
  const picked = [...dialog.querySelectorAll(".repo-table tbody tr")];
  const rect = (element) => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
  };
  const geometry = {
    viewport: { width: innerWidth, height: innerHeight },
    dialog: rect(dialog),
    rows: picked.map((row) => ({
      ...rect(row), name: row.querySelector(".repo-path-t").textContent, path: row.querySelector(".repo-project-label small").textContent,
      highlight: row.querySelector(".repo-path-t mark")?.textContent,
      statusRight: Math.round(row.querySelector(".repo-status .st").getBoundingClientRect().right),
    })),
    button: { ...rect(primary), text: primary.textContent.trim() },
    selection: dialog.querySelector(".repo-selected").textContent.trim(),
  };
  const response = await fetch("/visual-layout", { method: "POST", body: JSON.stringify(geometry) });
  return response.ok && picked.length === 3 && selected && primary && dialog.scrollWidth <= dialog.clientWidth + 1
    && rows.scrollWidth <= rows.clientWidth + 1 && getComputedStyle(primary).backgroundColor !== "rgba(0, 0, 0, 0)"
    && geometry.selection.includes("已选 1 个项目") && geometry.rows.map((row) => row.path).join(",") === "sample/frontend,sample/frontend,sample/ui"
    && geometry.rows.every((row) => row.highlight === "fe" && Math.abs(row.width - geometry.dialog.width) <= 4
      && row.height >= 44 && row.height <= 50 && Math.abs(row.statusRight - (geometry.button.x + geometry.button.width)) <= 4);
})()`;

const directoryFits = `(() => {
  const page = document.documentElement;
  const wrap = document.querySelector(".project-table-wrap");
  const table = document.querySelector(".project-tree");
  const heading = document.querySelector(".project-directory-head h2");
  const group = document.querySelector(".project-table-group button");
  const projectRow = table.querySelector("tbody th[scope=row]");
  const projectWidth = projectRow.getBoundingClientRect().width;
  const bounds = projectRow.getBoundingClientRect();
  const rowEnd = projectRow.parentElement.lastElementChild.getBoundingClientRect().right;
  return bounds.height >= 40 && bounds.height <= (innerWidth === 390 ? 48 : 44) && projectWidth > table.clientWidth * 0.48 && Math.abs(rowEnd - table.getBoundingClientRect().right) <= 2
    && page.scrollWidth <= page.clientWidth + 1 && wrap.scrollWidth <= wrap.clientWidth + 1
    && (innerWidth !== 390 || (document.querySelector(".project-directory-tools").getBoundingClientRect().bottom
      <= document.querySelector(".project-directory-actions").getBoundingClientRect().top))
    && table.querySelectorAll("tbody th[scope=row]").length === 7 && heading.textContent === "已接入项目"
    && group.getAttribute("aria-expanded") === "true";
})()`;

const groupFits = (edit: boolean, credential: boolean) => `(() => {
  const heading = document.querySelector("#group-title");
  const topbar = document.querySelector(".topbar");
  const agent = document.querySelector('[data-testid="run-preference-default-agent"]');
  const slot = document.querySelector('[data-skill-slot="review"].skill-slot-focus [data-testid="skill-binding-review"]');
  const area = ${edit} ? agent : ${credential} ? document.querySelector('[data-testid="runner-credential-claude"]') : heading;
  const rect = area?.getBoundingClientRect();
  return document.readyState === "complete" && heading?.textContent === "frontend-engineering"
    && [...document.querySelectorAll(".group-setting-row, #slot-heading-review")].filter(row => row.checkVisibility()).length >= 10
    && area?.checkVisibility() && rect.width > 0 && rect.top >= 0 && rect.bottom <= innerHeight
    && topbar.scrollWidth <= topbar.clientWidth + 1 && (innerWidth !== 390 || topbar.offsetHeight <= 46)
    && (!${edit} || (agent.value === "claude" && slot?.value === "fe-review:ts-review"))
    || "Group capture is missing its heading, active editor or unsaved skill";
})()`;

const browserScript = String.raw`
const scenario = new URLSearchParams(location.search).get("visual") ?? sessionStorage.checkedGroupNavigation;
const find = (selector) => document.querySelector(selector);
const byText = (selector, text) => [...document.querySelectorAll(selector)].find((item) => item.textContent.includes(text));
async function waitFor(check, description) {
  const deadline = performance.now() + 12000;
  while (!check()) {
    if (performance.now() >= deadline) throw new Error(description);
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
}
(async () => {
  try {
    await waitFor(() => document.readyState === "complete" && document.visibilityState === "visible",
      "The initial fixture document did not finish loading");
    if (scenario.startsWith("group-")) {
      const target = "ndx/frontend-engineering";
      const mainRow = label => byText('[data-testid="run-preference"] > .group-editor > summary .group-setting-row', label);
      // The saved review method now has its own slot row. Its draft lives in
      // the editor below, and must not replace the value in the visible heading.
      const ready = () => [...document.querySelectorAll(".group-setting-row, #slot-heading-review")].filter(row => row.checkVisibility()).length >= 10
        && byText("#slot-heading-review", "fe-review:vue-strict")?.checkVisibility() && byText(".group-setting-row", "fe-claude")
        && mainRow("Codex 默认模型")?.checkVisibility() && find(".group-children");
      const go = (link) => {
        if (link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, view: window }))) {
          throw new Error("Group link did not navigate through the app router");
        }
      };
      const navigate = scenario.startsWith("group-navigation") && !sessionStorage.checkedGroupNavigation;
      if (navigate) {
        const folder = () => byText(".project-table-group button", "ndx / frontend-engineering");
        await waitFor(folder, "Directory did not render namespace");
        go(folder().parentElement.querySelector("a"));
      }
      const checkParent = async () => {
        await waitFor(ready, "Group details did not load");
        if (location.pathname !== "/settings/group" || new URLSearchParams(location.search).get("scope") !== "group:" + target ||
            find(".topbar h1").textContent !== "frontend-engineering · 群组设置" ||
            find(".target-picker, #project-connection") || document.querySelectorAll(".group-children a").length !== 2 ||
            byText(".group-children", "internal") || byText(".group-children", "design-system")) {
          throw new Error("Incorrect group scope, connection form or children");
        }
      };
      await checkParent();
      if (innerWidth > 900) {
        const rail = find('.scope-rail[aria-label="群组设置分区"]');
        const items = [...rail.querySelectorAll("button")];
        if (items.map(el => el.getAttribute("aria-controls")).join() !==
            "defaults,credentials,review-settings,ignore-rules,skill-binding,child-groups") throw new Error("Group section order");
        for (const item of items) {
          const section = document.getElementById(item.getAttribute("aria-controls"));
          item.click();
          await waitFor(() => section && document.activeElement === section && item.getAttribute("aria-current") === "location",
            "Group section did not take focus: " + item.textContent);
          const box = section.getBoundingClientRect();
          if (window.scrollY || box.top < find(".view-scroll").getBoundingClientRect().top - 1 ||
              box.top >= innerHeight || Math.abs(box.left - rail.getBoundingClientRect().right - 28) > 1)
            throw new Error("Group section not aligned " + item.textContent);
        }
        items[0].click();
        find(".view-scroll").scrollTop = 0;
      }
      if (scenario === "group-edit") {
        const draft = () => find('[data-skill-slot="review"].skill-slot-focus [data-testid="skill-binding-review"]');
        await waitFor(() => draft()?.checkVisibility() && draft().value === "fe-review:ts-review",
          "Group skill link should focus and prefill a draft");
        mainRow("默认 Agent").closest("summary").click();
        await waitFor(() => find('[data-testid="run-preference-default-agent"]'), "Agent editor did not open");
        const agent = find('[data-testid="run-preference-default-agent"]');
        if (!agent.checkVisibility() || agent.disabled) throw new Error("Preferences unavailable");
        agent.value = "claude";
        agent.dispatchEvent(new Event("change", { bubbles: true }));
        await waitFor(() => agent.value === "claude", "Agent draft not selected");
        find('[data-testid="run-preference-save"]').click();
        await waitFor(() => mainRow("Claude Code 默认模型")?.checkVisibility(), "Saved source was not refreshed");
      } else if (["group-agent-desktop", "group-model-desktop", "group-credential-desktop"].includes(scenario)) {
        await waitFor(() => find(".brand-mark img")?.naturalWidth > 0, "Group sidebar logo failed to load");
        const open = async (label, selector) => {
          const summary = [...document.querySelectorAll(".group-setting-row")].find(el =>
            el.firstElementChild.textContent === label && el.checkVisibility()).closest("summary");
          summary.click();
          await waitFor(() => summary.nextElementSibling?.querySelector(selector)?.checkVisibility(), "No inline " + label);
          const editor = summary.parentElement;
          if (document.querySelectorAll(".group-editor[open]").length !== 1 ||
            editor.querySelectorAll("summary .group-setting-row, input, select, [role=radiogroup]").length !== 2 ||
            editor.querySelector(".run-pref-card")) throw new Error("Shared editor opened for " + label);
          const row = summary.querySelector(".group-setting-row");
          const value = row.querySelector("strong").getBoundingClientRect();
          const source = row.querySelector("small").getBoundingClientRect();
          if (row.offsetHeight < 48 || parseFloat(getComputedStyle(row).paddingLeft) < 16 || value.right > source.left)
            throw new Error("Row density or source column mismatch for " + label);
          for (const button of editor.querySelectorAll(".group-preference-actions button, .review-view-mode button")) {
            const style = getComputedStyle(button);
            if (button.offsetHeight < 32 || parseFloat(style.paddingInlineStart) < 12 || parseFloat(style.paddingTop) < 5)
              throw new Error("Action is missing an inset for " + label);
          }
          const control = editor.querySelector(selector);
          if (control.matches("input:enabled, select:enabled") && document.activeElement !== control) {
            throw new Error("Active field did not receive focus for " + label);
          }
          return control;
        };
        const agentSelector = '[data-testid="run-preference-default-agent"]';
        const modelSelector = '[data-testid="run-preference-model-codex"]';
        const select = await open("默认 Agent", agentSelector);
        if (scenario === "group-credential-desktop") {
          find('.scope-rail [aria-controls="credentials"]').click();
          const codex = await open("Codex 凭证", '[data-testid="runner-credential-codex"]');
          if (codex.value || find('[data-testid="unbind-b1"]')) throw new Error("Leaked another Runner's binding");
          const claude = await open("Claude Code 凭证", '[data-testid="runner-credential-claude"]');
          if (claude.value || document.querySelectorAll(".runner-route").length !== 1
              || !find('[data-testid="unbind-b1"]')?.checkVisibility() || find(".runner-routes .binding-head")) {
            throw new Error("Incorrect active credential route or unbind permission");
          }
        } else if (scenario === "group-model-desktop") {
          select.value = "claude";
          select.dispatchEvent(new Event("change", { bubbles: true }));
          const originalConfirm = window.confirm;
          let discarded = 0;
          window.confirm = message => message.includes("未保存") && ++discarded === 1;
          const model = await open("Codex 默认模型", modelSelector).finally(() => { window.confirm = originalConfirm; });
          if (discarded !== 1) throw new Error("Switched fields without confirming discarded changes");
          if (model.value !== "gpt-5") throw new Error("Missing saved model");
          find('[data-testid="run-preference-clear"]').click();
          await waitFor(() => !model.value && model === document.activeElement, "Clear lost model focus");
          byText(".group-preference-actions button", "取消").click();
          await waitFor(() => !find(modelSelector), "Cancel kept the model editor open");
          if (document.activeElement !== mainRow("Codex 默认模型").closest("summary")) throw new Error("Cancel lost focus");
          if ((await open("默认 Agent", agentSelector)).value !== "") throw new Error("Leaked unsaved Agent");
          if ((await open("Codex 默认模型", modelSelector)).value !== "gpt-5") throw new Error("Cancel lost saved model");
          find('[data-testid="run-preference-clear"]').click();
          await waitFor(() => !find('[data-testid="run-preference-save"]').disabled, "Clear is not saveable");
          find('[data-testid="run-preference-save"]').click();
          await waitFor(() => mainRow("Codex 默认模型")?.textContent.includes("来源为群组 ndx"), "Missing inherited model");
          await open("审查视图", '[role="radiogroup"][aria-label="审查视图"]');
          const timing = await open("审查视图生成时机", '[role="radiogroup"][aria-label="生成时机"]');
          if (!timing.querySelector("button:disabled")) throw new Error("Timing was editable while disabled");
          await open("评审讨论自动 resolve", '[role="radiogroup"]');
          find(".group-preference-more").click();
          await waitFor(() => byText(".group-setting-row", "Codex 推理强度"), "Missing other preferences");
          if ((await open("Codex 推理强度", '[data-testid="run-preference-effort-codex"]')).value !== "high")
            throw new Error("Unrelated reasoning effort not retained");
          const routed = await open("opencode 默认模型", '[data-testid="run-preference-model-opencode"]');
          if (!routed.disabled || find('[data-testid="run-preference-save"]')) throw new Error("Provider model editable");
          find(".group-preference-more").click();
          await waitFor(() => !find('[data-testid="run-preference-model-opencode"]'), "Hidden provider editor retained");
          const inherited = await open("Codex 默认模型", modelSelector);
          if (inherited.value !== "" || !find('[data-testid="run-preference-save"]').disabled ||
              !find('[data-testid="run-preference-clear"]').disabled) throw new Error("Inherited value became explicit");
          if (inherited.placeholder.includes("gpt-5-mini") || find('[data-testid="run-preference-effective-codex-model"]')
              || !mainRow("Codex 默认模型").textContent.includes("来源为群组 ndx")) throw new Error("Repeated or missing source");
        }
      } else if (navigate) {
        find(".group-inheritance summary").click();
        if (find(".group-inheritance a")?.textContent !== "ndx") throw new Error("Missing ancestor");
        go(byText(".group-children a", "vue-cli-plugins"));
        await waitFor(() => find("#group-title")?.textContent === "vue-cli-plugins" &&
          find(".run-pref-note.err") && !find('[data-testid="run-preference"] :is(input, select, button):enabled'),
          "Restricted child group allowed writes");
        if (find(".group-children") || byText(".group-setting-row", "fe-claude")) throw new Error("Stale group data");
        history.back();
        await checkParent();
        if (find(".group-inheritance").open || find(".group-editor[open]")) throw new Error("Stale settings editor");
        // Back restores the parent in-app. A fresh request must also restore
        // the same group from the real URL, without its old editor state.
        sessionStorage.checkedGroupNavigation = scenario;
        location.reload();
        return;
      } else if (scenario.startsWith("group-navigation") &&
          (find(".group-inheritance").open || find(".group-editor[open]"))) {
        throw new Error("A reload reopened the previous editor");
      }
      if (scenario === "group-model-desktop") find(".view-scroll").scrollTop = 0;
      if (document.documentElement.dataset.theme !== (scenario.endsWith("-light") ? "light" : "dark")) {
        throw new Error("Wrong group theme");
      }
      await document.fonts.ready;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const page = find(".group-settings");
      if (page.scrollWidth > page.clientWidth + 1 || find(".topbar").scrollWidth > innerWidth + 1) {
        throw new Error("Group settings overflow the viewport " + [page.scrollWidth, page.clientWidth, find(".topbar").scrollWidth]);
      }
      await fetch("/visual-receipt", { method: "POST", body: JSON.stringify({ scenario }) });
      return;
    }
    const connect = () => find(".project-directory-actions .project-connect-button");
    await waitFor(() => connect()?.checkVisibility() && !connect().disabled && connect().textContent.includes("接入项目"),
      "Projects did not render the connect action");
    if (scenario.startsWith("project-")) {
      const row = (id) => find('.project-tree a[href="/profile/' + id + '"]');
      await waitFor(() => row(46) && row(48), "Catalog missed zero-task or blocked project");
      const zeroTasks = scenario.startsWith("project-zero-task");
      if (row(46).closest("tr").textContent.includes("暂无运行记录") !== zeroTasks) {
        throw new Error("Directory did not preserve the project's available run status");
      }
      const filter = (label) => byText('.project-directory-actions button', label);
      filter("需要关注").click();
      await waitFor(() => row(48) && !row(42) && Boolean(row(46)) === zeroTasks, "Needs attention filter lost recorded facts");
      filter("子群组").click();
      await waitFor(() => row(42) && !row(48), "Subgroup filter did not use the group path");
      filter("全部").click();
      const group = () => byText(".project-table-group button", "ndx / frontend-engineering");
      await waitFor(group, "Merged group header missing");
      group().click();
      await waitFor(() => group().getAttribute("aria-expanded") === "false" && !row(42), "Group did not collapse");
      group().click();
      await waitFor(() => row(42) && row(48), "Group did not unfold");
      const star = () => row(45).closest("tr").querySelector(".project-star");
      await waitFor(() => star()?.getAttribute("aria-pressed") === "true" && !star().disabled, "Star control did not load");
      star().click();
      await waitFor(() => star().getAttribute("aria-pressed") === "false" && !star().disabled, "Star removal did not persist");
      star().click();
      await waitFor(() => star().getAttribute("aria-pressed") === "true" && !star().disabled, "Star did not persist");
      document.activeElement?.blur();
    } else {
      connect().click();
      await waitFor(() => find("dialog[open] #repo-pattern"), "Project search did not render");
    }
    if (scenario.startsWith("connect-default-")) {
      const button = find(".repo-picker .repo-foot .btn-primary");
      if (!button?.disabled || !button.checkVisibility() || !byText(".repo-selected", "已选 0 个项目") ||
          !byText(".repo-search-prompt", "搜索要接入的项目") || find("#repo-pattern").value) {
        throw new Error("Project picker should explain search and disable submission with no selection");
      }
      const frame = find(".repo-picker").getBoundingClientRect();
      if (frame.left < 0 || frame.right > innerWidth || button.getBoundingClientRect().right > frame.right) {
        throw new Error("Empty picker actions must fit the viewport");
      }
    }
    if (scenario.startsWith("connect-") && !scenario.includes("default")) {
      const input = find("#repo-pattern");
      if (scenario.endsWith("-desktop")) {
        const style = getComputedStyle(input);
        const ring = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
        if (ring <= 0 || input.getBoundingClientRect().top - ring < find(".repo-picker-body").getBoundingClientRect().top) {
          throw new Error("Project search focus outline is missing or clipped by the scroll container");
        }
      }
      const value = scenario.includes("empty") ? "empty" : scenario.includes("forbidden") ? "private" : scenario.includes("limit") ? "rate"
        : scenario.includes("loading") ? "loading" : scenario.includes("retry") ? "retry" : "fe";
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      if (scenario.includes("loading")) {
        await waitFor(() => find(".repo-skel-wrap"), "Loading skeleton did not render");
      } else if (scenario.includes("empty")) {
        await waitFor(() => byText(".repo-empty", "没有匹配的项目"), "Search empty result did not render");
      } else if (scenario.includes("forbidden")) {
        await waitFor(() => byText('[role="alert"]', "当前账号没有配置该项目的权限"), "Permission failure did not render");
        if (find(".repo-picker .repo-row input") || byText(".repo-picker button", "接入所选项目")) {
          throw new Error("Unauthorized project became selectable");
        }
      } else if (scenario.includes("limit")) {
        await waitFor(() => byText("button", "重试搜索"), "Search rate limit did not render");
      } else {
        const selectable = () => find('input[aria-label="选择 sample/frontend/fe-sdk"]');
        await waitFor(() => selectable() && byText(".repo-row", "部分配置"), "Project states did not render");
        selectable().click();
        if (scenario.includes("retry")) {
          byText("button", "加载更多").click();
          await waitFor(() => byText("button", "重试搜索"), "Page retry did not render");
          if (!selectable().checked) throw new Error("Second-page failure cleared the first-page selection");
        } else if (scenario.includes("confirm") || scenario.includes("results")) {
          if (scenario.includes("results")) find('input[aria-label="选择 sample/ui/fe-icons"]').click();
          byText("button", "接入所选项目").click();
          await waitFor(() => byText("dialog[open]", "sample/frontend/fe-sdk"), "Confirmation did not render");
          if (scenario.includes("results")) {
            byText("dialog button", "确认接入 2 个").click();
            await waitFor(() => byText(".repo-results", "成功 1"), "Inline seek results did not render");
          }
        }
      }
    }
    if (document.body.innerText.includes("无法读取可绑定范围")) throw new Error("Visual fixture rendered a mock-only background error");
    await document.fonts.ready;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await fetch("/visual-receipt", { method: "POST", body: JSON.stringify({ scenario }) });
  } catch (error) {
    const state = {
      route: location.pathname, ready: document.readyState, mounted: Boolean(find("#root > *")),
      groupTitle: find("#group-title")?.textContent,
      directory: Boolean(find(".project-directory")), rows: document.querySelectorAll(".project-tree tbody th[scope=row]").length,
      dialog: Boolean(find("dialog[open]")), alert: Boolean(find('[role="alert"]')),
    };
    await fetch("/visual-receipt", { method: "POST", body: JSON.stringify({ scenario, error: String(error), state }) });
  }
})();
`;

it.skipIf(!chrome || !visual)("captures the connected project directory, onboarding and group settings in CI with synthetic responses", async () => {
  // The validation job has no web dist. Serve a single in-memory bundle so
  // dev-server reloads cannot replace the page between Back and the capture.
  const { build } = await import(path.resolve(webRoot, "node_modules/vite/dist/node/index.js"));
  const { output } = await build({ root: webRoot, logLevel: "error",
    build: { write: false, minify: false, reportCompressedSize: false } });
  const assets = new Map<string, string | Uint8Array>();
  for (const file of output) assets.set("/" + file.fileName, file.type === "chunk" ? file.code : file.source);
  for (const name of ["logo.svg", "logo-dark.svg"]) {
    assets.set("/" + name, await readFile(path.join(webRoot, "public", name)));
  }
  const entrypoint = assets.get("/index.html");
  const html = (typeof entrypoint === "string" ? entrypoint : new TextDecoder().decode(entrypoint))
    .replace("</body>", '<script defer src="/visual-fixture.js"></script></body>');
  let receive: ((value: unknown) => void) | undefined;
  let geometry: unknown;
  let activeScenario = "";
  const groupRequests: string[] = [];
  let candidateReads = 0;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (activeScenario.startsWith("group-") &&
        (request.headers["sec-fetch-dest"] === "document" || url.pathname.startsWith("/api/"))) {
      groupRequests.push(url.pathname + url.search);
    }
    if (url.pathname.startsWith("/api/")) {
      let body = "";
      for await (const chunk of request) body += chunk;
      if (activeScenario.startsWith("group-") && request.method !== "GET") {
        writes.push({ method: request.method ?? "", path: url.pathname, data: body ? JSON.parse(body) : null });
      }
      if (url.pathname.endsWith("/connect-candidates")) candidateReads++;
      const fixture = fixtureApi(url, body, activeScenario);
      if (url.pathname.endsWith("/connect-candidates") && url.searchParams.get("pattern") === "loading") {
        await new Promise((resolve) => setTimeout(resolve, 6_000));
      }
      response.writeHead(fixture.status ?? 200, { "content-type": "application/json" }).end(JSON.stringify(fixture.value));
    } else if (url.pathname === "/visual-receipt" && request.method === "POST") {
      let body = "";
      for await (const chunk of request) body += chunk;
      receive?.(JSON.parse(body));
      response.writeHead(204).end();
    } else if (url.pathname === "/visual-layout" && request.method === "POST") {
      let body = "";
      for await (const chunk of request) body += chunk;
      geometry = JSON.parse(body);
      response.writeHead(204).end();
    } else if (url.pathname === "/visual-fixture.js") {
      response.writeHead(200, { "content-type": "application/javascript" }).end(browserScript);
    } else if (url.pathname === "/projects" || url.pathname === "/settings/project" || url.pathname === "/settings/group") {
      // The group fixtures check exact Chinese labels and source text. Keep
      // directory and onboarding on the browser default, including at 390px.
      const localized = activeScenario.startsWith("group-")
        ? html.replace("<head>", '<head><script>localStorage.setItem("ci-agent.consoleLanguage","zh-CN")</script>') : html;
      const entry = activeScenario.endsWith("-light")
        ? localized.replace("<head>", '<head><script>localStorage.setItem("ci-agent.theme","light")</script>') : localized;
      response.writeHead(200, { "content-type": "text/html" }).end(entry);
    } else if (assets.has(url.pathname)) {
      const mime = url.pathname.endsWith(".css") ? "text/css" : url.pathname.endsWith(".js")
        ? "application/javascript" : url.pathname.endsWith(".svg") ? "image/svg+xml" : "application/octet-stream";
      response.writeHead(200, { "content-type": mime }).end(assets.get(url.pathname));
    } else {
      response.writeHead(404).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No browser fixture socket");
  const origin = `http://127.0.0.1:${address.port}`;
  const groupFailures: string[] = [];
  try {
    for (const { name, route, area, width, height } of scenarios) {
      geometry = undefined;
      activeScenario = name;
      groupRequests.length = 0;
      candidateReads = 0;
      writes.length = 0;
      const profile = await mkdtemp(path.join(os.tmpdir(), "phase-four-catalog-"));
      const receipt = new Promise<unknown>((resolve) => { receive = resolve; });
      const child = spawn(chrome!, ["--headless", "--no-sandbox", "--disable-dev-shm-usage",
        ...consoleVisualChromeArgs, `--window-size=${width},${height}`, `--user-data-dir=${profile}`,
        `${origin}${route}?visual=${name}` + (route === "/settings/project" ? `&scope=group%3A${encoded}&label=untrusted` : "")
          + (name === "group-edit" ? "&slot=review&skill=fe-review%3Ats-review#skill-binding" : "")], { stdio: "ignore" });
      const closed = once(child, "close");
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const observed = await Promise.race([
          receipt,
          closed.then(() => { throw new Error(`Chromium exited before ${name}`); }),
          new Promise(resolve => { timer = setTimeout(() => resolve({ error: "No receipt for " + name, requests: groupRequests.slice(-20) }), 30_000); }),
        ]);
        if (observed && typeof observed === "object" && "error" in observed) {
          await captureConsoleVisual(profile, origin, area, `${name}-failure.png`, undefined, { width, height }).catch(() => undefined);
        }
        expect(observed).toEqual({ scenario: name });
        await captureConsoleVisual(profile, origin, area, `${name}.png`, undefined, {
          width, height, ...(name.startsWith("group-") ? { check: groupFits(name === "group-edit", name === "group-credential-desktop"),
            ...(name === "group-edit" ? { scrollTo: '[data-testid="run-preference-default-agent"]' } : {}),
          } : name.startsWith("project-") ? { check: directoryFits }
            : width === 390 && (name.includes("limit") || name.includes("retry")) ? { check: retryFitsNarrow }
            : name.includes("search") ? { check: rowsFit } : {}),
        });
        if (name === "group-credential-desktop") {
          await captureConsoleVisual(profile, origin, area, "group-credential-wide.png", undefined, {
            width: 1920, height: 1080, check: `(() => {
              const find = selector => document.querySelector(selector);
              const rect = selector => find(selector).getBoundingClientRect();
              const scroll = find(".view-scroll");
              const css = getComputedStyle(scroll);
              const inset = parseFloat(css.paddingLeft);
              const available = scroll.clientWidth - inset - parseFloat(css.paddingRight);
              const page = rect("article.group-settings");
              const rail = rect(".scope-rail"), sections = rect(".scope-sections");
              const centered = rect(".view-scroll").left + scroll.clientLeft + inset + (available - page.width) / 2;
              return available > 1216 && page.width === 1216 && Math.abs(page.left - centered) < 1 &&
                rail.width === 148 && sections.left - rail.right === 28 &&
                find('[data-testid="runner-credential-claude"]').checkVisibility()
                || "Group settings lost their centered width, section rail or open editor";
            })()`,
          });
        }
        if (name === "group-model-desktop" || name === "group-credential-desktop") {
          const credential = name === "group-credential-desktop";
          await captureConsoleVisual(profile, origin, area, `${name}-light.png`, undefined, {
            width, height, check: `(async () => {
              document.querySelector('.topbar button[aria-label="切换到浅色主题"]').click();
              await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
              await Promise.allSettled(document.getAnimations().filter(a => a instanceof CSSTransition).map(a => a.finished));
              if (document.documentElement.dataset.theme !== "light" || window.scrollY ||
                  document.querySelector(".topbar").getBoundingClientRect().top !== 0 ||
                  document.querySelectorAll(".group-editor[open]").length !== 1) return "Missing single light editor";
              return ${groupFits(false, credential)};
            })()`,
          });
        }
        if (name.startsWith("connect-default-")) expect(candidateReads).toBe(0);
        if (name.startsWith("group-")) expect(writes).toEqual(name === "group-edit" ? [{
          method: "PATCH", path: "/api/preferences/group/" + encoded,
          data: { field: "defaultAgent", value: "claude" },
        }] : name === "group-model-desktop" ? [{
          method: "PATCH", path: "/api/preferences/group/" + encoded,
          data: { field: "model", agent: "codex", value: null },
        }] : []);
        if (name.includes("search")) {
          expect(geometry).toBeTruthy();
          await writeFile(path.join(visual!, area, `${name}-geometry.json`), JSON.stringify(geometry, null, 2));
        }
      } catch (error) {
        if (!name.startsWith("group-")) throw error;
        // Each scenario has its own Chromium profile. Keep evidence of the
        // other routes as well, then fail for every observed regression.
        groupFailures.push(name + ": " + String(error) + " " + JSON.stringify(groupRequests.slice(-10)));
      } finally {
        clearTimeout(timer);
        child.kill();
        await closed.catch(() => undefined);
        await rm(profile, { force: true, recursive: true, maxRetries: 5 });
      }
    }
    expect(groupFailures).toEqual([]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 150_000);
