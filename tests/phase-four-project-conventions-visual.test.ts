import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";

import { expect, it } from "vitest";

import { DEFAULT_PROFILE_SETTINGS } from "../packages/shared/src/index.ts";
import { captureConsoleVisual, consoleVisualChromeArgs } from "./helpers/console-visual-capture.ts";

const chrome = process.env.WEBTTY_TEST_CHROMIUM;
const visual = process.env.CONSOLE_VISUAL_ARTIFACTS;
const webRoot = path.resolve("apps/web");

const scenarios = [
  { name: "repository-and-inherited", width: 1440, height: 900 },
  { name: "repository-files-missing", width: 1440, height: 900 },
  { name: "repository-invalid-narrow", width: 390, height: 844 },
  { name: "repository-unavailable", width: 1440, height: 900 },
  { name: "profile-conventions-overview-desktop", width: 1440, height: 900 },
  { name: "profile-conventions-overview-narrow", width: 390, height: 844 },
  { name: "profile-candidate-actionable", width: 1440, height: 900 },
  { name: "profile-candidate-direct-link", width: 1440, height: 900, route: "/profile/42/queue" },
  { name: "profile-candidate-narrow", width: 390, height: 844 },
  { name: "profile-candidate-confirm", width: 1440, height: 900 },
  { name: "profile-candidate-reporter", width: 1440, height: 900 },
];
const route = "/profile/42/rules";
const overviewFitsNarrow = `(() => {
  const metrics = document.querySelectorAll(".pp-conventions-metrics > div");
  const links = [...document.querySelectorAll(".pp-conventions-links a")];
  if (innerWidth !== 390 || metrics.length !== 4 || links.length !== 3) return false;
  const borders = getComputedStyle(metrics[0]);
  return borders.borderTopWidth === "1px" && borders.borderLeftWidth === "0px"
    && links.every((link) => Math.abs(link.getBoundingClientRect().top - links[0].getBoundingClientRect().top) < 1);
})()`;


const actor = {
  user: { id: 2, username: "alice", name: "Alice", scopes: ["api"], accessTokenExpiresAt: "2027-01-01T00:00:00Z" },
  docsUrl: "", canWrite: true, canManageArtifacts: false, canManageAgentAuth: false,
};
const candidate = {
  scopeKind: "project", scopeRef: "42", id: "fixture-candidate", seq: 7, version: 1,
  status: "candidate", origin: "harvest_comment", createdByUsername: "carol", confidence: 0.78,
  title: "列表页分页参数用 page/pageSize", body: "使用统一的分页参数与返回空态。",
  category: "correctness", strength: "must", pathGlobs: ["src/views/**"], languages: [], triggers: ["review"], examples: {},
  pinned: false, injectCount: 0, citeCount: 0, acceptCount: 0, rejectCount: 0, evidence: [{
    id: "fixture-comment", kind: "human_comment", mergeRequestIid: 205, authorUsername: "carol",
    quote: "这里可以复用统一的分页参数。", observedAt: "2026-12-10T02:00:00Z",
    url: "https://gitlab.example/sample/frontend/fe-agent/-/merge_requests/205#note_354",
  }],
  createdAt: "2026-12-10T03:00:00Z", updatedAt: "2026-12-10T03:00:00Z",
};

let active = "";
let accepted = false;
const actorGroup = { scopeKind: "group", scopeRef: "sample/frontend" };
function fixtureApi(url: URL, method: string): { status?: number; value: unknown } {
  switch (url.pathname) {
    case "/api/auth/gitlab/me": return { value: actor };
    case "/api/task-groups": return { value: { groups: [], total: 0 } };
    case "/api/approvals": return { value: { plans: [], approvals: [] } };
    case "/api/project-stars": return { value: { projectIds: [42] } };
    case "/api/preferences/effective": return { value: {
      defaultAgent: { value: "codex", source: actorGroup },
      perAgent: { codex: { model: { value: "gpt-5.3-codex", source: actorGroup } } },
      chain: [actorGroup], layeredPreferenceEffective: true,
    } };
    case "/api/projects/42/profile": return { value: {
      projectId: 42, projectPath: "sample/frontend/fe-agent", rules: [candidate], settings: DEFAULT_PROFILE_SETTINGS,
      role: active.includes("reporter") ? "reporter" : "maintainer",
    } };
    case "/api/projects/42/profile/repository-conventions":
      if (method !== "GET") throw new Error("The console tried to write to the repository");
      if (active.endsWith("unavailable")) return { status: 502, value: { error: "暂时无法从 GitLab 读取仓库约定" } };
      return { value: {
        branch: "main", commit: "a".repeat(40), files: [
          active.includes("invalid") ? { path: "AGENTS.md", state: "invalid" }
            : active.includes("missing") ? { path: "AGENTS.md", state: "missing" }
              : { path: "AGENTS.md", state: "available", text: "# 仓库约定\n\n使用现有表单校验组件。" },
          { path: "CLAUDE.md", state: "missing" },
        ],
      } };
    case "/api/projects/42/profile/merge-requests": return { value: [] };
    case "/api/projects/42/profile/rules/7/actions":
      if (method !== "POST") throw new Error("Unexpected candidate action");
      accepted = true;
      return { value: { ...candidate, status: "active", confirmedByUsername: "alice", confirmedAt: "2026-12-10T06:00:00Z" } };
    default: return { status: 404, value: { error: "Fixture endpoint not used" } };
  }
}

