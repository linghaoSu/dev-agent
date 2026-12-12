import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";

import { expect, it } from "vitest";

import { captureConsoleVisual, consoleVisualChromeArgs } from "./helpers/console-visual-capture.ts";

const chrome = process.env.WEBTTY_TEST_CHROMIUM;
const visual = process.env.CONSOLE_VISUAL_ARTIFACTS;
const webRoot = path.resolve("apps/web");

const scenarios = [
  { area: "skills", name: "skills-catalog-desktop", route: "/skills", width: 1440, height: 900 },
  { area: "skills", name: "skills-detail-desktop", route: "/skills/fe-review", width: 1440, height: 900 },
  { area: "skills", name: "skills-file-desktop", route: "/skills/fe-review", width: 1440, height: 900 },
  { area: "skills", name: "skills-binding-destination", route: "/skills", width: 1440, height: 900 },
  { area: "skills", name: "skills-bindings-narrow", route: "/skills/fe-review", width: 390, height: 844 },
  { area: "skills", name: "skills-register-narrow", route: "/skills/new", width: 390, height: 844 },
  { area: "skills", name: "skills-register-error", route: "/skills/new", width: 390, height: 844 },
  { area: "skills", name: "skills-register-result", route: "/skills/new", width: 1440, height: 900 },
  { area: "skills", name: "skills-register-group", route: "/skills/new", width: 1440, height: 900 },
  { area: "skills", name: "skills-readonly-desktop", route: "/skills/fe-review", width: 1440, height: 900 },
  { area: "skills", name: "skills-disabled-desktop", route: "/skills", width: 1440, height: 900 },
  { area: "skills", name: "skills-search-empty", route: "/skills", width: 1440, height: 900 },
  { area: "skills", name: "skills-discover-matches", route: "/skills", width: 1440, height: 900 },
  { area: "skills", name: "skills-discover-empty", route: "/skills", width: 390, height: 844 },
] as const;

const actor = {
  user: { id: 2, username: "alice", name: "Alice", scopes: ["api"], accessTokenExpiresAt: "2027-01-01T00:00:00Z" },
  docsUrl: "", canWrite: true, canManageArtifacts: false, canManageAgentAuth: false, skillRegistryEnabled: true,
};
const repositories = [
  { id: 42, name: "fe-agent", pathWithNamespace: "sample/frontend/fe-agent" },
  { id: 43, name: "fe-sdk", pathWithNamespace: "sample/frontend/fe-sdk" },
  { id: 44, name: "fe-icons", pathWithNamespace: "sample/ui/fe-icons" },
].map((repo) => ({ ...repo, webUrl: `https://gitlab.example/${repo.pathWithNamespace}` }));
const version = "a".repeat(40);
const skill = {
  name: "fe-review", scope: "personal", canManage: true, owner: "alice", kind: "git", status: "active",
  ref: "main", location: "https://gitlab.example/sample/skills.git", description: "前端评审方法：Vue / TS 约定、可访问性检查",
  skills: ["vue-strict", "vue-fix", "ts-review", "accessibility"].map((name) => ({
    name, path: `skills/${name}/SKILL.md`, description: "检查组件的渲染边界、状态更新和尺寸变化。",
  })),
  currentSha: version, createdAt: "2026-11-24T10:00:00Z", lastSyncedAt: "2026-12-07T11:00:00Z", warnings: [],
  referenceCount: 5,
};
const references = [{
  scopeKind: "group", scopeRef: "sample/frontend",
  slots: [{ role: "review", skill: "fe-review:vue-strict" }], extraSkills: [],
}, ...repositories.map((repo, index) => ({
  scopeKind: "project", scopeRef: String(repo.id), projectPath: repo.pathWithNamespace,
  slots: [{ role: index === 0 ? "fix" : "review", skill: `fe-review:${index === 0 ? "vue-fix" : "ts-review"}`,
    ...(index === 1 ? { pinnedSha: "b".repeat(40) } : {}) }], extraSkills: [],
})), {
  scopeKind: "project", scopeRef: "45", projectPath: "sample/frontends/admin",
  slots: [{ role: "review", skill: "fe-review:accessibility" }], extraSkills: [],
}];

let activeScenario = "";
let registered = false;
let projectBindingReads: string[] = [];
let registrationReads: Array<{ operation: string; scope?: string; groupPath?: string; location?: string }> = [];
const registeredName = "demo-skill";
function newPackage() {
  return activeScenario.includes("group")
    ? { ...skill, name: registeredName, scope: "group", ownerGroupPath: "sample/frontend" }
    : { ...skill, name: registeredName };
}

