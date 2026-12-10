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
import { BrowserRouter, Link, Route, Routes, useLocation } from "react-router-dom";
import { SettingsLayout } from "./src/views/settings/SettingsLayout.tsx";
import { SystemSettingsPage } from "./src/views/settings/SystemSettingsPage.tsx";

const root = createRoot(document.querySelector("#fixture"));
const network = window.fetch.bind(window);
const time = "2026-12-03T00:00:00Z";
const agents = ["codex", "claude", "opencode"];
let scenario = "manager";
let failOverview = false;
let savedAgent = "codex";
let writes = 0;
const reads = [];
const noOp = () => {};
const fixtureRoles = [
  { id: "review", label: "评审槽位" }, { id: "fix", label: "修复槽位" },
  { id: "issue_plan", label: "Issue 计划槽位" }, { id: "mr_fix_plan", label: "MR 修复计划槽位" },
  { id: "issue_implement", label: "Issue 实施槽位" },
].map(role => ({ ...role, description: "", triggers: [], genericMethodology: "通用方法", contract: [] }));
const authReadOnly = () => scenario === "reporter";
window.fetch = async (input, options) => {
  const url = new URL(input, location.origin);
  const endpoint = url.pathname;
  if (!endpoint.startsWith("/api/")) return network(input, options);
  reads.push(endpoint);
  const readOnly = authReadOnly();
  const mode = "default_off";
  const scope = "system";
  const stamp = { updatedAt: null, updatedByUserId: null };
  const effective = { enabled: false, source: { layer: "system", mode } };
  if (endpoint === "/api/auth-sources") {
    if (failOverview) return Response.json({ message: "暂时无法读取凭证路由" }, { status: 503 });
    return Response.json({
      readOnly, copilot: { connected: false },
      agents: agents.map(agent => ({ agent, source: "default", nativeConfigured: true, configured: true, effortOptions: [] })),
    });
  }
  if (endpoint === "/api/runners") return Response.json({
    defaultAgent: savedAgent, readOnly,
    defaultAgentSelection: { agent: savedAgent, source: savedAgent === "codex" ? "deployment" : "console", deploymentDefault: "codex", writable: true },
    runners: agents.map((id, i) => ({
      id, displayName: ["Codex", "Claude Code", "OpenCode"][i], image: "registry.example.test/dev-agent:fixture", version: "1.2.3",
      state: i < 2 ? "active" : "available", activeTaskCount: i === 0 ? 1 : 0, isDefault: savedAgent === id,
    })),
  });
  if (endpoint === "/api/system/version-info") return Response.json({
    server: { commit: "a".repeat(40), node: "v26.0.0", startedAt: time }, backend: "ax",
    runners: [{ agent: "codex", image: "registry.example.test/dev-agent:fixture", cliVersion: "1.2.3" }],
    database: { appliedCount: 12, latestApplied: "20261203000000_fixture" },
  });
  if (endpoint === "/api/preferences/system") {
    if (options?.method === "PUT") {
      if (readOnly) return Response.json({ code: "forbidden" }, { status: 403 });
      writes++;
      savedAgent = JSON.parse(options.body).defaultAgent;
    }
    return Response.json({
      scopeKind: scope, scopeRef: null, defaultAgent: savedAgent, perAgent: { opencode: { model: "fixture/provider-model" } },
      layeredPreferenceEffective: true, ...stamp,
    });
  }
  if (endpoint === "/api/preferences/effective") return Response.json({
    defaultAgent: { value: savedAgent, source: { scopeKind: scope, scopeRef: null } },
    perAgent: {}, chain: [{ scopeKind: scope, scopeRef: null }], layeredPreferenceEffective: true,
  });
  if (endpoint === "/api/system/review-view" || endpoint === "/api/system/review-auto-resolve") return Response.json({
    scope, mode, systemMode: mode, deploymentEnabled: true, effective, lock: null, readOnly, ...stamp,
  });
  if (endpoint === "/api/system/review-view/ignore-rules") {
    return Response.json({ scope: { layer: "system" }, rules: [], inherited: [], effective: [], readOnly, ...stamp });
  }
  if (endpoint === "/api/admin/credentials") return Response.json({ credentials: [{
    id: "synthetic-credential", label: "review-codex", agent: "codex", method: "oauth", ownerUsername: "fixture",
    ownerGitlabUserId: 3, createdAt: time, updatedAt: time, verifiedOk: true, systemBound: true,
  }] });
  if (endpoint === "/api/system/credential-bindings") return Response.json({
    canUnbindOthers: true, bindings: [{ id: "fixture-binding", credentialId: "synthetic-credential",
      label: "review-codex", ownerUsername: "fixture", ownerGitlabUserId: 3, agent: "codex", runnerAgent: "codex",
      method: "oauth", verifiedOk: true, targetKind: "system", targetRef: "system", boundAt: time, boundByUserId: 3 }],
  });
  if (endpoint === "/api/credentials") return Response.json({ credentials: [] });
  if (endpoint === "/api/skills/v1/bindings/system") {
    return Response.json({ own: null, slots: fixtureRoles.map(({ id }) => ({ role: id })), extraSkills: [], canWrite: !readOnly });
  }
  if (endpoint === "/api/skills/v1/sources") return Response.json({ sources: [] });
  if (endpoint === "/api/skills/v1/roles") return Response.json({ roles: fixtureRoles });
  return Response.json({ message: "Fixture endpoint unavailable" }, { status: 404 });
};

