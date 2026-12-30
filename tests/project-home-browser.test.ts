import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { captureConsoleVisual, consoleVisualChromeArgs } from "./helpers/console-visual-capture.ts";

const require = createRequire(import.meta.url);
const esbuild = createRequire(require.resolve("../apps/web/node_modules/vite/package.json"))("esbuild") as {
  build(options: Record<string, unknown>): Promise<{ outputFiles: Array<{ text: string }> }>;
};
const chrome = process.env.WEBTTY_TEST_CHROMIUM;

const fixture = String.raw`
import { createRoot } from "react-dom/client";
import { BrowserRouter, Link } from "react-router-dom";
import { DEFAULT_PROFILE_SETTINGS } from "@ci-agent/shared";
import { App } from "./src/App.tsx";

Object.defineProperty(navigator, "language", { configurable: true, value: "zh-CN" });
const reads = [];
const reviewReads = [];
const usageTaskRef = "a".repeat(64);
const usageSessionRef = "b".repeat(16);
let historicalUsage = false;
let allowUsageDetails = true;
const repositoryRequests = [];
const suggestions = new Map();
const projectRules = id => [...suggestions.values()].filter(rule => rule.scopeRef === id);
const conventionWrites = [];
const stars = new Set();
const networkFetch = window.fetch.bind(window);
const source = { scopeKind: "group", scopeRef: "sample" };
const since = "2026-10-25T00:00:00.000Z";
const reviewSettingsWrites = [];
const visualWrites = [];
let rejectRules = true;
const projectMode = { scope: "project", projectId: 123, mode: "inherit", lock: null,
  effective: { enabled: true, source: { layer: "group", groupPath: "sample/moved" } },
  inherited: { enabled: true, source: { layer: "group", groupPath: "sample/moved" } },
};
const reviewSettings = { ...projectMode, timing: "immediate",
  effectiveTiming: { timing: "immediate", source: { layer: "project", projectId: 123 } },
  inheritedTiming: { timing: "on_open", source: { layer: "system" } },
};
const fieldWrites = [];
let promptLanguage = null;
let languageWrites = 0;
let languagePreviews = 0;
const credentialWrites = [];
let releaseIgnore;
let ignorePreview;
const ruleWrites = [];
const inheritedRule = { id: "glob:vendor/**", match: { kind: "glob", pattern: "vendor/**" }, source: { layer: "group", groupPath: "sample/moved" } };
const ruleTarget = { viewId: "sample-view", projectId: 123, mergeRequestIid: 18, title: "合成样例" };
const directoryQueries = [];
let releasePaths;
let resolveAgent;
const delayedAgent = new Promise(resolve => { resolveAgent = resolve; });
const projectPreference = {
  scopeKind: "project", scopeRef: "123", projectPath: "sample/moved/project-123", defaultAgent: null,
  perAgent: { codex: { model: null, effort: "high" } }, layeredPreferenceEffective: true,
};
const preference = {
  defaultAgent: { value: "codex", source },
  perAgent: { codex: { model: { value: "test-default", source } } },
  chain: [source], layeredPreferenceEffective: true,
};
window.fetch = (input, options) => {
  const url = new URL(input, location.origin);
  if (!url.pathname.startsWith("/api/")) return networkFetch(input, options);
  if (suggestions.size && options?.method && options.method !== "GET") {
    const payload = options.body ? JSON.parse(options.body) : null;
    conventionWrites.push([options.method, url.pathname, payload]);
    if (url.pathname === "/api/projects/789/profile/rules/8/actions" && payload?.action === "reject") {
      const rejected = { ...suggestions.get("789:8"), status: "rejected", statusNote: payload.note };
      suggestions.set("789:8", rejected);
      return Promise.resolve(Response.json(rejected));
    }
    if (url.pathname === "/api/projects/789/profile/rules/7/actions" && payload?.action === "confirm") {
      suggestions.set("789", { ...suggestions.get("789"), status: "active", confirmedByUsername: "alice", confirmedAt: since });
      return Promise.resolve(Response.json(suggestions.get("789")));
    }
  }
  if (url.pathname === "/api/auth/gitlab/me") return Promise.resolve(Response.json({
    user: { id: 42, username: "alice" }, canWrite: true, docsUrl: "https://example.com/docs",
  }));
  if (url.pathname === "/api/approvals") return Promise.resolve(Response.json({ approvals: [] }));
  if (url.pathname === "/api/project-stars") return Promise.resolve(Response.json({ projectIds: [...stars] }));
  if (url.pathname === "/api/project-stars/123" && options.method === "PUT") {
    if (JSON.parse(options.body).starred) stars.add(123); else stars.delete(123);
    return Promise.resolve(new Response(null, { status: 204 }));
  }
  const profile = /^\/api\/projects\/(123|456|789)\/profile$/.exec(url.pathname);
  if (profile) return Promise.resolve(Response.json({
    projectId: Number(profile[1]), projectPath: profile[1] === "789" ? "ndx/frontend-engineering/vue-cli-plugins/fe-agent"
      : "sample/" + (profile[1] === "123" ? "frontend/" : "backend/") + "project-" + profile[1],
    settings: DEFAULT_PROFILE_SETTINGS, rules: projectRules(profile[1]),
    role: profile[1] === "789" ? "maintainer" : "developer",
    actingAsSystemManager: profile[1] === "123",
  }));
  if (url.pathname.endsWith("/repository-conventions")) {
    repositoryRequests.push(options?.method ?? "GET");
    return Promise.resolve(Response.json({
      branch: "main", commit: "a".repeat(40),
      files: [
        { path: "AGENTS.md", state: "available", text: "# 仓库说明\n<script>window.repositoryScriptRan = true</script>" },
        { path: "CLAUDE.md", state: url.pathname.startsWith("/api/projects/789/") ? "invalid" : "missing" },
      ],
    }));
  }
  const profileTool = /^\/api\/projects\/(123|456|789)\/profile\/(harvest|output-filter)$/.exec(url.pathname);
  if (profileTool) {
    const projectId = Number(profileTool[1]);
    const role = projectId === 789 ? "maintainer" : "developer";
    if (profileTool[2] === "harvest") return Promise.resolve(Response.json({
      projectId, role, schedulerEnabled: true, runs: [], outcomeCounts: { accepted: 0, rejected: 0, ignored: 0, since },
      state: { projectId, enabled: false, monthTokens: 0, monthlyTokenCap: 100000, runInputTokenCap: 20000, consecutiveFailures: 0 },
    }));
    return Promise.resolve(Response.json({
      projectId, role, readiness: "unavailable", enabled: false, threshold: 0.85, effectiveModel: "fixture",
      since, filtered30d: 0, restored30d: 0, overrideRate: null, sampleCount: 0, samples: [],
    }));
  }
  if (url.pathname === "/api/auth-sources") return Promise.resolve(Response.json({ agents: [], readOnly: true }));
  if (url.pathname === "/api/projects/901/profile") return Promise.resolve(Response.json({
    projectId: 901, settings: DEFAULT_PROFILE_SETTINGS, rules: projectRules("901"), role: "reporter",
  }));
  if (url.pathname === "/api/projects/902/profile") return Promise.resolve(Response.json({ code: "forbidden" }, { status: 403 }));
  if (url.pathname === "/api/projects/123/prompt") return Promise.resolve(Response.json({ prompt: "", canEdit: false }));
  if (url.pathname === "/api/projects/123/review-view/ignore-rules") {
    const saved = { scope: { layer: "project", projectId: 123 }, rules: [], inherited: [inheritedRule], effective: [inheritedRule], readOnly: false };
    if (options?.method === "PUT") {
      const { rules } = JSON.parse(options.body);
      ruleWrites.push(rules);
      return Promise.resolve(ruleWrites.length === 1 ? Response.json({ error: "retry" }, { status: 503 })
        : Response.json({ ...saved, rules, effective: [inheritedRule, { match: rules[0].match, id: "glob:build/**", source: saved.scope }] }));
    }
    if (location.hash === "#ignore-rules") return new Promise(resolve => { releaseIgnore = () => resolve(Response.json(saved)); });
    return Promise.resolve(Response.json(saved));
  }
  if (url.pathname === "/api/review-view/ignore-rules/preview-targets")
    return Promise.resolve(Response.json([ruleTarget]));
  if (url.pathname === "/api/review-view/ignore-rules/preview") {
    ignorePreview = JSON.parse(options.body);
    return Promise.resolve(Response.json({ target: ruleTarget, counts: { ignored: 0, reviewed: 1, generatedByV3: 0 }, files: [
      { fileId: "file", path: "src/index.ts", additions: 3, deletions: 1, generatedByV3: false, ignoredBy: null },
    ] }));
  }
  if (url.pathname === "/api/credentials") return Promise.resolve(Response.json({ credentials: [] }));
  if (url.pathname === "/api/projects/789/credential-bindings") {
    return Promise.resolve(Response.json({ canUnbindOthers: true, bindings: [] }));
  }
  if (url.pathname === "/api/preferences/project/789")
    return Promise.resolve(Response.json({ ...projectPreference, scopeRef: "789", projectPath: "ndx/frontend-engineering/vue-cli-plugins/fe-agent" }));
  if (url.pathname.startsWith("/api/projects/123/credential-bindings")) {
    if (options?.method && options.method !== "GET") credentialWrites.push(options.method);
    return Promise.resolve(Response.json({
      canUnbindOthers: false,
      bindings: ["codex", "claude"].map((agent, index) => ({
        id: agent, credentialId: agent, agent, runnerAgent: agent, effectiveForAgents: [agent],
        label: "sample-" + agent, ownerUsername: index ? "alice" : "bob", ownerGitlabUserId: index ? 42 : 7,
        boundByUserId: index ? 7 : 42, method: "apikey", boundAt: since,
      })),
    }));
  }
  if (url.pathname === "/api/projects/123/review-view/usage")
    return Promise.resolve(Response.json({ view: { taskCount: 0 } }));
  if (url.pathname === "/api/projects/123/test-egress-origins") return Promise.resolve(Response.json({ origins: [], canWrite: true }));
  if (url.pathname === "/api/projects/123/review-visual-verification") {
    const rules = { all: false, promptKeywords: ["visual"], mrKeywords: ["layout"], mrLabels: ["ui"], issueLabels: ["ui-check"] };
    const patch = options?.method === "PUT" ? JSON.parse(options.body) : { mode: null };
    if (options?.method === "PUT") visualWrites.push(patch);
    if (patch.rules && rejectRules) {
      rejectRules = false;
      return Promise.resolve(Response.json({ code: "forbidden" }, { status: 403 }));
    }
    return Promise.resolve(Response.json({ ...projectMode, mode: patch.mode, effectiveRules: patch.rules ?? rules,
      effective: patch.mode === null ? projectMode.effective : { enabled: patch.mode, source: { layer:"project", projectId:123 } } }));
  }
  if (url.pathname === "/api/projects/123/review-auto-resolve") {
    if (options?.method === "PUT") {
      reviewSettingsWrites.push([url.pathname, JSON.parse(options.body)]);
      return Promise.resolve(Response.json({ code: "forbidden" }, { status: 403 }));
    }
    return Promise.resolve(Response.json(projectMode));
  }
  if (url.pathname === "/api/projects/123/review-view" || url.pathname === "/api/projects/123/review-view/timing") {
    if (options?.method === "PUT") {
      const body = JSON.parse(options.body);
      reviewSettingsWrites.push([url.pathname, body]);
      reviewSettings.timing = body.timing;
      reviewSettings.effectiveTiming = body.timing === "inherit" ? reviewSettings.inheritedTiming :
        { timing: body.timing, source: { layer: "project", projectId: 123 } };
    }
    return Promise.resolve(Response.json(reviewSettings));
  }
  if (url.pathname === "/api/preferences/project/123/prompt-language" || url.pathname === "/api/preferences/project/789/prompt-language") {
    if (url.searchParams.has("preview")) {
      languagePreviews++;
      const candidate = url.searchParams.get("preview");
      const selected = candidate === "inherit" ? null : candidate;
      const system = { layer: "system" };
      const group = { layer: "group", groupPath: "sample/moved" };
      const project = { layer: "project" };
      const inherited = { value: "en", source: group };
      return Promise.resolve(Response.json({ layers: [
        { scope: system, promptLanguage: "zh-CN", effective: { value: "zh-CN", source: system } },
        { scope: group, promptLanguage: "en", effective: inherited },
        { scope: project, promptLanguage: selected, effective: selected ? { value: selected, source: project } : inherited },
      ], impact: { changed: selected === promptLanguage ? 0 : 1, unknown: 0 } }));
    }
    if (options?.method === "PUT") {
      languageWrites++;
      const patch = JSON.parse(options.body);
      if (Object.keys(patch).join() !== "promptLanguage") throw new Error("Language save overwrote another setting");
      promptLanguage = patch.promptLanguage;
    }
    return Promise.resolve(Response.json({ promptLanguage, effective: promptLanguage
      ? { value: promptLanguage, source: { layer: "project" } }
      : { value: "en", source: { layer: "group", groupPath: "sample/moved" } } }));
  }
  if (url.pathname === "/api/preferences/project/123") {
    if (options?.method && options.method !== "GET") {
      const patch = JSON.parse(options.body);
      fieldWrites.push([options.method, patch]);
      projectPreference.perAgent.codex.effort = patch.value;
      if (fieldWrites.length === 2) projectPreference.layeredPreferenceEffective = false;
    }
    return Promise.resolve(Response.json(projectPreference));
  }
  if (url.pathname === "/api/preferences/effective") {
    if (url.searchParams.has("groupPath")) return Promise.resolve(new Response(null, { status: 403 }));
    const id = url.searchParams.get("projectId");
    if (id === "789" && location.pathname === "/profile/789/settings")
      return delayedAgent.then(() => Response.json({ ...preference, defaultAgent: { value: "claude", source } }));
    const parent = id === "789" ? "ndx/frontend-engineering/vue-cli-plugins" : id === "123" ? "sample/moved" : "";
    return Promise.resolve(Response.json({ ...preference, groupPathMissing: !parent,
      chain: [{ scopeKind: "project", scopeRef: id },
        ...(parent ? [{ scopeKind: "group", scopeRef: parent }] : []), { scopeKind: "system", scopeRef: null }] }));
  }
  if (url.pathname === "/api/projects/789/settings/effective") return Promise.resolve(Response.json({
    projectPath: "ndx/frontend-engineering/vue-cli-plugins/fe-agent", projectPathSource: "gitlab",
    settings: [
      { key: "reviewView.mode", value: false, source: { layer: "project" } },
      { key: "credential.binding", value: { agent: "claude", status: "none" }, source: { layer: "default" } },
    ],
  }));
  if (url.pathname === "/api/gitlab/connect-config") return Promise.resolve(Response.json({
    botUsername: "fixture-bot", reviewTrigger: "reviewer",
  }));
  if (url.pathname === "/api/token-usage/tasks/" + usageTaskRef && url.searchParams.get("taskId") === "fixture-usage") {
    if (!allowUsageDetails) return Promise.resolve(new Response("private-error", { status: 404 }));
    const requests = ["processed", "rejected", "usage_missing", "unconfirmed", "rejected", "rejected"].map((outcome, index) => ({
      requestRef: String(index).repeat(64), gateway: "substrate_actor", durationMs: index, outcome,
      ...(index === 1 && { rateLimitRetryAt: "2026-12-10T06:21:17.000Z" }),
      ...(index === 4 && { rateLimitRetryAt: null }),
      totalTokens: index === 0 ? 0 : null,
    }));
    return Promise.resolve(Response.json({
      taskRef: usageTaskRef, authorizationSource: "group", backend: "substrate",
      ...(historicalUsage
        ? { sessionStatus: null, sessionRef: null, retryCount: null, expiredAuthorizationCount: null }
        : { sessionStatus: "OPEN", sessionRef: usageSessionRef, retryCount: 2, expiredAuthorizationCount: 1 }),
      status: "COMPLETED", scope: "retained_codex_responses_receipts", requestCount: requests.length, requests,
    }));
  }
  if (url.pathname === "/api/token-usage") {
    const id = url.searchParams.get("projectId");
    const from = url.searchParams.get("from");
    const totals = (totalTokens) => ({ totalTokens, inputTokens: totalTokens, outputTokens: 0, cachedInputTokens: 0 });
    const breakdowns = { model: [], agent: [], actor: [], project: [] };
    if (from === "2026-10-26" && url.searchParams.get("to") === "2026-11-24") {
      reviewReads.push([id, from, "2026-11-24"]);
      if (id === "456") return Promise.resolve(new Response(null, { status: 503 }));
      const reviewView = id === "789" ? {
        generate: { total: totals(1100000), taskCount: 18 },
        autoCompare: { total: totals(300000), taskCount: 6 },
        manualCompare: { total: totals(100000), taskCount: 2 },
      } : Object.fromEntries(["generate", "autoCompare", "manualCompare"].map((key) => [key, { total: totals(0), taskCount: 0 }]));
      return Promise.resolve(Response.json({ period: { reviewView } }));
    }
    if (from) {
      const to = url.searchParams.get("to");
      reads.push(["usage-range", id, from, to]);
      // Open Design 52–54, Shanghai dates. Include Dec 4 and Dec 10 boundary examples.
      const project = id === "789" && from === "2026-12-04" && (to === "2026-12-10" || to === "2026-12-07");
      const short = project && to === "2026-12-07";
      if (project || (!id && from === "2026-12-01" && to === "2026-12-07")) {
        const points = project
          ? [[383480,88,3], [252600,63,1], [386330,134,3], [126300,32,1], [0,0,0], [602010,143,3], [338120,113,4]]
          : [[434420,106,2], [637520,176,5], [200600,63,2], [850280,233,5], [450180,114,3], [759530,238,5], [126300,32,1]];
        const daily = points.slice(0, short ? 4 : 7).map(([tokens,cents,taskCount], index) => ({
          date: "2026-12-" + String(index + (project ? 4 : 1)).padStart(2,"0"),
          taskCount, total: totals(tokens), estimatedCostUsd: cents / 100, unpricedTokens: 0,
        }));
        const row = (key, tokens, cents, projectId) => ({
          key, ...totals(tokens), estimatedCostUsd: cents / 100, unpricedTokens: 0, projectId,
        });
        if (!project) breakdowns.project = [
          row("ndx/frontend-engineering/vue-cli-plugins/fe-agent", 1790710, 486, 789),
          row("ndx/frontend-engineering/apps/admin-console", 981400, 297, 321),
          row("infra/platform/gateway", 587400, 142, 322),
          row("ndx/frontend-engineering/design-system", 99320, 37, 323),
        ];
        const [tokens, estimatedCostUsd, taskCount, completed, failed] = short ? [1148710,3.17,8,6,0] : project ? [2088840,5.73,15,12,1] : [3458830,9.62,23,16,3];
        return Promise.resolve(Response.json({
          period: { total: totals(tokens), estimatedCostUsd, breakdowns, unpricedTokens: 0 },
          operations: { range: { taskCount, completed, failed, successRate: completed / (completed + failed),
            cancelled: taskCount - completed - failed, superseded: 0, active: 0, durationSamples: 0 } },
          byTrigger: short ? [row("MR_ASSIGNED_REVIEW",651920,163), row("MR_REVIEW_VIEW",277190,58), row("SLASH_FIX",219600,96)] : project ? [row("MR_ASSIGNED_REVIEW",1140280,285), row("MR_REVIEW_VIEW",543920,114), row("SLASH_FIX",404640,174)] : [],
          daily, topTasks: [],
        }));
      }
      const longGroups = !id && from === "2026-11-17" && to === "2026-11-21";
      const totalTokens = from === "2026-11-22" || from === "2026-11-25" ? 0 : id === "123" ? 19 : longGroups ? 225 : 24;
      if (longGroups) {
        for (let rank = 1; rank <= 10; rank++) {
          const tokens = 28 - rank;
          const counts = { ...totals(tokens), unpricedTokens: tokens };
          const projectId = rank === 1 ? 456 : rank === 9 ? 123 : 600 + rank;
          const key = rank === 1 || rank === 9 ? "sample/frontend/project-123" : "sample/project-" + rank;
          breakdowns.project.push({ key, projectId, ...counts });
          breakdowns.actor.push({ key: "@actor-" + rank, ...counts });
        }
      } else if (id === null && totalTokens > 0) {
        const key = "sample/frontend/project-123";
        breakdowns.project.push(
          { key, projectId: 123, ...totals(19), unpricedTokens: 19 },
          { key, projectId: 456, ...totals(4), unpricedTokens: 4 },
          { key: "sample/legacy", ...totals(1), unpricedTokens: 1 },
        );
      }
      const failedWithoutUsage = from === "2026-11-25";
      const total = totals(totalTokens);
      const day = { date: from === to || from.startsWith("2026-12-") ? from : from === "2026-01-01" ? "2026-06-15" : "2026-11-19", total, unpricedTokens: totalTokens, taskCount: 2 };
      const outcomes = totalTokens ? { taskCount: 2, completed: 1, failed: 1, successRate: 0.5 }
        : { taskCount: 0, completed: 0, failed: failedWithoutUsage ? 1 : 0, ...(failedWithoutUsage ? { successRate: 0 } : {}) };
      return Promise.resolve(Response.json({
        period: { total, breakdowns, unpricedTokens: totalTokens },
        operations: { range: { ...outcomes, cancelled: 0, superseded: 0, active: 0, durationSamples: 0 } },
        byTrigger: totalTokens ? [{ key: "ISSUE_PLAN", ...total, unpricedTokens: totalTokens }] : [],
        daily: totalTokens ? [day] : [],
        topTasks: id === "123" && from === "2026-11-18" ? [{
          taskId: "fixture-usage", taskRef: usageTaskRef, projectId: 123, projectPath: "sample/frontend/project-123",
          ...total, unpricedTokens: totalTokens, status: "COMPLETED",
        }] : [],
      }));
    }
    reads.push(["usage", id]);
    const generatedAt = "2026-11-24T12:00:00+08:00";
    if (id === "789") {
      const actor = [
        { key: "alice", ...totals(1900000), estimatedCostUsd: 4.4, unpricedTokens: 0 },
        { key: "bob", ...totals(900000), estimatedCostUsd: 2.1, unpricedTokens: 0 },
        { key: "机器人（自动修复）", ...totals(500000), estimatedCostUsd: 1.2, unpricedTokens: 0 },
      ];
      const periods = Object.fromEntries([
        ["day", 1830000, 4.26, "2026-11-24"], ["week", 8130000, 18.92, "2026-11-24"], ["month", 33780000, 78.43, "2026-11-01"],
      ].map(([key, tokens, estimatedCostUsd, date]) => [key, {
        total: totals(tokens), estimatedCostUsd, unpricedTokens: 0, startAt: date + "T00:00:00+08:00", topTasks: [],
        breakdowns: { ...breakdowns, actor: key === "week" ? actor : [] },
      }]));
      const operations = { periods: {
        day: { taskCount: 7, successRate: 0.94, avgDurationMs: 192000 },
        week: { taskCount: 33, successRate: 0.92, avgDurationMs: 211000 },
        month: { taskCount: 134, successRate: 0.91, avgDurationMs: 220000 },
      }, daily: [
        { date: "2026-11-18", completed: 7, failed: 1, other: 1, total: 9 },
        { date: "2026-11-24", completed: 6, failed: 1, other: 0, total: 7 },
      ] };
      return Promise.resolve(Response.json({ generatedAt, periods, operations }));
    }
    const total = totals(id === "123" ? 37 : id === "456" ? 59 : 96);
    const period = { total, breakdowns, unpricedTokens: total.totalTokens, startAt: "2026-11-18T00:00:00+08:00", topTasks: [] };
    return Promise.resolve(Response.json({ generatedAt, periods: { day: period, week: period, month: period } }));
  }
  if (url.pathname === "/api/gitlab/projects/connect-status") {
    reads.push(["connection", JSON.parse(options.body).projectIds]);
    return Promise.resolve(Response.json({ projects: [{ id: 123, status: "configured", missing: [], botAccessLevel: 30 }] }));
  }
  if (url.pathname === "/api/projects/connected") directoryQueries.push(url.search);
  if (url.pathname === "/api/projects/connected" && directoryQueries.length === 1) {
    return Promise.resolve(Response.json({ pathsPending: true, projects: [{ projectId: 123 }, { projectId: 456 }] }));
  }
  if (url.pathname === "/api/projects/connected" && directoryQueries.length === 2) {
    return new Promise(resolve => { releasePaths = () => resolve(Response.json({
      projects: [{ projectId: 123, path: "sample/frontend/project-123" }, { projectId: 456 }], pathsPending: true,
    })); });
  }
  if (url.pathname === "/api/projects/connected") return Promise.resolve(Response.json({
    projects: [
      { projectId: 123, path: "sample/frontend/project-123" },
      { projectId: 456, path: "sample/backend/project-456" },
    ],
  }));
  if (url.pathname === "/api/credential-targets") return Promise.resolve(Response.json({
    targets: [{ kind: "project", ref: "123", label: "sample/frontend/project-123", accessLevel: 30, bindingCount: 0 }],
    truncated: false,
  }));
  if (url.pathname === "/api/task-groups") return Promise.resolve(Response.json({ groups: [] }));
  return Promise.resolve(Response.json({ error: "Fixture endpoint unavailable" }, { status: 404 }));
};
createRoot(document.getElementById("root")).render(<BrowserRouter>
  <Link style={{ position: "absolute", clipPath: "inset(50%)" }} to="/profile/456/usage">Other project usage</Link>
  <Link style={{ position: "absolute", clipPath: "inset(50%)" }} to="/profile/789/usage">Design project usage</Link>
  <Link style={{ position: "absolute", clipPath: "inset(50%)" }} to="/profile/123/settings">Edit project preferences</Link>
  <Link hidden id="old-project" to="/settings/project?scope=project%3A123&label=untrusted#ignore-rules"
    state={{ settingsReturn: { pathname: "/dashboard", search: "?from=2026-11-17&to=2026-11-21" } }}>Bookmark</Link>
  <Link hidden id="old-reporter" to="/settings/project?scope=project%3A901#skill-binding">Reporter</Link>
  <Link hidden id="old-denied" to="/settings/project?scope=project%3A902">Denied</Link>
  <Link hidden id="developer-queue" to="/profile/456/queue">Review suggestions</Link>
  <Link hidden id="reporter-queue" to="/profile/901/queue">Read suggestions</Link>
  <Link hidden id="maintainer-rules" to="/profile/789/rules">Manage conventions</Link>
  <Link hidden id="old-connect" to="/settings/project#project-connection">Repositories</Link>
  <App />
</BrowserRouter>);

const summary = () => document.querySelector(".project-summary");
const projectTab = (label) => [...document.querySelectorAll('nav[aria-label="项目主页"] a')].find((item) => item.textContent === label);
async function waitFor(check, description) {
  const deadline = performance.now() + 5000;
  while (!check()) {
    if (performance.now() >= deadline) throw new Error(description);
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
}

async function capture(page) {
  const response = await fetch("/star-visual/" + page);
  if (!response.ok) throw new Error(await response.text());
}

async function exerciseConventions() {
  const title = "新增行为需补回归测试";
  const discussion = "https://example.com/project/-/merge_requests/21#note_4";
  for (const scopeRef of ["456", "789", "901"]) suggestions.set(scopeRef, {
    id: "suggestion-" + scopeRef, seq: 7, version: 3, scopeKind: "project", scopeRef,
    title, body: "覆盖新增分支", strength: "should", category: "test", status: "candidate", origin: "harvest_comment",
    languages: [], triggers: ["review"], pathGlobs: [], examples: {}, pinned: false,
    injectCount: 0, citeCount: 0, acceptCount: 0, rejectCount: 0, createdAt: since, updatedAt: since,
    evidence: [{ id: "note-4", kind: "mr_note", authorUsername: "sam", mergeRequestIid: 21, url: discussion,
      quote: "请补充边界用例", observedAt: since }],
  });
  suggestions.set("789:8", { ...suggestions.get("789"), id: "suggestion-789:8", seq: 8, title: "禁止覆盖既有快照" });
  const candidate = () => document.querySelector('.pp-qcard[data-seq="7"]');
  const review = async (previous) => {
    await waitFor(() => candidate() !== previous && candidate()?.textContent.includes(title), "Suggestion did not load");
    if (!candidate().innerText.includes("来源：人工评论") || !candidate().innerText.includes("MR 评论 · sam")
      || candidate().querySelector("q")?.innerText !== "请补充边界用例" || candidate().querySelector(".pp-ev a")?.href !== discussion)
      throw new Error("Suggestion lost its source or discussion before confirmation");
  };
  for (const role of ["reporter", "developer"]) {
    const previous = candidate();
    document.querySelector("#" + role + "-queue").click();
    await review(previous);
    if (!candidate().innerText.includes("需要 Maintainer 确认") || candidate().querySelector(".pp-qact :is(button, a, select)"))
      throw new Error(role + " was allowed to decide a suggestion");
  }

  document.querySelector("#maintainer-rules").click();
  const repository = () => document.querySelector(".profile-repository-conventions");
  const invalid = () => repository()?.textContent.includes("CLAUDE.md · 文件不是可预览的文本");
  await waitFor(invalid, "Invalid repository file looked missing");
  if (document.querySelector(".pp-table .pp-row") || !repository().textContent.includes("默认分支 main · aaaaaaaaaaaa")
    || repository().querySelector("textarea, input, button, [contenteditable=true]"))
    throw new Error("Repository source was editable or suggestion was already active");
  document.querySelector('nav[aria-label="项目约定"] a[href="/profile/789/queue"]').click();
  await review();
  if (conventionWrites.length) throw new Error("Reviewing a suggestion triggered a write");
  const second = () => document.querySelector('.pp-qcard[data-seq="8"]');
  const reason = second().querySelector('select[aria-label="驳回原因"]');
  reason.value = "其他…";
  reason.dispatchEvent(new Event("change", { bubbles: true }));
  const explain = () => second().querySelector('input[aria-label="驳回原因说明"]');
  const reject = second().querySelector(".pp-qact .danger-button");
  await waitFor(() => explain() && reject.disabled, "Missing reason did not prevent rejection");
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(explain(), "  只适用于测试分支  ");
  explain().dispatchEvent(new Event("input", { bubbles: true }));
  await waitFor(() => !reject.disabled, "Supplied reason did not enable rejection");
  reject.click();
  await waitFor(() => !second() && candidate() && document.body.textContent.includes("P-8 已驳回"), "Rejection affected the wrong rule");
  const queueTab = label => [...document.querySelectorAll(".pp-queue-tabs button")].find(node => node.textContent.includes(label));
  queueTab("已驳回").click();
  await waitFor(() => second()?.innerText.includes("驳回原因：只适用于测试分支") &&
    second().querySelector(".pp-ev a")?.href === discussion && !candidate(), "Rejection lost its reason or source");
  queueTab("待确认").click();
  await review();
  const confirm = [...candidate().querySelectorAll(".pp-qact button")].find(button => button.textContent.includes("确认生效"));
  if (!confirm || confirm.disabled) throw new Error("Maintainer cannot confirm the reviewed suggestion");
  confirm.click();
  await waitFor(() => !candidate() && document.body.textContent.includes("已生效"), "Confirmation did not leave the queue");
  projectTab("项目约定").click();
  await waitFor(() => invalid() && document.querySelector(".pp-row")?.innerText.includes(title), "Confirmed rule did not become active");
  if (!document.querySelector(".pp-row").innerText.includes("人工评论") || !repository().querySelector("pre")?.textContent.includes("# 仓库说明"))
    throw new Error("Confirming the suggestion lost its origin or changed the repository text");
}

async function exerciseIgnoreRules() {
  const q = selector => document.querySelector("#ignore-rules " + selector);
  const button = label => [...document.querySelectorAll("#ignore-rules button")].find(el => el.textContent.includes(label));
  await waitFor(() => releaseIgnore && q('[role="status"]'), "Missing pending rules");
  releaseIgnore();
  await waitFor(() => q('[data-testid="ignore-rules-own"]')?.checkVisibility() && button("在本层取消"),
    "Project ignore rules were not available in place");
  if (!q("summary").textContent.includes("本项目 0 条") || !q(".ignore-rules-layer").textContent.includes("还没有规则"))
    throw new Error("Unexpected empty or inherited state");
  button("在本层取消").click();
  await waitFor(() => button("撤销取消") && q(".ignore-rules-savebar"), "Inherited cancellation missing");
  button("撤销取消").click();
  await waitFor(() => button("在本层取消") && !q(".ignore-rules-savebar"), "Inherited cancellation stuck");
  button("新增规则").click();
  await waitFor(() => q(".ignore-rules-add input"), "Missing add form");
  const setInput = (label, value) => {
    const input = q('.ignore-rules-add [aria-label="' + label + '"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  setInput("路径模式", "build/**");
  setInput("说明", "由构建生成");
  await new Promise(requestAnimationFrame);
  const confirm = window.confirm;
  let prompted = false;
  window.confirm = () => { prompted = true; return false; };
  q("summary").click();
  window.confirm = confirm;
  if (!prompted || !q(".ignore-rules-add")?.checkVisibility()) throw new Error("Lost a pending new rule");
  button("添加规则").click();
  await waitFor(() => q(".ignore-rules-counts") && ignorePreview?.rules[0]?.match.pattern === "build/**", "Missing draft preview");
  if (ignorePreview.viewId !== ruleTarget.viewId || ignorePreview.scope.projectId !== 123 || ruleWrites.length)
    throw new Error("Wrong preview scope or early save");
  q(".ignore-rules-counts").click();
  await waitFor(() => q(".ignore-rules-block")?.checkVisibility(), "Cannot expand file preview");
  q("details.ignore-rules-block summary").click();
  if (!q(".ignore-rules-file")?.textContent.includes("src/index.ts")) throw new Error("Missing reviewed files");
  q(".ignore-rules-counts").click();
  document.querySelector('.scope-rail [aria-controls="ignore-rules"]').click();
  for (const theme of ["light", "dark"]) {
    if (document.documentElement.dataset.theme !== theme)
      document.querySelector(".topbar [aria-label='切换到" + (theme === "dark" ? "深色" : "浅色") + "主题']").click();
    await waitFor(() => document.documentElement.dataset.theme === theme, "Ignore rules theme did not switch");
    await new Promise(requestAnimationFrame);
    await Promise.allSettled(document.getAnimations().filter(a => a instanceof CSSTransition).map(a => a.finished));
    await capture("project-ignore-" + theme);
  }
  button("保存").click();
  await waitFor(() => q('[role="alert"]') && !button("保存").disabled, "Missing retry after failed save");
  if (q('[aria-label="路径模式"]').value !== "build/**") throw new Error("Lost failed draft");
  button("保存").click();
  await waitFor(() => q(".agent-auth-feedback.ok") && q("summary").textContent.includes("本项目 1 条"), "Save receipt missing");
  if (ruleWrites.length !== 2 || ruleWrites[1].length !== 1 || ruleWrites[1][0].note !== "由构建生成")
    throw new Error("Save changed the selected layer");
  q("summary").click();
  await waitFor(() => !q(".ignore-rules-card") && document.activeElement === q("summary"), "Bookmark reopened after collapse");
}

async function applyDates(from, to) {
  const dateInputs = [...document.querySelectorAll('.token-custom-range input[type="date"]')];
  const setDate = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
  for (const [input, date] of dateInputs.map((input, index) => [input, [from, to][index]])) {
    setDate.call(input, date);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }
  await new Promise((resolve) => requestAnimationFrame(resolve));
  document.querySelector('.token-custom-range button[type="submit"]').click();
}

async function checkCredentialRecovery() {
  const originalFetch = window.fetch;
  const healthy = { id: "healthy", label: "Primary", ownerGitlabUserId: 42, ownerUsername: "alice",
    method: "oauth", agent: "codex", createdAt: since, updatedAt: since, verifiedOk: true };
  const stopped = { ...healthy, id: "stopped", label: "Secondary", verifiedOk: false,
    disabledReason: "ax_backend_stopped_without_auth_sync" };
  const foreign = { ...stopped, id: "foreign", ownerGitlabUserId: 7, ownerUsername: "bob" };
  const bindings = [healthy, stopped, foreign].map(row => ({
    ...row, id: "binding-" + row.id, credentialId: row.id, runnerAgent: row.agent,
    primary: row === healthy, effective: row === healthy, projectFallback: row === foreign,
    targetKind: "project", targetRef: "123", boundByUserId: 42, boundAt: since,
  }));
  let removed = false;
  const requests = [];
  window.fetch = (input, options) => {
    const { pathname } = new URL(input, location.origin);
    if (pathname.startsWith("/api/credentials") || pathname.startsWith("/api/projects/123/credential-bindings")) {
      if (options?.method && options.method !== "GET") requests.push(pathname);
      if (pathname === "/api/credentials") return Promise.resolve(Response.json({ credentials: removed ? [healthy] : [healthy, stopped] }));
      if (pathname === "/api/projects/123/credential-bindings")
        return Promise.resolve(Response.json({ bindings, canUnbindOthers: false }));
    }
    return originalFetch(input, options);
  };
  try {
    const origin = "/profile/123/settings?from=project#credentials";
    history.pushState(null, "", origin);
    window.dispatchEvent(new PopStateEvent("popstate"));
    const links = () => document.querySelectorAll('#credentials .credential-actions a[href="/settings/credentials"]');
    await waitFor(() => links().length, "Missing recovery link for my unavailable credential");
    if (links().length !== 1 || !links()[0].closest("li").textContent.includes("Secondary") ||
        !document.querySelector("#credentials .credential-order").textContent.includes("@bob"))
      throw new Error("Credential recovery was offered on another owner's or a healthy row");
    links()[0].click();
    await waitFor(() => document.activeElement?.dataset.testid === "cred-row-stopped", "Recovery did not focus the exact personal credential");
    if (!document.querySelector('[data-testid="cred-login-stopped"]:enabled') || location.search || location.hash)
      throw new Error("Missing existing login action or credential exposed in URL");
    const back = document.querySelector(".settings-return");
    if (back?.getAttribute("href") !== origin) throw new Error("Recovery lost the project, query or section");
    back.click();
    await waitFor(() => links().length, "Could not return to project credential settings");
    // The target disappears between viewing the binding and opening the personal list.
    removed = true;
    links()[0].click();
    await waitFor(() => document.querySelector('[data-testid="cred-row-healthy"]'), "Missing remaining personal credential");
    await new Promise(resolve => requestAnimationFrame(resolve));
    if (document.querySelector('[data-testid="cred-row-stopped"]') || document.activeElement?.closest(".cred-row") || requests.length)
      throw new Error("Recovery fell back to another credential or issued a write");
  } finally {
    window.fetch = originalFetch;
  }
}

async function checkUsageSession(href) {
  const task = { id: "fixture-usage", agent: "codex", status: "COMPLETED", trigger: "SLASH_REVIEW",
    mergeRequest: { iid: 10, title: "Review table columns" },
    createdAt: since, updatedAt: since, project: { id: 123, pathWithNamespace: "sample/frontend/project-123" } };
  const other = { ...task, id: "fixture-other", mergeRequest: { iid: 11, title: "Review table filters" } };
  const groups = [task, other].map(latestTask => ({
    key: "mr:123:" + latestTask.mergeRequest.iid, kind: "mr", ...latestTask.mergeRequest, project: task.project,
    latestTask, taskCount: 1, expandable: false, lastActivityAt: since,
  }));
  const originalFetch = window.fetch;
  const OriginalSocket = window.WebSocket;
  let opening, terminalRequests = 0;
  window.fetch = (input, options) => {
    const { pathname: path, searchParams } = new URL(input, location.origin);
    if (path === "/api/task-groups" && searchParams.get("project") === "123")
      return Promise.resolve(Response.json({ groups, statusCounts: { all: 2, completed: 2, running: 0, failed: 0, blocked: 0 } }));
    if (path === "/api/tasks/fixture-other") return Promise.resolve(Response.json({
      task: other, logs: [], auditEvents: [], skills: [], sessionTerminalOpen: true,
    }));
    if (path === "/api/tasks/fixture-usage") return Promise.resolve(Response.json({
      task, logs: [], auditEvents: [], skills: [], sessionTerminalOpen: true, session: opening,
    }));
    if (path.startsWith("/api/tasks/") && path.includes("/session")) terminalRequests++;
    return originalFetch(input, options);
  };
  window.WebSocket = class extends OriginalSocket {
    constructor(...args) { terminalRequests++; super(...args); }
  };
  const browse = url => {
    history.pushState(null, "", url);
    window.dispatchEvent(new PopStateEvent("popstate"));
  };
  const notice = () => document.querySelector('[data-testid="usage-session"][role="status"]')?.textContent;
  // Revisit the same link after close and after a later opening reused the row ID.
  for (const [sessionRef, status, expected] of [
    [usageSessionRef, "OPEN", "已打开"], [usageSessionRef, "CLOSED", "已关闭"],
    ["c".repeat(16), "OPEN", "这次会话已结束或已被替换"],
  ]) {
    opening = { id: "retained-opening", sessionRef, status, gitlabUsername: "alice", expiresAt: "2099-01-01T00:00:00Z" };
    if (sessionRef === usageSessionRef) browse(href);
    else history.back();
    await waitFor(() => notice()?.includes(expected), "Usage link did not show " + expected);
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    if (notice().includes("我的终端会话") !== (sessionRef === usageSessionRef)) throw new Error("Usage linked to a different opening");
    if (terminalRequests || document.querySelector(".webtty")) throw new Error("Inspecting usage started a terminal");
    if (status === "CLOSED") {
      // The linked task can still use its terminal tab on request, without reopening the session.
      document.querySelector("#task-detail-tab-terminal").click();
      await waitFor(() => document.querySelector(".terminal-session-actions")?.textContent.includes("重新开启会话"),
        "The usage link blocked a manual tab selection");
      // Leave another task on its terminal tab before going back to the replaced session.
      const otherRow = () => document.querySelector('[data-task-id="fixture-other"]');
      await waitFor(otherRow, "Missing second task in the project queue");
      otherRow().click();
      await waitFor(() => document.querySelector(".detail-title h2")?.textContent === other.mergeRequest.title,
        "The queue did not select the second task");
      if (new URL(location.href).searchParams.has("session")) throw new Error("Session link followed a queue selection");
      document.querySelector("#task-detail-tab-terminal").click();
      await waitFor(() => document.querySelector(".terminal-session-actions button")?.textContent === "开启会话",
        "The other task did not keep the manually selected terminal tab");
    } else browse("/tasks");
    await waitFor(() => !notice(), "Leaving the task retained its session notice");
  }
  window.fetch = originalFetch;
  window.WebSocket = OriginalSocket;
}

try {
  await waitFor(() => summary()?.textContent.includes("test-default") && document.body.textContent.includes("37"), "Direct project usage did not load");
  await applyDates("2026-11-18", "2026-11-21");
  await waitFor(() => document.querySelector('[aria-label="区间用量"]')?.textContent.includes("50.0%"), "Project range summary did not load");
  const hasRange = document.querySelector('.token-range-result [role="status"]').textContent.includes("2026-11-18 至 2026-11-21");
  const unknownPrice = document.querySelector('[aria-label="区间指标"]').textContent.includes("无法估算");
  await capture("project-usage");
  await applyDates("2026-11-21", "2026-11-18");
  await waitFor(() => document.querySelector('.token-custom-range ~ [role="alert"]'), "Inverted dates were not rejected");
  const keepsValidReport = document.querySelector('[aria-label="区间指标"]').textContent.includes("19");
  const first = summary();
  if (!first.querySelector('a[title="sample/moved"]') || first.querySelector('a[title="sample/frontend"]'))
    throw new Error("Project breadcrumbs used the last task's namespace after a transfer");
  const defaults = first.querySelector("details");
  defaults.querySelector("summary").click();
  if (!defaults.open || !defaults.innerText.includes("test-default") || !defaults.innerText.includes("群组 sample")) {
    throw new Error("Project default model and its source should expand together");
  }
  defaults.querySelector("summary").click();
  const pressed = (container) => container.querySelector(".project-star").getAttribute("aria-pressed");
  await waitFor(() => !first.querySelector(".project-star").disabled, "Project header star did not load");
  first.querySelector(".project-star").click();
  await waitFor(() => pressed(first) === "true", "Project detail could not add a star");
  const tabs = [];
  for (const [tab, path, content] of [
    ["项目约定", "/rules", "还没有规则"], ["设置", "/settings", "运行偏好"],
    ["接入", "/connection", "已配置"], ["概览", "", "评审偏好"], ["用量", "/usage", "37"],
  ]) {
    projectTab(tab).click();
    await waitFor(() => location.pathname === "/profile/123" + path && document.body.textContent.includes(content), tab + " did not load");
    if (path === "/settings")
      await waitFor(() => document.querySelector("#defaults .group-setting-list"), "Project settings rows did not load");
    await capture("project-wide-" + (path.slice(1) || "overview"));
    if (path === "/rules") {
      await waitFor(() => document.querySelector('.profile-repository-conventions summary'), "Repository conventions did not load");
      document.querySelector('.profile-repository-conventions summary').click();
      const card = document.querySelector('.profile-repository-conventions');
      if (!card.querySelector("details").open || !card.textContent.includes("来自仓库文件")
        || !card.textContent.includes("CLAUDE.md · 未找到") || window.repositoryScriptRan) {
        throw new Error("Repository conventions did not show literal read-only text and missing state");
      }
      const conventionPage = (page) => document.querySelector('nav[aria-label="项目约定"] a[href="/profile/123/' + page + '"]');
      conventionPage("conventions").click();
      const conventionOverview = () => document.querySelector('[aria-label="约定概览"]');
      await waitFor(() => location.pathname === "/profile/123/conventions" && conventionOverview(), "Convention overview did not load");
      conventionOverview().querySelector('a[href="/profile/123/queue"]').click();
      await waitFor(() => location.pathname === "/profile/123/queue" && document.querySelector(".pp-queue-tabs"), "Candidate navigation did not load");
      if (conventionPage("queue").getAttribute("aria-current") !== "page") throw new Error("Candidate route not marked current");
      history.back();
      await waitFor(() => location.pathname === "/profile/123/conventions" && conventionOverview(), "Back did not return to convention overview");
    }
    tabs.push([path, summary() === first && first.textContent.includes("sample/frontend/project-123")]);
    if (path === "") {
      await waitFor(() => document.body.textContent.includes("输出侧过滤"), "Project overview controls did not load");
      if (!summary().querySelector(".project-summary-facts")?.textContent.includes("已配置"))
        throw new Error("An explicit check should persist within the same project");
      await capture("project-detail");
    }
  }
  document.querySelector('a[href="/profile/456/usage"]').click();
  await waitFor(() => summary()?.textContent.includes("sample/backend/project-456") && document.body.textContent.includes("59"), "Second project usage did not load");
  await waitFor(() => document.querySelector('.project-usage-overview [role="alert"]')?.textContent.includes("无法读取审查视图用量"),
    "The scoped review failure did not leave the current project overview readable");
  if (summary().querySelector('a[title]') || summary().textContent.includes("已配置"))
    throw new Error("Unknown parent or new project inherited the previous links or connection status");
  const scoped = !summary().textContent.includes("sample/frontend/project-123") &&
    document.querySelector('.project-usage-overview .token-period-grid').textContent.includes("59");
  summary().querySelector('a[href="/projects"]').click();
  const catalogLink = () => document.querySelector('.project-tree a[href="/profile/123"]');
  const unnamed = () => document.querySelector('.project-tree a[href="/profile/456"]');
  await waitFor(() => catalogLink()?.textContent === "项目 #123" && unnamed()?.textContent === "项目 #456" && releasePaths,
    "The project directory blocked on path enrichment");
  const filter = document.querySelector(".project-directory-tools input");
  const typeFilter = value => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(filter, value);
    filter.dispatchEvent(new Event("input", { bubbles: true }));
  };
  typeFilter("123");
  await waitFor(() => catalogLink() && !unnamed(), "Pending project could not be filtered by ID");
  releasePaths();
  await waitFor(() => catalogLink()?.title === "sample/frontend/project-123", "Project name did not fill in");
  if (filter.value !== "123" || unnamed() || pressed(catalogLink().closest("tr")) !== "true")
    throw new Error("Path lookup reset the search or star");
  typeFilter("");
  await waitFor(() => unnamed()?.textContent === "项目 #456", "Unmatched project lost its ID");
  if (JSON.stringify(directoryQueries) !== JSON.stringify(["", "?followup=paths"]))
    throw new Error("Expected one foreground read and one path follow-up, received " + JSON.stringify(directoryQueries));
  const catalogRow = catalogLink().closest("tr");
  const group = catalogRow.previousElementSibling?.querySelector('button[title="sample/frontend"]');
  const catalog = group?.getAttribute("aria-expanded") === "true" && group.textContent.includes("frontend");
  const catalogSharedStar = pressed(catalogRow) === "true";
  await waitFor(() => !document.querySelector(".target-picker [aria-busy='true']"), "Project picker did not settle");
  if (document.body.textContent.includes("Fixture endpoint unavailable")) throw new Error("Catalog contains a fixture-only error");
  await capture("project-list");
  catalogRow.querySelector(".project-star").click();
  await waitFor(() => pressed(catalogRow) === "false", "Project list could not remove a star");
  catalogLink().click();
  await waitFor(() => location.pathname === "/profile/123" && summary()?.textContent.includes("sample/frontend/project-123"), "Catalog project link did not open the matching project");
  const starRemoved = pressed(summary()) === "false";
  document.querySelector('.nav-list a[href="/dashboard"]').click();
  await waitFor(() => document.querySelector('.token-custom-range input[name="from"]'), "Global usage filters did not load");
  await applyDates("2026-11-18", "2026-11-21");
  await waitFor(() => document.querySelector('[aria-label="区间指标"]')?.textContent.includes("24"), "Global usage range did not load");
  const trendRows = () => [...document.querySelectorAll('.token-trend-panel tbody tr')].map((row) =>
    [...row.children].map((cell) => cell.textContent.trim()));
  await waitFor(() => document.querySelector('.token-trend-panel canvas'), "The sparse trend did not render");
  const sparseTrend = trendRows().map(([date, tokens, , cost]) => [date, tokens, cost]);
  await capture("global-usage");
  await capture("sparse-trend");
  await applyDates("2026-12-15", "2026-12-15");
  await waitFor(() => trendRows()[0]?.[0] === "2026-12-15" && trendRows().length === 1, "The single-day trend did not keep its date");
  const singleTrend = trendRows()[0].slice(0, 2);
  await capture("single-trend");
  await applyDates("2026-01-01", "2026-12-31");
  await waitFor(() => trendRows()[0]?.[0].startsWith("2026-01-01"), "The long trend did not keep its initial date");
  const longPoints = trendRows();
  const longTrend = [longPoints[0][0].slice(0, 10), longPoints.at(-1)[0].slice(-10),
    longPoints.length <= 40, longPoints.reduce((sum, point) => sum + Number(point[1]), 0)];
  await capture("long-trend");
  await applyDates("2026-11-22", "2026-11-23");
  await waitFor(() => document.querySelector('.token-range-empty'), "The date range did not show an empty card");
  const isolatedEmpty = !document.querySelector('[aria-label="区间指标"]');
  await capture("empty-usage");
  await applyDates("2026-11-25", "2026-11-26");
  await waitFor(() => document.querySelector('[aria-label="区间指标"]')?.textContent.includes("0.0%"), "A failure without usage disappeared into the empty state");
  await applyDates("2026-11-18", "2026-11-21");
  const projectUsageLink = (id) => document.querySelector('.token-project-usage-link[href^="/profile/' + id + '/usage?"]');
  await waitFor(() => projectUsageLink(123) && projectUsageLink(456), "The dated project links were not rendered");
  const fromGlobal = projectUsageLink(123);
  const originalRange = "?from=2026-11-18&to=2026-11-21";
  if (fromGlobal.search !== originalRange || projectUsageLink(456).search !== originalRange ||
      !fromGlobal.textContent.includes("#123") || !projectUsageLink(456).textContent.includes("#456") ||
      [...document.querySelectorAll('.token-breakdown-card li')].find((row) => row.textContent.includes("legacy"))?.querySelector("a")) {
    throw new Error("A reused project path or a legacy row lost its link identity");
  }
  await capture("dated-project-link");
  const entriesBeforeProject = reads.length;
  fromGlobal.click();
  await waitFor(() => location.pathname === "/profile/123/usage" && location.search === originalRange &&
    document.querySelector('[aria-label="区间指标"]')?.textContent.includes("19"), "The link did not auto-load the same dates for project 123");
  const linkedDates = [...document.querySelectorAll('.token-custom-range input[type="date"]')].map((input) => input.value);
  const linkedReads = reads.slice(entriesBeforeProject).sort(([kindA], [kindB]) => kindA.localeCompare(kindB));
  await capture("dated-project-report");
  const detailsButton = document.querySelector('.token-top-table button[aria-label="查看任务 fixture-usage 的执行记录"]');
  detailsButton.click();
  const evidence = () => document.querySelector('.token-task-details section[aria-label="任务执行记录"]');
  const receiptRows = () => evidence()?.querySelectorAll(".token-task-requests tbody > tr");
  await waitFor(() => detailsButton.getAttribute("aria-expanded") === "true", "Task row did not expand");
  await waitFor(() => evidence() || document.querySelector(".token-task-details [role='alert']"),
    "Task usage records did not load");
  if (receiptRows()?.length !== 6) throw new Error("Missing task usage receipts");
  const usageBody = evidence().textContent;
  const taskLink = evidence().querySelector('a[href="/tasks?task=fixture-usage&project=123"]');
  const sessionLink = () => evidence()?.querySelector('a[href*="session="]');
  if (["启动授权来源 群组", "我的终端会话 已打开", "重试 2", "派发前授权到期 1", "用量未知 1"].some(text => !usageBody.includes(text)) ||
      usageBody.includes("0".repeat(64)) || taskLink?.target !== "_blank" ||
      sessionLink()?.textContent.trim() !== "查看我的会话" || sessionLink().target !== "_blank" ||
      sessionLink().href !== taskLink.href + "&session=" + usageSessionRef ||
      receiptRows()[0].querySelector("td:last-child").textContent !== "0") {
    throw new Error("Missing scoped task evidence or unknown and zero values confused");
  }
  const sessionHref = sessionLink().href;
  const outcome = evidence().querySelector("select");
  outcome.value = "rejected";
  outcome.dispatchEvent(new Event("change", { bubbles: true }));
  await waitFor(() => receiptRows()?.length === 3, "Rate-limited attempts left the rejected filter");
  const rejected = evidence().querySelector(".token-task-requests tbody");
  if (!rejected.textContent.includes("上游拒绝") || !rejected.textContent.includes("模型限流 · 重试时间未知") ||
      rejected.querySelector("time")?.dateTime !== "2026-12-10T06:21:17.000Z") {
    throw new Error("The gateway retry hint was hidden or inferred for another rejection");
  }
  outcome.value = "usage_missing";
  outcome.dispatchEvent(new Event("change", { bubbles: true }));
  await waitFor(() => receiptRows()?.length === 1 &&
    evidence().querySelector(".token-task-requests tbody").textContent.includes("用量未知"), "Receipt result filter was not applied");
  historicalUsage = true;
  window.dispatchEvent(new Event("focus"));
  await waitFor(() => evidence()?.textContent.includes("重试 未记录") &&
    evidence().textContent.includes("派发前授权到期 未记录") && !sessionLink(),
    "Historical task invented counts or kept a stale session link");
  if (location.search !== originalRange || document.querySelector(".token-custom-range-dimension select").value !== "trigger" ||
      receiptRows().length !== 1 || receiptRows()[0].querySelector("td:last-child").textContent !== "未知") {
    throw new Error("Drilling into a task changed dates, project dimension or missing usage");
  }
  allowUsageDetails = false;
  window.dispatchEvent(new Event("focus"));
  await waitFor(() => document.querySelector('.token-task-details [role="alert"]') && !evidence(),
    "Revoked task receipts stayed in the DOM");
  if (document.body.textContent.includes("private-error")) throw new Error("Raw provider error was exposed");
  detailsButton.click();
  [...document.querySelectorAll('.token-range-result button')].find((item) => item.textContent === "返回周期概览").click();
  await waitFor(() => location.search === "" && document.body.textContent.includes("37") &&
    !document.querySelector('[aria-label="区间用量"]'), "Reset did not return the deep-linked project to the overview");
  const overviewReads = reads.length;
  document.querySelector('a[href="/profile/789/usage"]').click();
  const projectOverview = () => document.querySelector('[aria-label="项目用量概览"]');
  await waitFor(() => projectOverview()?.querySelector(".token-review-view-card")?.textContent.includes("1.1M") &&
    projectOverview().querySelector(".token-trend-card canvas"), "The design project did not load its scoped overview and throughput");
  const overview = projectOverview();
  const totalsInHeadlines = [...overview.querySelectorAll(".token-period-headline strong")].map((node) => node.textContent);
  const exactReviewDates = overview.querySelector(".token-review-view-card header").textContent.includes("2026-10-26 至 2026-11-24");
  const reviewParts = [...overview.querySelectorAll(".token-review-view-card li")].map((node) => node.querySelector(".token-row-label").textContent);
  const actors = [...overview.querySelectorAll(".token-breakdown-card:not(.token-review-view-card) .token-row-label")].map((node) => node.textContent);
  const throughput = overview.querySelector(".token-trend-card header").textContent.includes("近 7 天共 16 个任务");
  const designReads = reads.slice(overviewReads);
  if (reviewReads.some(([id]) => !["123", "456", "789"].includes(id))) {
    throw new Error("A project overview sent an unscoped review usage request");
  }
  await capture("project-overview");
  await capture("project-throughput");
  for (const [name, from, to, rate] of [
    ["phase4-project", "2026-12-04", "2026-12-10", "92.3%"],
    ["phase4-project-short", "2026-12-04", "2026-12-07", "100.0%"],
    ["phase4-global", "2026-12-01", "2026-12-07", "84.2%"],
  ]) {
    if (name === "phase4-global") {
      document.querySelector('.nav-list a[href^="/dashboard"]').click();
      await waitFor(() => location.pathname === "/dashboard" && !document.querySelector(".project-summary") &&
        location.search === "?from=2026-12-04&to=2026-12-07" && trendRows()[0]?.[0] === "2026-12-04",
        "Global usage lost the applied project dates");
    }
    await applyDates(from, to);
    await waitFor(() => document.querySelector('[aria-label="区间指标"]')?.textContent.includes(rate) &&
      trendRows().length === (name === "phase4-project-short" ? 4 : 7) && document.querySelector(".token-trend-panel canvas"), "Expected priced days for " + name);
    if (location.search !== "?from=" + from + "&to=" + to) throw new Error("Applied dates unavailable in the URL");
    const details = document.querySelector(".token-range-data");
    details.querySelector("summary").click();
    if (!details.open || !details.querySelector("td").getBoundingClientRect().width) throw new Error("Trend data did not expand");
    details.querySelector("summary").click();
    if (name === "phase4-project" && !document.querySelector(".token-breakdown-card")?.textContent.includes("MR 指派评审")) {
      throw new Error("Trigger names were missing from the project breakdown");
    }
    await capture(name);
    if (name === "phase4-project") {
      const search = location.search;
      const assertUsage = () => waitFor(() => location.pathname === "/profile/789/usage" && location.search === search &&
        document.querySelector('[aria-label="区间指标"]')?.textContent.includes(rate), "Return lost project usage dates");
      const crumbs = [...summary().querySelectorAll('.group-crumbs a[title]')];
      const groups = ["ndx", "ndx/frontend-engineering", "ndx/frontend-engineering/vue-cli-plugins"];
      if (crumbs.length !== groups.length || crumbs.some((entry, i) => entry.title !== groups[i] ||
        new URLSearchParams(entry.search).get("scope") !== "group:" + groups[i])) throw new Error("Wrong group chain");
      crumbs[1].click();
      await waitFor(() => document.querySelector("#group-title")?.textContent === "frontend-engineering",
        "The ancestor link opened the wrong group");
      document.querySelector(".topbar-copy .settings-return").click();
      await assertUsage();
      if (!summary().textContent.includes("未检测")) throw new Error("Usage claimed an unchecked connection");
      summary().querySelector('a[href="/profile/789#first-review"]').click();
      await waitFor(() => location.pathname === "/profile/789" && location.hash === "#first-review" &&
        document.querySelector("#first-review")?.textContent.includes("未找到可用凭证"), "Overview did not open readiness");
      if (!document.querySelector('#first-review [aria-label="已确认 2 项，共 4 项"]') ||
        !document.querySelector("#first-review").textContent.includes("尚未检测")) throw new Error("Unsupported readiness count");
      await capture("header-readiness");
      document.querySelector('#first-review a[href="/profile/789/settings#credentials"]').click();
      await waitFor(() => location.pathname === "/profile/789/settings" && location.hash === "#credentials" &&
        document.querySelector('#credentials [aria-label="项目凭证"]') &&
        document.querySelector('.topbar-copy .settings-return')?.getAttribute("href") === "/profile/789#first-review",
        "Credential settings lost their return to the checklist");
      const credentialRows = () => document.querySelectorAll("#credentials .group-setting-row");
      await waitFor(() => credentialRows().length === 3, "Missing checklist credential choices");
      if (document.querySelector("#credentials select")) throw new Error("Guessed a default before effective preferences resolved");
      resolveAgent();
      const focused = () => document.querySelector('#credentials [data-testid="runner-credential-claude"]');
      await waitFor(() => focused() && document.activeElement === focused(), "Checklist did not open the resolved Agent");
      if (focused().getBoundingClientRect().bottom > innerHeight || focused().getBoundingClientRect().top < 0)
        throw new Error("Checklist credential is not in view");
      focused().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await waitFor(() => !focused() && document.activeElement === credentialRows()[1].closest("summary"), "Did not keep the default row closed");
      history.back();
      await waitFor(() => document.querySelector("#first-review")?.textContent.includes("未找到可用凭证"),
        "Back did not restore readiness");
      history.back();
      await assertUsage();
      if (reads.some(([kind, ids]) => kind === "connection" && ids.includes(789)))
        throw new Error("Usage or overview started a connection probe");
    }
  }
  await applyDates("2026-11-17", "2026-11-21");
  const groupedRows = () => document.querySelector('.token-breakdown-card .token-rows');
  await waitFor(() => groupedRows()?.children.length === 10, "The breakdown stopped before the final project");
  const dimension = document.querySelector(".token-custom-range-dimension select");
  const selectDimension = (value) => {
    dimension.value = value;
    dimension.dispatchEvent(new Event("change", { bubbles: true }));
  };
  selectDimension("actor");
  await waitFor(() => groupedRows()?.lastElementChild?.textContent.includes("@actor-10"), "Missing final actor");
  groupedRows().focus();
  groupedRows().scrollTop = groupedRows().scrollHeight;
  if (document.activeElement !== groupedRows() || groupedRows().scrollTop === 0)
    throw new Error("Long non-link groups must be focusable and scroll independently");
  selectDimension("project");
  await waitFor(() => projectUsageLink(123), "Missing project after switching groups");
  const ninthProject = groupedRows().children[8].querySelector("a");
  if (groupedRows().scrollTop || ninthProject !== projectUsageLink(123) ||
      !ninthProject.textContent.includes("#123") || !projectUsageLink(456).textContent.includes("#456"))
    throw new Error("Project IDs on either side of the first eight rows lost their identity or starting position");
  ninthProject.focus();
  await capture("long-breakdown");
  if (document.activeElement !== ninthProject || groupedRows().scrollTop === 0 ||
      ninthProject.getBoundingClientRect().bottom > groupedRows().getBoundingClientRect().bottom + 1)
    throw new Error("Focusing the ninth project did not bring its link into view");
  ninthProject.click();
  const rangeQuery = "?from=2026-11-17&to=2026-11-21";
  await waitFor(() => location.pathname === "/profile/123/usage" && location.search === rangeQuery &&
    document.querySelector('[aria-label="区间指标"]')?.textContent.includes("19"), "Ninth project lost the selected dates");
  history.back();
  await waitFor(() => location.pathname === "/dashboard" && location.search === rangeQuery &&
    groupedRows()?.children.length === 10, "Back did not restore the full project breakdown");
  document.querySelector('a[href="/profile/123/settings"]').click();
  for (const fromBookmark of [false, true]) {
    await networkFetch(fromBookmark ? "/phase/bookmark" : "/phase/settings");
    const path = "/profile/123/settings";
    const panel = () => document.querySelector('[aria-label="项目运行偏好"]');
    const row = label => [...panel().querySelectorAll("summary")].find(item => item.textContent.includes(label));
    const editor = name => panel()?.querySelector('[data-testid="run-preference-' + name + '"]');
    await waitFor(() => location.pathname === path && summary() && panel() && row("Codex 默认模型")?.textContent.includes("群组 sample"),
      "Missing project source on " + path);
    if (fromBookmark) await exerciseIgnoreRules();
    else {
      await waitFor(() => document.querySelector("#ignore-rules summary"), "Missing ignore rules summary");
      if (document.querySelector("#ignore-rules .ignore-rules-card") || ignorePreview) throw new Error("Rules opened without a bookmark");
    }
    if (document.querySelector('.workspace a[href^="/settings/project"], #skill-binding, #project-connection, .target-picker') ||
      document.body.textContent.includes("untrusted") || (fromBookmark && (location.search || location.hash !== "#ignore-rules")))
      throw new Error("Legacy navigation, untrusted label or disabled skills leaked into project settings");
    if (!panel().textContent.includes("sample/moved/project-123") || panel().textContent.includes("sample/frontend/"))
      throw new Error("Project settings presented the stale profile or URL label as the save target");
    await waitFor(() => row("输出语言")?.textContent.includes("English"), "Missing inherited output language");
    if (panel().querySelector("input,select") || panel().querySelectorAll("summary").length !== 3)
      throw new Error("Project preferences opened more than the basic rows");
    const rail = document.querySelector('.scope-rail[aria-label="项目设置分区"]');
    const targets = [...rail.querySelectorAll("button")].map(item => item.getAttribute("aria-controls"));
    if (targets.join() !== "defaults,credentials,review-settings,project-prompt,tool-environments,ignore-rules,profile-settings" ||
        targets.some(id => !document.getElementById(id))) throw new Error("Project navigation does not match available sections");
    if (fromBookmark && !rail.querySelector('[aria-current="location"][aria-controls="ignore-rules"]'))
      throw new Error("Bookmark did not locate ignore rules");
    const goToSection = async id => {
      const jump = rail.querySelector('[aria-controls="'+id+'"]');
      jump.click();
      await waitFor(() => document.activeElement === document.getElementById(id) &&
        jump.getAttribute("aria-current") === "location", "Section link did not focus " + id);
    };
    const captureThemes = async section => {
      if (fromBookmark) return;
      for (const theme of ["light", "dark"]) {
        if (document.documentElement.dataset.theme !== theme)
          document.querySelector(".topbar [aria-label='切换到" + (theme === "dark" ? "深色" : "浅色") + "主题']").click();
        await waitFor(() => document.documentElement.dataset.theme === theme, "Project theme did not switch");
        await new Promise(requestAnimationFrame);
        await Promise.allSettled(document.getAnimations().filter(a => a instanceof CSSTransition).map(a => a.finished));
        await capture("project-" + section + "-" + theme);
      }
    };
    if (!fromBookmark) document.querySelector(".view-scroll").scrollTop = 0;
    await captureThemes("settings");
    if (!fromBookmark) {
      for (const [choice, label, origin] of [["none", "无语言偏好", "本项目"], ["", "English", "群组 sample/moved"]]) {
        row("输出语言").click();
        await waitFor(() => editor("language"), "Missing language editor");
        const select = editor("language");
        select.value = choice;
        select.dispatchEvent(new Event("change", { bubbles: true }));
        const save = select.closest(".group-preference-field").querySelector(".btn-primary");
        await waitFor(() => {
          const preview = select.closest(".group-preference-field").querySelector('[aria-label="输出语言生效范围"]')?.textContent;
          return !save.disabled && preview?.includes("平台 · 简体中文") && preview.includes("群组 sample/moved · English") &&
            preview.includes("1 个已接入项目") && preview.includes(choice ? "不注入语言指令" : "继承 · English");
        }, "Language preview did not show every level and the affected project count");
        const before = [location.href, languageWrites, languagePreviews].join("|");
        const account = document.querySelector(".operator-identity");
        account.click();
        await waitFor(() => document.querySelector("#account-links .console-language"), "Missing console language selector");
        const language = document.querySelector("#account-links .console-language");
        const changeLocale = value => {
          language.value = value;
          language.dispatchEvent(new Event("change", { bubbles: true }));
        };
        changeLocale("en");
        await waitFor(() => {
          const preview = select.closest(".group-preference-field").querySelector('[aria-label="Output language by scope"]')?.textContent;
          return document.documentElement.lang === "en" && preview?.includes("Platform · Simplified Chinese") &&
            preview.includes("Group sample/moved · English") && preview.includes(choice ? "No language instruction added" : "Inherit · English") &&
            document.querySelector(".topbar-quick-access").textContent.includes("Quick access");
        }, "The console and language preview did not switch together");
        window.dispatchEvent(new Event("languagechange"));
        await new Promise(requestAnimationFrame);
        if (document.documentElement.lang !== "en" || localStorage.getItem("ci-agent.consoleLanguage") !== "en")
          throw new Error("Browser language replaced the explicit display preference");
        changeLocale("browser");
        await waitFor(() => document.documentElement.lang === "zh-CN" && editor("language") === select, "Lost output language editor");
        if (select.value !== choice || save.disabled || localStorage.getItem("ci-agent.consoleLanguage") !== null ||
            before !== [location.href, languageWrites, languagePreviews].join("|"))
          throw new Error("Display preference changed the project draft or sent another request");
        account.click();
        save.click();
        await waitFor(() => !editor("language") && row("输出语言").textContent.includes(label) &&
          row("输出语言").textContent.includes(origin) &&
          row("输出语言").textContent.includes("未注入语言指令") === Boolean(choice), "Language opt-out or inheritance failed");
      }
    }
    row("默认 Agent").click();
    await waitFor(() => editor("default-agent"), "Default agent not editable");
    if (!fromBookmark) await capture("project-wide-settings-expanded");
    const credentials = () => document.querySelector('[aria-label="项目凭证"]');
    const route = name => credentials()?.querySelector('[data-testid="runner-credential-' + name + '"]');
    const summaryFor = label => [...credentials().querySelectorAll("summary")].find(item => item.textContent.includes(label));
    await waitFor(() => credentials()?.querySelectorAll(".group-setting-row").length === 3 &&
      summaryFor("Codex 凭证")?.textContent.includes("默认 Agent") && summaryFor("Codex 凭证")?.textContent.includes("sample-codex"),
      "Missing project credential summary on " + path);
    if (credentials().querySelector("select") || credentials().textContent.includes("sample/frontend/"))
      throw new Error("Credential form expanded or used stale label");
    if (!summaryFor("opencode 凭证")?.checkVisibility() || !summaryFor("Claude Code 凭证")?.checkVisibility() ||
      credentials().textContent.includes("各 Agent 的凭证")) throw new Error("Extra disclosure hid credential rows");
    const codex = summaryFor("Codex 凭证");
    if (!fromBookmark) await goToSection("credentials");
    codex.click();
    await waitFor(() => route("codex") && !editor("default-agent"), "Credential editor did not replace preference editor");
    if (document.activeElement !== route("codex") || credentials().querySelectorAll("select").length !== 1 ||
        route("codex").value !== "" || !route("codex").getAttribute("aria-label")?.includes("添加凭证"))
      throw new Error("Expected focus on the empty project credential add control");
    await captureThemes("credential");
    const unbind = credentials().querySelector('[data-testid="unbind-codex"]');
    if (!unbind) throw new Error("Current user's binding should be removable");
    unbind.click();
    await waitFor(() => credentials().querySelector("dialog[open]"), "Missing unbind confirmation");
    credentials().querySelector("dialog footer button").click();
    await waitFor(() => !credentials().querySelector("dialog") && document.activeElement === unbind, "Cancel lost focus");
    if (credentials().textContent.includes("收起本项") || !credentials().querySelector('a[href="/settings/credentials"]'))
      throw new Error("Redundant close or missing personal credentials link");
    codex.click();
    await waitFor(() => !route("codex") && document.activeElement === codex, "Credential row did not restore focus");
    summaryFor("Claude Code 凭证").click();
    await waitFor(() => route("claude"), "Missing Claude credential row");
    if (credentials().querySelector('[data-testid="unbind-claude"]') || credentialWrites.length)
      throw new Error("Editing offered to remove another user's binding or wrote without confirmation");
    row("默认 Agent").click();
    await waitFor(() => editor("default-agent") && !route("claude"), "Credential editor was left open");
    const agent = editor("default-agent");
    agent.value = "claude";
    agent.dispatchEvent(new Event("change", { bubbles: true }));
    const originalUrl = location.href;
    for (const id of ["profile-settings", "credentials", "defaults"]) {
      await goToSection(id);
      if (editor("default-agent")?.value !== "claude" || location.href !== originalUrl || window.scrollY)
        throw new Error("Section link lost a pending edit, changed the bookmark or scrolled the page header " +
          JSON.stringify({ id, agent: editor("default-agent")?.value, sameUrl: location.href === originalUrl, scrollY }));
    }
    panel().querySelector(".group-preference-more").click();
    await waitFor(() => row("Codex 推理强度"), "Missing effort row");
    if (panel().querySelectorAll("summary").length !== 8) throw new Error("Duplicate project model");
    const originalConfirm = window.confirm;
    let prompts = 0;
    window.confirm = message => message.includes("未保存") && ++prompts === 2;
    try {
      row("Codex 推理强度").click();
      if (prompts !== 1 || editor("default-agent")?.value !== "claude") throw new Error("Lost unconfirmed preference draft");
      row("Codex 推理强度").click();
    } finally {
      window.confirm = originalConfirm;
    }
    await waitFor(() => editor("effort-codex") && !editor("default-agent"), "Project kept two editors");
    const effort = editor("effort-codex");
    if (!fromBookmark) {
      if (effort.value !== "high") throw new Error("Missing saved effort");
      editor("clear").click();
    } else {
      if (effort.value !== "") throw new Error("Clear did not persist");
      effort.value = "high";
      effort.dispatchEvent(new Event("change", { bubbles: true }));
    }
    await waitFor(() => !editor("save").disabled, "Project single field did not become saveable");
    editor("save").click();
    const status = !fromBookmark ? "已保存 · 下一次任务启动生效" : "已保存，分层偏好暂未生效";
    await waitFor(() => panel().querySelector('[role="status"]')?.textContent.includes(status), "Missing " + status);
    const review = () => document.querySelector('[aria-label="项目评审设置"]');
    const reviewRow = label => [...review().querySelectorAll("summary")].find(item => item.querySelector("span > span")?.textContent === label);
    const selectedMode = () => review().querySelector('[role="radio"][aria-checked="true"]');
    await waitFor(() => review()?.querySelectorAll("summary").length === 4, "Not all project review settings loaded");
    if (review().querySelector("button[role=radio]") || !reviewRow("审查视图").textContent.includes("sample/moved"))
      throw new Error("Review settings missing source or initially open");
    if (!fromBookmark) await goToSection("review-settings");
    reviewRow("审查视图").click();
    await waitFor(() => selectedMode() && !editor("effort-codex") && review().querySelector('[data-testid="review-view-usage"]'), "Missing review mode and 30-day stats");
    if (selectedMode() !== document.activeElement || review().querySelectorAll("[role=radiogroup]").length !== 1)
      throw new Error("Review switch did not receive independent focus");
    const stats = review().querySelector(".group-review-usage");
    if (stats.open || review().textContent.includes("收起本项")) throw new Error("Usage is not a compact disclosure");
    const checkInherited = (row) => {
      const text = row.parentElement.textContent;
      if (text.split("群组 sample/moved").length !== 2 || !row.textContent.includes("开启") ||
          !row.textContent.includes("群组 sample/moved") || text.includes("继承时为"))
        throw new Error("Expected a single effective value and source in the summary: " + text);
    };
    checkInherited(reviewRow("审查视图"));
    if (!review().textContent.includes("token 消耗") || !review().textContent.includes("已生成的审查视图仍可查看"))
      throw new Error("Review cost or effect hint missing");
    await captureThemes("review");
    stats.querySelector("summary").click();
    await waitFor(() => stats.querySelector("[data-testid=review-view-usage]").checkVisibility(), "Hidden usage details");
    const timing = reviewRow("审查视图生成时机");
    timing.click();
    await waitFor(() => review().querySelector("[data-testid=review-view-timing]") && !review().querySelector("[data-testid=review-view-usage]"),
      "Overlapping switch and timing editors");
    const choice = !fromBookmark ? "inherit" : "immediate";
    review().querySelector('[data-mode="' + choice + '"]').click();
    await waitFor(() => selectedMode()?.dataset.mode === choice && !selectedMode().disabled &&
      timing.textContent.includes(choice === "inherit" ? "系统设置" : "本项目设置"), "Timing did not reflect the server result");
    const fallback = review().querySelector("[data-testid=review-view-timing-effective]");
    if (choice === "inherit" ? fallback : !fallback?.textContent.includes("继承时为打开时生成（来自系统设置）"))
      throw new Error("Timing fallback repeated or missing");
    selectedMode().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await waitFor(() => !selectedMode() && document.activeElement === timing, "Timing focus not restored");
    const visual = reviewRow("浏览器视觉验证");
    visual.click();
    const setting = () => review().querySelector('[data-testid="visual-setting"]');
    await waitFor(() => setting()?.querySelector("textarea")?.readOnly && visual.textContent.includes("sample/moved"), "Missing inherited rules");
    setting().querySelector('[data-mode="on"]').click();
    await waitFor(() => visual.textContent.includes("本项目设置") && !setting().querySelector("textarea").readOnly, "Missing project override");
    const allMr = () => setting().querySelector('input[type="checkbox"]');
    allMr().click();
    await waitFor(() => setting().querySelectorAll("textarea:disabled").length === 2, "MR conditions not scoped to MR");
    if (setting().querySelectorAll("textarea")[3].disabled) throw new Error("Issue labels locked by all MR");
    const fields = [...setting().querySelectorAll("textarea")].map(field => field.getBoundingClientRect());
    const columns = setting().clientWidth > 630 ? 2 : 1;
    if (fields.length !== 4 || new Set(fields.map(field => field.left)).size !== columns ||
        new Set(fields.map(field => field.top)).size !== fields.length / columns ||
        fields[0].left < visual.getBoundingClientRect().left + 12 || setting().scrollWidth > setting().clientWidth + 1)
      throw new Error("Visual verification rules lost their inset or responsive layout");
    if (!fromBookmark) setting().scrollIntoView({block:"center", container:"nearest"});
    await captureThemes("review-visual");
    setting().querySelector(".primary-button").click();
    if (!fromBookmark) {
      await waitFor(() => setting().textContent.includes("你没有修改这一层设置的权限") && allMr().checked,
        "Failed rule write lost the error or draft");
      setting().querySelector(".primary-button").click();
    }
    await waitFor(() => visualWrites.at(-1)?.rules?.all === true && setting().textContent.includes("已保存") &&
      !setting().querySelector('[data-mode="inherit"]').disabled && allMr().checked, "Rules not saved");
    setting().querySelector('[data-mode="inherit"]').click();
    await waitFor(() => visualWrites.at(-1)?.mode === null && !allMr().checked && visual.textContent.includes("sample/moved"), "Rules did not reset on inherit");
    visual.click();
    await waitFor(() => !setting() && document.activeElement === visual, "Closing visual settings lost focus");
    reviewRow("评审讨论自动 resolve").click();
    await waitFor(() => selectedMode(), "Missing auto-resolve editor");
    checkInherited(reviewRow("评审讨论自动 resolve"));
    review().querySelector("[data-mode=off]").click();
    await waitFor(() => review().textContent.includes("你没有修改这一层设置的权限"), "Denied write was not reported");
    if (selectedMode()?.dataset.mode !== "inherit") throw new Error("Denied setting changed");
    const resolve = reviewRow("评审讨论自动 resolve");
    resolve.click();
    await waitFor(() => !selectedMode() && document.activeElement === resolve, "Closing the review header lost focus");
    if (!fromBookmark) {
      const previous = panel();
      document.querySelector('.pp-page a[href="/projects/manage"]').click();
      await waitFor(() => !previous.isConnected && location.pathname === "/projects/manage" && document.querySelector(".target-picker"),
        "Scope change did not replace the previous editor with the directory");
      document.querySelector("#old-project").click();
    }
  }
  await networkFetch("/phase/history");
  history.back();
  await waitFor(() => location.pathname === "/projects/manage" && document.querySelector(".target-picker"),
    "Back reopened the old project settings route");
  history.forward();
  await waitFor(() => location.pathname === "/profile/123/settings" && document.querySelector("#ignore-rules"),
    "Forward did not restore the project");
  document.querySelector(".topbar-copy .settings-return").click();
  await waitFor(() => location.pathname === "/dashboard" && location.search === rangeQuery, "Bookmark lost its original date range");
  document.querySelector("#old-reporter").click();
  await waitFor(() => location.pathname === "/profile/901/settings" &&
    document.body.textContent.includes("项目运行设置需要 Developer"), "Reporter privilege check missing");
  if (document.querySelector("#credentials, #skill-binding, #ignore-rules, .scope-rail, .scope-switch")) throw new Error("Reporter got project settings");
  document.querySelector("#old-denied").click();
  await waitFor(() => location.pathname === "/profile/902/settings" && document.body.textContent.includes("无法打开项目画像"),
    "Forbidden project was replaced by another project");
  if (document.querySelector("#credentials, #skill-binding, #ignore-rules, .target-picker")) throw new Error("Denied scope retained an editor");
  document.querySelector("#old-connect").click();
  await waitFor(() => location.pathname === "/projects/manage" && location.hash === "#project-connection" &&
    document.querySelector("#project-connection .repo-section"), "Repository bookmark lost the management tools");
  if (JSON.stringify(reviewSettingsWrites) !== JSON.stringify(["inherit", "immediate"].flatMap(timing => [
    ["/api/projects/123/review-view/timing", { timing }], ["/api/projects/123/review-auto-resolve", { mode: "off" }],
  ]))) throw new Error("Project sent unrelated review settings");
  if (JSON.stringify(fieldWrites) !== JSON.stringify([null, "high"].map(value =>
    ["PATCH", { agent: "codex", field: "effort", value }]))) throw new Error("Project sent an unrelated preference");
  await exerciseConventions();
  await checkUsageSession(sessionHref);
  await checkCredentialRecovery();
  await fetch("/receipt", { method: "POST", body: JSON.stringify({
    conventionWrites, totalsInHeadlines, exactReviewDates, reviewParts, actors, throughput, designReads, reviewReads,
    linkedDates, linkedReads, tabs, scoped, catalog, hasRange, unknownPrice, keepsValidReport, isolatedEmpty, sparseTrend, singleTrend, longTrend,
    catalogSharedStar, starRemoved,
    source: first.textContent.includes("群组 sample"), repositoryRequests, reads: reads.slice(0, entriesBeforeProject),
  }) });
} catch (error) {
  await fetch("/receipt", { method: "POST", body: JSON.stringify({ error: String(error), stack: error.stack, page: location.pathname }) });
}
`;