function fixtureApi(url: URL, method: string, requestBody: string): { status?: number; value: unknown } {
  switch (url.pathname) {
    case "/api/auth/gitlab/me": return { value: { ...actor, skillRegistryEnabled: !activeScenario.includes("disabled") } };
    case "/api/profile/integrated": return { value: {
      all: false, scope: { integrated: 3, upstream: 0, mirrors: 0, lastScannedAt: null }, upstream: [],
      projects: repositories.map((repo) => ({ projectId: repo.id, path: repo.pathWithNamespace })),
    } };
    case "/api/task-groups": return { value: { groups: [], total: 0 } };
    case "/api/approvals": return { value: { plans: [], approvals: [] } };
    case "/api/project-stars": return { value: { projectIds: [42] } };
    case "/api/credential-targets": return { value: { targets: [{
      kind: "project", ref: "43", label: "sample/frontend/fe-sdk", bindingCount: 0, accessLevel: 40,
    }], truncated: false } };
    case "/api/credential-targets/bound": return { value: { targets: [], degraded: false } };
    case "/api/projects/43/credential-bindings": return { value: { bindings: [] } };
    case "/api/skills/v1/bindings/project/43": {
      projectBindingReads.push(method);
      const own = { skill: "fe-review:ts-review", pinnedSha: "b".repeat(40) };
      return { value: {
        own: { roles: { review: own }, extraSkills: [], updatedAt: "2026-12-01T00:00:00Z" },
        slots: [{ role: "review", own, effective: { ...own, scopeKind: "project", scopeRef: "43" } }],
        extraSkills: [], canWrite: true,
      } };
    }
    case "/api/skills/v1/sources":
      if (method === "POST") {
        const { scope, groupPath, location } = JSON.parse(requestBody);
        registrationReads.push({ operation: "register", scope, groupPath, location });
        registered = true;
        return { value: newPackage() };
      }
      return { value: { sources: url.searchParams.has("deleted") ? [] : registered ? [skill, newPackage()] : [skill] } };
    case "/api/skills/v1/search": return { value: { hits: url.searchParams.get("q") === "vue" ? [{
      packageName: skill.name, qualifiedName: "fe-review:vue-strict", scope: "personal",
      mine: true, owner: "alice", skill: skill.skills[0],
    }] : [] } };
    case "/api/skills/v1/sources/inspect": {
      const { scope, groupPath, location } = JSON.parse(requestBody);
      registrationReads.push({ operation: "inspect", scope, groupPath, location });
      return activeScenario.includes("error")
        ? { status: 400, value: { error: "模拟来源无法读取，请检查仓库地址" } }
        : { value: { kind: "package", fetchedVersion: version, name: registeredName, registrable: true,
          packages: [{ packageName: registeredName, hasSkills: true, skills: skill.skills, warnings: [], nameStatus: { state: "available" } }],
        } };
    }
    case "/api/skills/v1/sources/fe-review": return { value: { ...skill, canManage: !activeScenario.includes("readonly") } };
    case "/api/skills/v1/sources/demo-skill": return { value: newPackage() };
    case "/api/skills/v1/sources/fe-review/references": return {
      value: { name: "fe-review", currentSha: version, hiddenCount: 0, references },
    };
    case "/api/skills/v1/sources/fe-review/skills/vue-strict": return {
      value: { content: "# vue-strict\n\n先定位受影响的组件与调用方。复核空数据、首帧渲染和容器宽度，再记录可复现的问题。" },
    };
    case "/api/skills/v1/roles": return { value: { roles: [{ id: "review", label: "评审" }, { id: "fix", label: "修复" }]
      .map((role) => ({ ...role, description: "任务方法", genericMethodology: "使用通用方法", triggers: [], contract: [] })) } };
    default: return { status: 404, value: { message: "Endpoint not used by catalog fixture" } };
  }
}