function FixtureTaskEntry() {
  const { pathname, search, hash } = useLocation();
  return <Link id="fixture-open-system" to="/settings/system" state={{ settingsReturn: { pathname, search, hash } }}>系统管理</Link>;
}

function FixtureSystemPage() {
  const location = useLocation();
  return <>
    <Link id="fixture-return" to={location.state?.settingsReturn ?? { pathname: "/tasks" }}>返回</Link>
    <SystemSettingsPage />
  </>;
}

function open(nextScenario, url) {
  scenario = nextScenario;
  if (url) history.replaceState(null, "", url);
  root.render(<BrowserRouter key={nextScenario}><Routes>
    <Route path="/tasks" element={<FixtureTaskEntry />} />
    <Route path="/settings" element={<SettingsLayout approvalNotificationsEnabled={false} approvalNotificationScope="mine"
      canManageAgentAuth={scenario === "manager"} skillRegistryEnabled={scenario !== "no-registry"} theme="dark" runnersRefreshToken={0}
      onApprovalNotificationsChange={noOp} onApprovalNotificationScopeChange={noOp} onToggleTheme={noOp} />}>
      <Route path="system" element={<FixtureSystemPage />} />
    </Route>
  </Routes></BrowserRouter>);
}
const query = selector => document.querySelector(selector);
const save = () => query("[data-testid=run-preference-save]");
const select = () => query("[data-testid=run-preference-default-agent]");
const text = () => query(".system-settings-section")?.textContent ?? "";
async function waitFor(check, description) {
  const deadline = performance.now() + 5000;
  while (!check()) {
    if (performance.now() >= deadline) throw new Error(description + ": " + text().slice(0, 250));
    await new Promise(resolve => requestAnimationFrame(resolve));
  }
}
async function navigate(id, title) {
  const link = query('.system-settings-nav a[href="?section=' + id + '"]')
    ?? query('.system-settings-nav a[href="/settings/system?section=' + id + '"]');
  link.click();
  await waitFor(() => query("#system-settings-section")?.textContent === title &&
    link.getAttribute("aria-current") === "page" && new URLSearchParams(location.search).get("section") === id,
    "Cannot open " + title);
}
async function capture(name, narrow = false) {
  window.scrollTo(0, 0);
  const response = await network("/capture/" + name + ".png", {
    method: "POST", body: JSON.stringify(narrow
      ? { width: 390, height: 844, check: "document.documentElement.scrollWidth <= innerWidth" }
      : { width: 1440, height: 900 }),
  });
  if (!response.ok) throw new Error(await response.text());
}
try {
  open("manager");
  await waitFor(() => query('[data-skill-slot=review]'), "Legacy skill deep link did not open");
  if (!text().includes("评审方法")) throw new Error("Legacy URL selected the wrong page");
  await capture("desktop-methods");
  await capture("narrow-methods", true);
  await navigate("deployment", "部署概览");
  await waitFor(() => text().includes("registry.example.test") && text().includes("aaaaaaaaaaaa"), "Deployment facts did not load");
  if (text().includes("由部署环境注入")) throw new Error("Deployment shows placeholder environment values");
  await capture("desktop-deployment");
  await capture("narrow-deployment", true);
  await navigate("credentials", "凭证治理");
  await waitFor(() => text().includes("review-codex") && text().includes("Runner 凭证路由"), "Manager credential governance did not load");
  await capture("desktop-credentials");
  await capture("narrow-credentials", true);
  await navigate("defaults", "默认行为");
  await waitFor(() => select()?.value === "codex" && save() && !save().disabled, "System preference did not become writable");
  select().value = "claude";
  select().dispatchEvent(new Event("change", { bubbles: true }));
  await waitFor(() => select().value === "claude" && !save().disabled, "Draft default did not update");
  save().click();
  await waitFor(() => text().includes("已保存") && writes === 1, "System default did not persist");
  await navigate("deployment", "部署概览");
  await waitFor(() => text().includes("当前默认（控制台覆盖）"), "Runner default badge did not refresh");
  await navigate("defaults", "默认行为");
  await waitFor(() => select()?.value === "claude", "Reopened setting did not use stored default");
  await capture("desktop-defaults");
  await capture("narrow-defaults", true);

  const credentialReadCount = reads.filter(endpoint => endpoint === "/api/admin/credentials").length;
  open("reporter", "/settings/system?section=defaults");
  await waitFor(() => text().includes("修改需要系统管理权限") && select()?.value === "claude", "Reporter could not read defaults");
  if (!select().disabled || !save().disabled) throw new Error("Reporter could edit system defaults");
  await capture("narrow-read-only-defaults", true);
  await navigate("credentials", "凭证治理");
  if (!text().includes("仅向系统管理员") || reads.filter(endpoint => endpoint === "/api/admin/credentials").length !== credentialReadCount) {
    throw new Error("Reporter loaded administrator credential data");
  }
  await capture("narrow-credentials-restricted", true);

  failOverview = true;
  open("standalone", "/settings/system?section=defaults");
  await waitFor(() => text().includes("凭证路由加载失败") && select()?.value === "claude", "Explicit overview failure did not render");
  if (!save().disabled) throw new Error("Unknown write access rendered editable defaults");
  await capture("narrow-settings-error", true);
  failOverview = false;
  query(".system-settings-section .inline-notice button").click();
  await waitFor(() => save() && !save().disabled && !text().includes("凭证路由加载失败"), "Retry or OAuth-less permission failed");
  const skillReadCount = reads.filter(endpoint => endpoint.startsWith("/api/skills/")).length;
  open("no-registry", "/settings/system?section=methods");
  await waitFor(() => text().includes("此部署使用内置任务方法"), "Registry-disabled deployment did not show its built-in methods");
  if (query("[data-skill-slot]") || reads.filter(endpoint => endpoint.startsWith("/api/skills/")).length !== skillReadCount) {
    throw new Error("Registry-disabled deployment loaded slot controls");
  }
  const taskUrl = "/tasks?project=7&status=completed#review";
  open("return-flow", taskUrl);
  await waitFor(() => query("#fixture-open-system"), "Task settings entry did not render");
  query("#fixture-open-system").click();
  await waitFor(() => query("#system-settings-section")?.textContent === "部署概览", "System settings did not open from tasks");
  await navigate("methods", "评审方法");
  query("#fixture-return").click();
  await waitFor(() => location.pathname + location.search + location.hash === taskUrl, "System tab change lost the task filters or anchor");
  await network("/receipt", { method: "POST", body: JSON.stringify({
    savedAgent, writes, roleBoundaries: true, legacySkillLink: true, registryDisabled: true, retryRestoresAccess: true, taskReturn: true,
  }) });
} catch (error) {
  await network("/receipt", { method: "POST", body: JSON.stringify({ error: String(error) }) });
}
`;

it.skipIf(!chrome)("navigates system settings and preserves persistence, role restrictions, and recovery in Chromium", async () => {
  const [css, bundle] = await Promise.all([
    readFile("apps/web/src/styles.css"),
    esbuild.build({ bundle: true, write: false, jsx: "automatic", platform: "browser", format: "esm",
      define: { "import.meta.env.DEV": "false" }, alias: { "@": path.resolve("apps/web/src") },
      stdin: { contents: fixture, loader: "tsx", resolveDir: path.resolve("apps/web") } }),
  ]);
  const profile = await mkdtemp(path.join(os.tmpdir(), "system-settings-chromium-"));
  let report!: (value: unknown) => void;
  const receipt = new Promise<unknown>(resolve => { report = resolve; });
  const server = createServer(async (request, response) => {
    if (request.url === "/fixture.css") return response.writeHead(200, { "content-type": "text/css" }).end(css);
    if (request.url === "/fixture.js") {
      return response.writeHead(200, { "content-type": "application/javascript" }).end(bundle.outputFiles[0]!.text);
    }
    const name = request.url?.match(/^\/capture\/([a-z-]+\.png)$/)?.[1];
    if (request.method === "POST" && (name || request.url === "/receipt")) {
      let body = "";
      for await (const chunk of request) body += chunk;
      if (!name) {
        report(JSON.parse(body));
        return response.writeHead(204).end();
      }
      try {
        await captureConsoleVisual(profile, origin, "system-settings", name, undefined, JSON.parse(body));
        return response.writeHead(204).end();
      } catch (error) {
        return response.writeHead(500).end(String(error));
      }
    }
    return response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html><meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <link rel="stylesheet" href="/fixture.css"><style>#fixture { padding: 24px; } @media (max-width:600px) { #fixture { padding: 14px; } }</style>
      <main id="fixture"></main><script type="module" src="/fixture.js"></script>`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No system settings browser fixture socket");
  const origin = `http://127.0.0.1:${address.port}`;
  const child = spawn(chrome!, ["--headless", "--no-sandbox", "--disable-dev-shm-usage", "--no-first-run", "--window-size=1440,900",
    ...consoleVisualChromeArgs, `--user-data-dir=${profile}`, `${origin}/settings/system?slot=review#skill-binding`], { stdio: "ignore" });
  const closed = once(child, "close");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    expect(await Promise.race([
      receipt, closed.then(([code]) => { throw new Error(`Chromium exited before system settings receipt (${code})`); }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("No system settings browser receipt")), 33_000); }),
    ])).toEqual({ savedAgent: "claude", writes: 1, roleBoundaries: true, legacySkillLink: true, registryDisabled: true, retryRestoresAccess: true, taskReturn: true });
  } finally {
    clearTimeout(timer);
    child.kill();
    await closed.catch(() => undefined);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 40_000);