it.skipIf(!chrome)("keeps the selected project summary across five tabs and deep-linked usage", async () => {
  const bundle = await esbuild.build({
    bundle: true, write: false, jsx: "automatic", platform: "browser", format: "esm",
    define: { "import.meta.env.DEV": "false" }, alias: { "@": path.resolve("apps/web/src") },
    stdin: { contents: fixture, loader: "tsx", resolveDir: path.resolve("apps/web") },
  });
  let report!: (value: unknown) => void;
  const receipt = new Promise<unknown>((resolve) => { report = resolve; });
  const profile = await mkdtemp(path.join(os.tmpdir(), "project-home-chromium-"));
  const stylesheet = await readFile(path.resolve("apps/web/src/styles.css"), "utf8");
  const logo = await readFile(path.resolve("apps/web/public/logo.svg"));
  const logoDark = await readFile(path.resolve("apps/web/public/logo-dark.svg"));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let firstFrameMs: number | undefined;
  let lastStep = "Chrome startup";
  const server = createServer(async (request, response) => {
    if (request.url === "/fixture.js" || request.url?.startsWith("/star-visual/") || request.url?.startsWith("/phase/")) {
      const elapsed = Math.round(performance.now() - startedAt);
      lastStep = `${request.url} at ${elapsed}ms`;
      // Start the second budget once, after the initial usage report has rendered.
      // Subsequent screenshots and navigation must all finish within that budget.
      if (request.url === "/star-visual/project-usage" && firstFrameMs === undefined) {
        firstFrameMs = elapsed;
        timer?.refresh();
      }
    }
    if (request.url?.startsWith("/phase/")) {
      response.writeHead(204).end();
      return;
    }
    if (request.url === "/fixture.js") {
      response.writeHead(200, { "content-type": "application/javascript" }).end(bundle.outputFiles[0]!.text);
    } else if (request.url === "/console.css") {
      response.writeHead(200, { "content-type": "text/css" }).end(stylesheet);
    } else if (request.url === "/logo.svg" || request.url === "/logo-dark.svg") {
      response.writeHead(200, { "content-type": "image/svg+xml" }).end(request.url === "/logo.svg" ? logo : logoDark);
    } else if (request.url === "/star-visual/project-ignore-light" || request.url === "/star-visual/project-ignore-dark") {
      try {
        const frame = request.url.split("/").at(-1);
        await captureConsoleVisual(profile, origin, "settings", `${frame}.png`, undefined, {
          width: 1440, height: 900,
          check: `(() => {
            const body = document.querySelector(".ignore-rules-card").getBoundingClientRect();
            if (window.scrollY || body.top < document.querySelector(".topbar").getBoundingClientRect().bottom)
              return "Ignore rules obscured by page header";
            const actions = [...document.querySelectorAll(".ignore-rules-card .btn")];
            return actions.length >= 5 && actions.every(el => {
              const box = el.getBoundingClientRect();
              return box.height >= 32 && body.right - box.right >= 16 && body.bottom - box.bottom >= 12 &&
                parseFloat(getComputedStyle(el).paddingInlineStart) >= 12;
            }) && document.documentElement.scrollWidth <= innerWidth;
          })()`,
        });
        response.writeHead(204).end();
      } catch (error) {
        response.writeHead(500).end(String(error));
      }
    } else if (request.url === "/star-visual/long-breakdown") {
      try {
        await captureConsoleVisual(profile, origin, "usage", "long-breakdown-desktop.png", undefined, {
          width: 1440, height: 900, scrollTo: ".token-breakdown-card",
          check: `document.querySelector(".token-breakdown-card header").getBoundingClientRect().top >= 0 &&
            document.querySelector(".token-breakdown-card li:nth-child(9) a").getBoundingClientRect().bottom <= innerHeight`,
        });
        response.writeHead(204).end();
      } catch (error) {
        response.writeHead(500).end(String(error));
      }
    } else if (/^\/star-visual\/(sparse|single|long)-trend$/.test(request.url ?? "")) {
      const name = request.url!.split("/").at(-1);
      try {
        await captureConsoleVisual(profile, origin, "usage", `${name}-narrow.png`, undefined, {
          width: 390, height: 844, scrollTo: ".token-trend-panel",
          check: `(() => {
            const plot = document.querySelector('.token-trend-panel canvas')?.getBoundingClientRect();
            return Boolean(plot && plot.width > 200 && plot.top >= 0 && plot.bottom <= innerHeight);
          })()`,
        });
        if (name === "long-trend") {
          await captureConsoleVisual(profile, origin, "usage", "long-trend-hover-narrow.png", undefined, {
            width: 390, height: 844, scrollTo: ".token-trend-panel", hover: ".token-trend-panel canvas",
            check: `(() => {
              const page = document.scrollingElement;
              const width = page.scrollWidth;
              const viewport = page.clientWidth;
              const plot = document.querySelector('.token-trend-panel canvas').getBoundingClientRect();
              const tooltip = document.querySelector('.token-trend-range-tooltip');
              const box = tooltip?.getBoundingClientRect();
              const text = tooltip?.textContent ?? '';
              const complete = text.includes('2026-06-30 至 2026-07-09') && text.includes('Token');
              const contained = box && box.width > 0 && box.left >= plot.left - 1 && box.right <= plot.right + 1 &&
                box.top >= plot.top - 1 && box.bottom <= plot.bottom + 1;
              const measurements = { scrollWidth: width, clientWidth: viewport, innerWidth,
                tooltipLeft: box?.left, tooltipRight: box?.right, tooltipTop: box?.top, tooltipBottom: box?.bottom,
                plotLeft: plot.left, plotRight: plot.right, plotTop: plot.top, plotBottom: plot.bottom };
              if (width === viewport && complete && contained) return { measurements };
              return 'Long-range hover cut off trend information ' + JSON.stringify({ measurements, text });
            })()`,
          });
        }
        response.writeHead(204).end();
      } catch (error) {
        response.writeHead(500).end(String(error));
      }
    } else if (/^\/star-visual\/project-wide-(overview|rules|settings|usage|connection|settings-expanded)$/.test(request.url ?? "")) {
      try {
        const frame = request.url?.split("/").at(-1) ?? "";
        await captureConsoleVisual(profile, origin, "settings", `${frame}.png`, undefined, {
          width: 1920, height: 1080,
          check: `(() => {
            const rect = element => element.getBoundingClientRect();
            const find = selector => document.querySelector(selector);
            const scroll = find(".view-scroll");
            const style = getComputedStyle(scroll);
            const left = rect(scroll).left + scroll.clientLeft + parseFloat(style.paddingLeft);
            const right = rect(scroll).left + scroll.clientLeft + scroll.clientWidth - parseFloat(style.paddingRight);
            const tabs = find(".pp-tabs");
            const fullWidth = [tabs.closest(".pp-page"), find(".pp-head"), tabs, tabs.nextElementSibling];
            const notice = find(".pp-page > .inline-notice.info");
            const noticeStyle = notice && getComputedStyle(notice);
            const aligned = (a, b) => Math.abs(a - b) < 1;
            if (right - left <= 1216 || !fullWidth.every(element => element &&
                aligned(rect(element).left, left) && aligned(rect(element).right, right)) ||
                !aligned(rect(find(".project-tree-row")).left, left) || !noticeStyle ||
                !aligned(rect(notice).left - parseFloat(noticeStyle.marginLeft), left) ||
                !aligned(rect(notice).right + parseFloat(noticeStyle.marginRight), right))
              return "Project chrome or active tab did not fill the available width: " +
                JSON.stringify({ left, right, edges: fullWidth.map(element => element && [rect(element).left, rect(element).right]) });
            const expanded = ${frame === "project-wide-settings-expanded"};
            if (${frame.startsWith("project-wide-settings")}) {
              const rail = rect(find(".scope-rail"));
              const settings = rect(find(".scope-sections"));
              const first = rect(find("#defaults .group-setting-list"));
              const editors = document.querySelectorAll(".scope-sections .group-editor[open]");
              if (rail.width !== 148 || !aligned(settings.left - rail.right, 28) ||
                  !aligned(settings.right, right) || !aligned(first.right, right) ||
                  editors.length !== Number(expanded))
                return "Project settings lost the rail, full-width sections or single expanded editor";
              if (expanded && !find('[data-testid="run-preference-default-agent"]').checkVisibility())
                return "Expanded project editor was not visible";
            }
            return { measurements: { left, right, width: right - left } };
          })()`,
        });
        response.writeHead(204).end();
      } catch (error) {
        response.writeHead(500).end(String(error));
      }
    } else if (/^\/star-visual\/project-(settings|credential|review|review-visual)-(dark|light)$/.test(request.url ?? "")) {
      try {
        const frame = request.url?.slice("/star-visual/".length) ?? "";
        const target = frame.includes("credential") ? '[data-testid="runner-credential-codex"]'
          : frame.includes("review") ? '#review-settings [role="radio"][aria-checked="true"]' : "";
        await captureConsoleVisual(profile, origin, "settings", `${frame}.png`, undefined, {
          width: 1440, height: 900,
          check: `(() => {
            const rect = selector => document.querySelector(selector).getBoundingClientRect();
            const target = ${JSON.stringify(target)};
            if (window.scrollY || rect(".topbar").top !== 0) return "Section moved the outer header by " + scrollY;
            if (target && (rect(target).height < 1 || rect(target).top < rect(".topbar").bottom ||
                rect(target).bottom > innerHeight || document.querySelectorAll(".scope-sections .group-editor[open]").length !== 1))
              return "Expected one visible project editor";
            const rail = rect(".scope-rail"), action = rect(".scope-switch"), first = rect("#defaults .group-setting-list");
            const inactive = getComputedStyle(document.querySelector(".scope-rail button:not([aria-current]):not(:hover)"));
            const sections = [...document.querySelectorAll(".scope-sections > [id]")].map(el => el.getBoundingClientRect());
            return rail.width === 148 && first.left - rail.right === 28 && action.height >= 32 && action.width < 160 &&
              inactive.backgroundColor === "rgba(0, 0, 0, 0)" && !parseFloat(inactive.borderWidth) &&
              sections.every((box, i) => Math.abs(box.width-first.width) < 1 && Math.abs(box.left-first.left) < 1 &&
                (!i || Math.abs(box.top-sections[i-1].bottom-22) < 1)) && document.documentElement.scrollWidth <= innerWidth;
          })()`,
        });
        response.writeHead(204).end();
      } catch (error) {
        response.writeHead(500).end(String(error));
      }
    } else if (request.url === "/star-visual/header-readiness") {
      try {
        await captureConsoleVisual(profile, origin, "readiness", "header-readiness-desktop.png", undefined, {
          width: 1440, height: 900, scrollTo: ".project-summary",
          check: "document.querySelector('#first-review')?.getBoundingClientRect().bottom <= innerHeight",
        });
        response.writeHead(204).end();
      } catch (error) {
        response.writeHead(500).end(String(error));
      }
    } else if (request.url === "/star-visual/project-overview" || request.url === "/star-visual/project-throughput") {
      const name = request.url.split("/").at(-1);
      try {
        for (const [size, width, height] of [["desktop", 1440, 900], ["narrow", 390, 844]] as const) {
          if ((name === "phase4-project-short" && size === "desktop") || (name === "phase4-project" && size === "narrow")) continue;
          const file = name === "phase4-project-short" ? "phase4-project" : name;
          await captureConsoleVisual(profile, origin, "usage", `${file}-${size}.png`, undefined, {
            width, height,
            scrollTo: name === "project-throughput" ? ".project-usage-overview .token-trend-card" : undefined,
            check: `Boolean(document.querySelector('.project-usage-overview .token-trend-card canvas')) &&
              document.scrollingElement.scrollWidth === document.scrollingElement.clientWidth`,
          });
        }
        response.writeHead(204).end();
      } catch (error) {
        response.writeHead(500).end(String(error));
      }
    } else if (request.url === "/star-visual/dated-project-link" || request.url === "/star-visual/dated-project-report") {
      const name = request.url.split("/").at(-1);
      const link = name === "dated-project-link";
      const scrollTo = link ? ".token-project-usage-link" : ".token-custom-range";
      const check = `(() => {
        const target = document.querySelector(${JSON.stringify(scrollTo)});
        const box = target?.getBoundingClientRect();
        return Boolean(box && box.left >= 0 && box.right <= document.documentElement.clientWidth &&
          box.top >= 0 && box.bottom <= innerHeight && document.scrollingElement.scrollWidth === document.scrollingElement.clientWidth);
      })()`;
      try {
        for (const [size, width, height] of [["desktop", 1440, 900], ["narrow", 390, 844]] as const) {
          if ((name === "phase4-project-short" && size === "desktop") || (name === "phase4-project" && size === "narrow")) continue;
          const file = name === "phase4-project-short" ? "phase4-project" : name;
          await captureConsoleVisual(profile, origin, "usage", `${file}-${size}.png`, undefined, { width, height, scrollTo, check });
        }
        response.writeHead(204).end();
      } catch (error) {
        response.writeHead(500).end(String(error));
      }
    } else if (request.url === "/star-visual/phase4-project-short" || request.url === "/star-visual/phase4-global" || request.url === "/star-visual/phase4-project" ||
      request.url === "/star-visual/project-usage" || request.url === "/star-visual/global-usage" || request.url === "/star-visual/empty-usage") {
      const name = request.url.split("/").at(-1);
      try {
        const result = name === "empty-usage" ? ".token-range-empty" : '[aria-label="区间指标"]';
        // The previous capture may have scrolled a mobile document instead of the desktop pane.
        const frame = name?.startsWith("phase4-");
        const anchor = name?.startsWith("phase4-project") ? ".project-summary" : ".token-range-form";
        const check = `document.querySelector('.token-custom-range').getBoundingClientRect().right <= innerWidth
          && Boolean(document.querySelector(${JSON.stringify(result)}))
          && (!${Boolean(frame)} || (document.querySelector('.token-range-form h2').getBoundingClientRect().top >= 0 &&
            document.querySelector('.token-custom-range input').getBoundingClientRect().bottom <= innerHeight &&
            document.scrollingElement.scrollWidth === document.scrollingElement.clientWidth))`;
        for (const [size, width, height] of [["desktop", 1440, 900], ["narrow", 390, 844]] as const) {
          if ((name === "phase4-project-short" && size === "desktop") || (name === "phase4-project" && size === "narrow")) continue;
          const file = name === "phase4-project-short" ? "phase4-project" : name;
          await captureConsoleVisual(profile, origin, "usage", `${file}-${size}.png`, undefined, {
            width, height, check, ...(frame ? { scrollTo: anchor } : {}),
          });
        }
        response.writeHead(204).end();
      } catch (error) {
        response.writeHead(500).end(String(error));
      }
    } else if (request.url === "/star-visual/project-detail" || request.url === "/star-visual/project-list") {
      const name = request.url.split("/").at(-1);
      try {
        await captureConsoleVisual(profile, origin, "stars", `${name}-desktop.png`, undefined, { width: 1440, height: 900 });
        await captureConsoleVisual(profile, origin, "stars", `${name}-narrow.png`, undefined, {
          width: 390, height: 844,
          scrollTo: name === "project-list" ? '.project-tree .project-star[aria-pressed="true"]' : undefined,
        });
        response.writeHead(204).end();
      } catch (error) {
        response.writeHead(500).end(String(error));
      }
    } else if (request.url === "/receipt" && request.method === "POST") {
      let body = "";
      for await (const chunk of request) body += chunk;
      report(JSON.parse(body));
      response.writeHead(204).end();
    } else {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        .end('<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/console.css"><main id="root"></main><script type="module" src="/fixture.js"></script>');
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No project browser fixture socket");
  const origin = `http://127.0.0.1:${address.port}`;
  const startedAt = performance.now();
  const child = spawn(chrome!, ["--headless", "--no-sandbox", "--disable-dev-shm-usage", "--no-first-run",
    "--disable-background-networking", "--window-size=1440,900",
    ...consoleVisualChromeArgs, `--user-data-dir=${profile}`, `${origin}/profile/123/usage`], { stdio: "ignore" });
  const closed = once(child, "close");
  try {
    expect(await Promise.race([
      receipt,
      closed.then(([code]) => { throw new Error(`Chromium exited early (${code})`); }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const phase = firstFrameMs === undefined ? "startup" : `scenario (first report at ${firstFrameMs}ms)`;
          reject(new Error(`Project-home ${phase} exceeded 22s, last step: ${lastStep}`));
        }, 22_000);
      }),
    ])).toEqual({
      totalsInHeadlines: ["1.83M", "8.13M", "33.78M"],
      exactReviewDates: true,
      reviewParts: ["视图生成", "自动对比", "手动对比"],
      actors: ["@alice", "@bob", "机器人（自动修复）"],
      throughput: true,
      designReads: [["usage", "789"]],
      reviewReads: expect.arrayContaining([["123", "2026-10-26", "2026-11-24"], ["456", "2026-10-26", "2026-11-24"],
        ["789", "2026-10-26", "2026-11-24"]]),
      linkedDates: ["2026-11-18", "2026-11-21"],
      linkedReads: [["usage", "123"], ["usage-range", "123", "2026-11-18", "2026-11-21"]],
      tabs: [["/rules", true], ["/settings", true], ["/connection", true], ["", true], ["/usage", true]],
      scoped: true, catalog: true, hasRange: true, unknownPrice: true, keepsValidReport: true, isolatedEmpty: true,
      sparseTrend: [["2026-11-18", "0", "—"], ["2026-11-19", "24", "无法估算"], ["2026-11-20", "0", "—"], ["2026-11-21", "0", "—"]],
      singleTrend: ["2026-12-15", "24"], longTrend: ["2026-01-01", "2026-12-31", true, 24],
      catalogSharedStar: true, starRemoved: true, source: true, repositoryRequests: ["GET", "GET", "GET"],
      conventionWrites: [
        ["POST", "/api/projects/789/profile/rules/8/actions", { action: "reject", note: "只适用于测试分支" }],
        ["POST", "/api/projects/789/profile/rules/7/actions", { action: "confirm", version: 3 }],
      ],
      reads: [["usage", "123"], ["usage-range", "123", "2026-11-18", "2026-11-21"], ["connection", [123]], ["usage", "123"], ["usage", "456"],
        ["usage", null], ["usage-range", null, "2026-11-18", "2026-11-21"], ["usage-range", null, "2026-12-15", "2026-12-15"],
        ["usage-range", null, "2026-01-01", "2026-12-31"], ["usage-range", null, "2026-11-22", "2026-11-23"],
        ["usage-range", null, "2026-11-25", "2026-11-26"], ["usage-range", null, "2026-11-18", "2026-11-21"]],
    });
  } finally {
    clearTimeout(timer);
    child.kill();
    await closed.catch(() => undefined);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 52_000);