const browserScript = String.raw`
const scenario = new URLSearchParams(location.search).get("visual");
const find = (selector) => document.querySelector(selector);
const byText = (selector, text) => [...document.querySelectorAll(selector)].find((item) => item.textContent.includes(text));
async function waitFor(check, description) {
  const deadline = performance.now() + 12000;
  while (!check()) {
    if (performance.now() >= deadline) throw new Error(typeof description === "function" ? description() : description);
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
}
(async () => {
  try {
    if (scenario === "skills-catalog-desktop") {
      await waitFor(() => byText(".skill-pkg-name", "fe-review"), "Skill catalog did not render");
    } else if (scenario === "skills-detail-desktop" || scenario === "skills-file-desktop" || scenario.includes("readonly")) {
      await waitFor(() => byText(".skill-item-name", "vue-strict"), "Package detail did not render");
      if (scenario === "skills-file-desktop" || scenario.includes("readonly")) {
        byText(".skill-item-name", "vue-strict").click();
        await waitFor(() => scenario.includes("readonly")
          ? byText(".skill-item-details", "只有技能包管理者") : find(".skill-file-content")?.textContent.includes("# vue-strict"), "Skill visibility did not render");
      }
    } else if (scenario === "skills-binding-destination") {
      await waitFor(() => byText(".skill-pkg-name", "fe-review"), "No catalog link");
      byText(".skill-pkg-name", "fe-review").click();
      await waitFor(() => location.pathname === "/skills/fe-review"
        && byText('[aria-controls="skill-detail-bindings"]', "5 处"), "Catalog detail did not open");
      byText('[aria-controls="skill-detail-bindings"]', "5 处").click();
      await waitFor(() => byText(".skill-bind-scope a", "sample/frontend/fe-sdk"), "Missing visible project binding");
      byText(".skill-bind-scope a", "sample/frontend/fe-sdk").click();
      await waitFor(() => location.pathname === "/settings/project",
        () => "Binding did not navigate to project settings: " + location.pathname);
      const query = new URLSearchParams(location.search);
      if (location.hash !== "#skill-binding") throw new Error("Wrong binding hash: " + location.hash);
      if (query.get("scope") !== "project:43" || query.get("slot") !== "review") {
        throw new Error("Wrong project scope or review slot in " + location.search);
      }
      const reviewSelector = '[data-skill-slot="review"].skill-slot-focus select';
      await waitFor(() => find(reviewSelector), () => "Focused review slot missing: "
        + (find("#skill-binding")?.textContent.slice(0, 220) ?? "skill section not mounted"));
      await waitFor(() => find(reviewSelector).value === "fe-review:ts-review" && !find(reviewSelector).disabled,
        () => "Expected writable ts-review binding, got " + find(reviewSelector).value
          + " (disabled: " + find(reviewSelector).disabled + ")");
      find('[data-skill-slot="review"]').scrollIntoView({ block: "center" });
    } else if (scenario === "skills-bindings-narrow") {
      await waitFor(() => byText('[aria-controls="skill-detail-bindings"]', "5 处"), "Visible binding count did not render");
      byText('[aria-controls="skill-detail-bindings"]', "5 处").click();
      await waitFor(() => find(".skill-bind-entry"), "Bindings did not render");
      find(".skill-bind-entry").scrollIntoView({ block: "start" });
    } else if (scenario.includes("register")) {
      await waitFor(() => byText(".skill-wizard-head h2", "登记技能包"), "Registration form did not render");
      const form = find(".skill-register-source");
      form.scrollIntoView({ block: "center" });
      const address = form.querySelector("input");
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(address, "https://gitlab.example/sample/skills.git");
      address.dispatchEvent(new Event("input", { bubbles: true }));
      const group = scenario.includes("group");
      if (group) {
        form.querySelector("select").value = "group";
        form.querySelector("select").dispatchEvent(new Event("change", { bubbles: true }));
        await waitFor(() => form.querySelector('input[placeholder="如 demo/platform"]'), "Group field did not appear");
        const groupPath = form.querySelector('input[placeholder="如 demo/platform"]');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(groupPath, "sample/frontend");
        groupPath.dispatchEvent(new Event("input", { bubbles: true }));
      }
      if (!scenario.includes("narrow")) {
        await waitFor(() => !byText("button", "检查来源").disabled, "Registration source did not update");
        byText("button", "检查来源").click();
        if (scenario.includes("error")) {
          await waitFor(() => byText('[role=alert]', "模拟来源无法读取"), "Registration failure did not render");
        } else {
          await waitFor(() => byText("button", "下一步：确认") && !byText("button", "下一步：确认").disabled, "Inspection did not render");
          byText("button", "下一步：确认").click();
          await waitFor(() => byText(".skill-wizard-foot button", "登记")
            && (!group || byText(".skill-wizard-foot", "归属 group sample/frontend")), "Confirmation did not render the selected scope");
          byText(".skill-wizard-foot button", "登记").click();
          await waitFor(() => location.pathname === "/skills/demo-skill" && byText(".skill-detail-facts", "当前版本"), "Registered skill did not open");
          find('nav a[href="/skills"]').click();
          await waitFor(() => byText(".skill-pkg-name", "demo-skill"), "Registered skill was missing from the catalog");
        }
      }
    } else if (scenario.includes("disabled")) {
      await waitFor(() => find(".app-shell") && !find('.nav-list a[href="/skills"]') && !find(".skill-packages-view"), "Disabled registry remained available");
    } else if (scenario.includes("discover")) {
      await waitFor(() => byText('[role=tab]', "发现"), "Discovery tab did not render");
      byText('[role=tab]', "发现").click();
      await waitFor(() => find('input[aria-label="搜索所有公开技能"]'), "Discovery search did not render");
      const input = find('input[aria-label="搜索所有公开技能"]');
      const empty = scenario.includes("empty");
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, empty ? "not-found" : "vue");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await new Promise((resolve) => requestAnimationFrame(resolve));
      find('form[role="search"] button[type="submit"]').click();
      await waitFor(() => empty ? byText(".empty-state", "没有匹配的技能") : byText(".skill-discover-hit", "vue-strict"), "Discovery results did not render");
      if (empty) find("#skill-discover-heading").scrollIntoView({ block: "start" });
    } else if (scenario.includes("search-empty")) {
      await waitFor(() => byText(".skill-pkg-name", "fe-review"), "Skill catalog did not render");
      const input = find('input[aria-label="过滤技能包"]');
      if (!input) throw new Error("Skill search was absent");
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "definitely-absent");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await waitFor(() => !byText(".skill-pkg-name", "fe-review") && find(".empty-state"), "Empty search did not render");
    }
    await document.fonts.ready;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await fetch("/visual-receipt", { method: "POST", body: JSON.stringify({ scenario }) });
  } catch (error) {
    await fetch("/visual-receipt", { method: "POST", body: JSON.stringify({ scenario, error: String(error) }) });
  }
})();
`;