const browserScript = String.raw`
const scenario = new URLSearchParams(location.search).get("visual");
const find = (selector) => document.querySelector(selector);
const byText = (selector, text) => [...document.querySelectorAll(selector)].find((item) => item.textContent.includes(text));
async function waitFor(check, description) {
  const deadline = performance.now() + 12000;
  while (!check()) {
    if (performance.now() >= deadline) throw new Error(description);
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
}
const conventionPicker = () => find('select[aria-label="项目约定子页"]');
async function openConvention(page) {
  const picker = conventionPicker();
  if (scenario.includes("narrow")) {
    if (innerWidth >= 1279 || getComputedStyle(picker).display === "none") throw new Error("Narrow convention picker is not visible");
    picker.value = page;
    picker.dispatchEvent(new Event("change", { bubbles: true }));
  } else {
    if (getComputedStyle(picker).display !== "none") throw new Error("Desktop convention navigation did not hide the picker");
    find('nav[aria-label="项目约定"] a[href="/profile/42/' + page + '"]').click();
  }
  await waitFor(() => location.pathname.endsWith("/" + page), "Convention page did not open: " + page);
}
(async () => {
  try {
    const card = ".profile-repository-conventions";
    if (scenario.includes("direct-link")) {
      await waitFor(() => find('nav[aria-label="项目约定"] a[aria-current="page"][href="/profile/42/queue"]')
        && byText(".pp-qcard", "列表页分页参数用 page/pageSize"), "Candidate deep link did not open");
      byText(".pp-qcard a", "编辑后确认").click();
      await waitFor(() => location.pathname === "/profile/42/rules/7" && byText(".pp-crumb", "确认候选 P-7"), "Candidate editor deep link did not open");
      history.back();
      await waitFor(() => location.pathname === "/profile/42/queue" && byText(".pp-qcard", "列表页分页参数用 page/pageSize"), "Back navigation did not reopen the candidate");
    } else {
      await waitFor(() => byText(card, "来自仓库文件"), "Repository source did not render");
      if (scenario.includes("unavailable")) {
        await waitFor(() => byText(card + " button", "重试"), "Repository error did not render");
      } else if (scenario.includes("invalid")) {
        await waitFor(() => byText(card, "超过 64 KB"), "Invalid repository file did not render");
        find(card).scrollIntoView({ block: "center" });
      } else if (scenario.includes("missing")) {
        await waitFor(() => byText(card, "AGENTS.md · 未找到"), "Missing repository files did not render");
      } else {
        await waitFor(() => find(card + " summary"), "Repository file did not render");
        find(card + " summary").click();
        await waitFor(() => byText(card + " pre", "使用现有表单校验组件"), "Read-only content did not render");
        if (!scenario.includes("reporter")) {
          await waitFor(() => byText(".project-summary", "群组 sample/frontend"), "Inherited group setting did not render");
        }
      }
    }
    if (scenario.includes("conventions-overview")) {
      await openConvention("conventions");
      await waitFor(() => byText(".pp-conventions-overview", "候选待确认")
        && byText('.pp-conventions-overview a[href="/profile/42/queue"]', "候选审批 · 1"), "Overview counts and links did not render");
    }
    if (scenario.includes("candidate")) {
      if (!scenario.includes("direct-link")) await openConvention("queue");
      await waitFor(() => byText(".pp-qcard", "来源：人工"), "Candidate source did not render");
      const confirm = byText(".pp-qcard button", "确认生效");
      const evidence = find(".pp-qcard details.pp-qev");
      if (!evidence?.open) evidence?.querySelector("summary")?.click();
      await waitFor(() => evidence?.open && byText(".pp-evidence q", "这里可以复用统一的分页参数")?.getClientRects().length
        && find('.pp-evidence a[href$="/205#note_354"]')?.getClientRects().length, "Original candidate evidence is not visible");
      if (scenario.includes("reporter")) {
        if (confirm) throw new Error("Reporter can confirm a candidate");
      } else if (!confirm) {
        throw new Error("Maintainer could not confirm the candidate");
      } else if (scenario.includes("confirm")) {
        confirm.click();
        await waitFor(() => byText('[role="status"]', "P-7 已生效"), "Candidate approval did not render");
      }
    }
    await document.fonts.ready;
    await fetch("/visual-receipt", { method: "POST", body: JSON.stringify({ scenario }) });
  } catch (error) {
    await fetch("/visual-receipt", { method: "POST", body: JSON.stringify({ scenario, error: String(error) }) });
  }
})();
`;