it.skipIf(!chrome || !visual)("captures the actual skill package pages in CI with synthetic responses", async () => {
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
      let requestBody = "";
      for await (const chunk of request) requestBody += chunk;
      const fixture = fixtureApi(url, request.method ?? "GET", requestBody);
      response.writeHead(fixture.status ?? 200, { "content-type": "application/json" }).end(JSON.stringify(fixture.value));
    } else if (url.pathname === "/visual-receipt" && request.method === "POST") {
      let body = "";
      for await (const chunk of request) body += chunk;
      receive?.(JSON.parse(body));
      response.writeHead(204).end();
    } else if (url.pathname === "/visual-fixture.js") {
      response.writeHead(200, { "content-type": "application/javascript" }).end(browserScript);
    } else if (url.pathname.startsWith("/skills") || url.pathname === "/settings/project" || url.pathname === "/tasks") {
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
    for (const { name, route, area, width, height } of scenarios) {
      activeScenario = name;
      registered = false;
      projectBindingReads = [];
      registrationReads = [];
      const profile = await mkdtemp(path.join(os.tmpdir(), "phase-four-skill-layout-"));
      const receipt = new Promise<unknown>((resolve) => { receive = resolve; });
      const child = spawn(chrome!, ["--headless", "--no-sandbox", "--disable-dev-shm-usage",
        ...consoleVisualChromeArgs, `--window-size=${width},${height}`, `--user-data-dir=${profile}`,
        `${origin}${route}?visual=${name}`], { stdio: "ignore" });
      const closed = once(child, "close");
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const browserReceipt = await Promise.race([
          receipt,
          closed.then(() => { throw new Error(`Chromium exited before ${name}`); }),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`No receipt for ${name}`)), 30_000); }),
        ]);
        if (name === "skills-binding-destination") {
          expect({ browserReceipt, projectBindingMethods: [...new Set(projectBindingReads)] }).toEqual({
            browserReceipt: { scenario: name }, projectBindingMethods: ["GET"],
          });
        } else {
          expect(browserReceipt).toEqual({ scenario: name });
        }
        if (name === "skills-register-group") {
          expect(registrationReads).toEqual(["inspect", "inspect", "register"].map((operation) => ({
            operation, scope: "group", groupPath: "sample/frontend", location: "https://gitlab.example/sample/skills.git",
          })));
        }
        await captureConsoleVisual(profile, origin, area, `${name}.png`, undefined, { width, height });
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