it.skipIf(!chrome || !visual)("captures the actual repository and profile convention states in CI with synthetic responses", async () => {
  // Use the app's actual Vite entry, router, components and processed CSS.
  const { createServer: createViteServer } = await import(path.resolve(webRoot, "node_modules/vite/dist/node/index.js"));
  const vite = await createViteServer({
    root: webRoot,
    server: { middlewareMode: true, hmr: false, watch: null },
    appType: "custom",
  });
  const html = (await readFile(path.join(webRoot, "index.html"), "utf8"))
    .replace("</body>", '<script defer src="/visual-fixture.js"></script></body>');
  let receive: ((value: unknown) => void) | undefined;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname.startsWith("/api/")) {
      request.resume();
      const fixture = fixtureApi(url, request.method ?? "GET");
      response.writeHead(fixture.status ?? 200, { "content-type": "application/json" }).end(JSON.stringify(fixture.value));
    } else if (url.pathname === "/visual-receipt" && request.method === "POST") {
      let body = "";
      for await (const chunk of request) body += chunk;
      receive?.(JSON.parse(body));
      response.writeHead(204).end();
    } else if (url.pathname === "/visual-fixture.js") {
      response.writeHead(200, { "content-type": "application/javascript" }).end(browserScript);
    } else if (url.pathname.startsWith("/profile/42/")) {
      response.writeHead(200, { "content-type": "text/html" }).end(await vite.transformIndexHtml(url.pathname, html));
    } else {
      vite.middlewares(request, response);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No browser fixture socket");
  const origin = `http://127.0.0.1:${address.port}`;
  try {
    for (const { name, width, height, route: scenarioRoute } of scenarios.map((item) => ({ route, ...item }))) {
      active = name;
      accepted = false;
      const profile = await mkdtemp(path.join(os.tmpdir(), "phase-four-repository-conventions-"));
      const receipt = new Promise<unknown>((resolve) => { receive = resolve; });
      const child = spawn(chrome!, ["--headless", "--no-sandbox", "--disable-dev-shm-usage",
        ...consoleVisualChromeArgs, `--window-size=${width},${height}`, `--user-data-dir=${profile}`,
        `${origin}${scenarioRoute}?visual=${name}`], { stdio: "ignore" });
      const closed = once(child, "close");
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        expect(await Promise.race([
          receipt,
          closed.then(() => { throw new Error(`Chromium exited before ${name}`); }),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`No receipt for ${name}`)), 30_000); }),
        ])).toEqual({ scenario: name });
        expect(accepted).toBe(name === "profile-candidate-confirm");
        await captureConsoleVisual(profile, origin, "project-conventions", `${name}.png`, undefined, {
          width, height, scrollTo: width === 390
            ? name.includes("candidate") || name.includes("conventions-overview") ? ".pp-conventions-body" : ".profile-repository-conventions"
            : undefined,
          ...(name === "profile-conventions-overview-narrow" ? { check: overviewFitsNarrow } : {}),
        });
      } finally {
        clearTimeout(timer);
        child.kill();
        await closed.catch(() => undefined);
        await rm(profile, { force: true, recursive: true, maxRetries: 5 });
      }
    }
  } finally {
    await vite.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 150_000);
