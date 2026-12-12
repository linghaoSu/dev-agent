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

const scenarios = ([
  ["catalog", "/skills"], ["detail", "/skills"], ["bindings", "/skills"], ["binding-destination", "/skills"],
  ["register-form", "/skills"], ["register-cancel", "/skills"], ["register-group", "/skills"], ["register-error", "/skills"], ["readonly", "/skills/fe-review"],
  ["disabled", "/skills"], ["discover-matches", "/skills"], ["discover-empty", "/skills"],
] as const).flatMap(([state, route]) => [
  { name: `skills-${state}-desktop`, state, route, width: 1440, height: 900 },
  { name: `skills-${state}-narrow`, state, route, width: 390, height: 844 },
]);

const actor = {
  user: { id: 2, username: "alice", name: "Alice", scopes: ["api"], accessTokenExpiresAt: "2027-01-01T00:00:00Z" },
  docsUrl: "", canWrite: true, canManageAgentAuth: false, skillRegistryEnabled: true,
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

const decision = { enabled: false, source: { layer: "system", mode: "disabled" } };
const inheritedReviewPreference = { scope: "project", projectId: 43, mode: "inherit", systemMode: "disabled",
  lock: "system", effective: decision, inherited: decision, updatedAt: null, updatedByUserId: null };
const zeroSide = { taskCount: 0, totalTokens: 0, uncachedTokens: 0 };
const preferenceSource = { scopeKind: "system", scopeRef: null };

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
  const projectId = url.pathname.split("/").includes("42") ? 42 : 43;
  switch (url.pathname) {
    case "/api/auth/gitlab/me": return { value: { ...actor, skillRegistryEnabled: !activeScenario.includes("disabled") } };
    case "/api/projects/connected":
    case "/api/profile/integrated": return { value: {
      all: false, scope: { integrated: 3, upstream: 0, mirrors: 0, lastScannedAt: null }, upstream: [],
      projects: repositories.map((repo) => ({ projectId: repo.id, path: repo.pathWithNamespace })),
    } };
    case "/api/task-groups": return { value: { groups: [], total: 0 } };
    case "/api/approvals": return { value: { plans: [], approvals: [] } };
    case "/api/project-stars": return { value: { projectIds: [42] } };
    case "/api/credential-targets": return { value: { targets: [{
      kind: "project", ref: "43", label: "sample/frontend/fe-sdk", bindingCount: 0, accessLevel: 40,
    }, {
      kind: "project", ref: "42", label: "sample/frontend/fe-agent", bindingCount: 0, accessLevel: 40,
    }], truncated: false } };
    case "/api/credential-targets/bound": return { value: { targets: [], degraded: false } };
    case "/api/auth-sources": return { value: { agents: [], readOnly: true } };
    case "/api/runners": return { value: { runners: [], defaultAgent: "codex", readOnly: true } };
    case "/api/credentials": return { value: { credentials: [] } };
    case "/api/preferences/project/42":
    case "/api/preferences/project/43": return { value: {
      scopeKind: "project", scopeRef: String(projectId), defaultAgent: null, perAgent: null, updatedAt: null, updatedByUserId: null, layeredPreferenceEffective: true,
    } };
    case "/api/preferences/effective": return { value: {
      defaultAgent: { value: "codex", source: preferenceSource }, perAgent: {}, chain: [preferenceSource], layeredPreferenceEffective: true,
    } };
    case "/api/projects/42/review-auto-resolve":
    case "/api/projects/43/review-auto-resolve": return { value: { ...inheritedReviewPreference, projectId } };
    case "/api/projects/42/review-view":
    case "/api/projects/43/review-view": return { value: { ...inheritedReviewPreference, projectId, deploymentEnabled: true, operatorDisabled: false } };
    case "/api/projects/42/review-view/usage":
    case "/api/projects/43/review-view/usage": return { value: {
      windowDays: 30, since: "2026-11-08", until: "2026-12-07", view: zeroSide, review: zeroSide,
      viewParts: { generate: zeroSide, autoCompare: zeroSide, manualCompare: zeroSide }, ratio: { total: null, uncached: null },
    } };
    case "/api/projects/42/prompt":
    case "/api/projects/43/prompt": return { value: { prompt: "", canEdit: true } };
    case "/api/projects/42/review-view/ignore-rules":
    case "/api/projects/43/review-view/ignore-rules": return { value: {
      scope: { layer: "project", projectId, path: projectId === 42 ? "sample/frontend/fe-agent" : "sample/frontend/fe-sdk" }, rules: [], inherited: [], effective: [],
      readOnly: false, updatedAt: null, updatedByUserId: null,
    } };
    case "/api/projects/42/credential-bindings":
    case "/api/projects/43/credential-bindings": return { value: { bindings: [] } };
    case "/api/skills/v1/bindings/project/42":
    case "/api/skills/v1/bindings/project/43": {
      projectBindingReads.push(method);
      const scopeRef = url.pathname.endsWith("/42") ? "42" : "43";
      const role = scopeRef === "42" ? "fix" : "review";
      const own = role === "fix" ? { skill: "fe-review:vue-fix" } : { skill: "fe-review:ts-review", pinnedSha: "b".repeat(40) };
      return { value: {
        own: { roles: { [role]: own }, extraSkills: [], updatedAt: "2026-12-01T00:00:00Z" },
        slots: [{ role, own, effective: { ...own, scopeKind: "project", scopeRef } }],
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

async function pressEnter(profile: string, origin: string): Promise<void> {
  const [port] = (await readFile(path.join(profile, "DevToolsActivePort"), "utf8")).split("\n");
  const debuggerOrigin = `http://127.0.0.1:${Number(port)}`;
  const targets = await (await fetch(`${debuggerOrigin}/json/list`, { signal: AbortSignal.timeout(5_000) })).json() as Array<{
    type: string; url: string; webSocketDebuggerUrl?: string;
  }>;
  const target = targets.find(item => item.type === "page" && item.url.startsWith(`${origin}/`));
  if (!target?.webSocketDebuggerUrl || new URL(target.webSocketDebuggerUrl).host !== new URL(debuggerOrigin).host) {
    throw new Error("No connected fixture page to receive the keyboard action");
  }
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  // A native <button> activates on the printable Enter keypress. rawKeyDown alone only activates links.
  const send = (id: number, type: "keyDown" | "keyUp") => socket.send(JSON.stringify({ id, method: "Input.dispatchKeyEvent",
    params: { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, ...(type === "keyDown" ? { text: "\r" } : {}) } }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Chromium did not receive Enter")), 5_000);
      socket.addEventListener("error", () => reject(new Error("Chromium keyboard connection failed")), { once: true });
      socket.addEventListener("open", () => send(1, "keyDown"), { once: true });
      socket.addEventListener("message", event => {
        const result = JSON.parse(String(event.data)) as { id?: number; error?: { message?: string } };
        if (result.error) return reject(new Error(result.error.message ?? "Chromium rejected Enter"));
        if (result.id === 1) send(2, "keyUp");
        if (result.id === 2) resolve();
      });
    });
  } finally { clearTimeout(timer); socket.close(); }
}

const browserScript = String.raw`
const scenario = new URLSearchParams(location.search).get("visual");
const find = (selector) => document.querySelector(selector);
const byText = (selector, text) => [...document.querySelectorAll(selector)].find((item) => item.textContent.includes(text));
async function openWithEnter(node) {
  node.focus();
  if (document.activeElement !== node) throw new Error("The requested action cannot receive focus");
  const event = await fetch("/visual-enter", { method: "POST" });
  if (!event.ok) throw new Error(await event.text());
}
async function waitFor(check, description) {
  const deadline = performance.now() + 12000;
  while (!check()) {
    if (performance.now() >= deadline) throw new Error(typeof description === "function" ? description() : description);
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
}
(async () => {
  try {
    if (scenario.includes("-catalog-")) {
      await waitFor(() => byText(".skill-pkg-name", "fe-review"), "Skill catalog did not render");
    } else if (scenario.includes("-detail-") || scenario.includes("readonly")) {
      if (!scenario.includes("readonly")) {
        await waitFor(() => byText(".skill-pkg-name", "fe-review"), "Catalog package did not render");
        await openWithEnter(byText(".skill-pkg-name", "fe-review"));
      }
      await waitFor(() => byText(".skill-item-name", "vue-strict"), "Package detail did not render");
      byText(".skill-item-name", "vue-strict").click();
      await waitFor(() => scenario.includes("readonly")
        ? byText(".skill-item-details", "只有技能包管理者") : find(".skill-file-content")?.textContent.includes("# vue-strict"), "Skill visibility did not render");
    } else if (scenario.includes("-bindings-") || scenario.includes("binding-destination")) {
      await waitFor(() => byText(".skill-pkg-name", "fe-review"), "No catalog link");
      byText(".skill-pkg-name", "fe-review").click();
      await waitFor(() => location.pathname === "/skills/fe-review"
        && byText('[aria-controls="skill-detail-bindings"]', "5 处"), "Catalog detail did not open");
      byText('[aria-controls="skill-detail-bindings"]', "5 处").click();
      await waitFor(() => byText(".skill-bind-scope a", "sample/frontend/fe-sdk"), "Missing visible project binding");
      if (scenario.includes("-bindings-")) {
        const entries = [...document.querySelectorAll(".skill-bind-entry")];
        if (entries.length !== 5) throw new Error("The five binding destinations were not listed");
        const long = byText(".skill-bind-entry code", "accessibility");
        const pinned = byText(".skill-bind-entry", "固定 bbbbbbbbbbbb");
        if (!long || !pinned) throw new Error("Missing skill name or fixed version");
        pinned.scrollIntoView({ block: "center" });
      } else {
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
        await waitFor(() => !document.body.textContent.includes("无法读取忽略规则"), "The skill destination has an invalid ignore-rule fixture");
        const picker = find(".target-picker .target-filter");
        await waitFor(() => !picker.disabled, "Project switcher did not load");
        picker.focus();
        const other = () => byText('.target-picker [role="option"]', "sample/frontend/fe-agent");
        await waitFor(other, "The alternative project was not offered");
        other().dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
        await waitFor(() => new URLSearchParams(location.search).get("scope") === "project:42" &&
          find('[data-skill-slot="fix"] select')?.value === "fe-review:vue-fix", "Project switch lost the selected binding");
        if (location.hash || new URLSearchParams(location.search).has("slot") || find(reviewSelector)) {
          throw new Error("The previous slot deep link leaked into another project");
        }
        history.back();
        await waitFor(() => new URLSearchParams(location.search).get("scope") === "project:43" &&
          location.hash === "#skill-binding" && find(reviewSelector)?.value === "fe-review:ts-review",
          "Back did not restore the original project and review slot");
        find('[data-skill-slot="review"]').scrollIntoView({ block: "center" });
      }
    } else if (scenario.includes("register")) {
      await waitFor(() => byText("button", "登记技能包"), "Catalog registration action did not render");
      byText("button", "登记技能包").click();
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
      if (scenario.includes("register-cancel")) {
        await waitFor(() => !byText("button", "检查来源").disabled, "Registration source did not update before cancellation");
        await openWithEnter(byText(".skill-source-foot button", "取消"));
        await waitFor(() => location.pathname === "/skills" && byText(".skill-pkg-name", "fe-review"), "Cancelling the registration did not return to the catalog");
      } else if (!scenario.includes("register-form")) {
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
    }
    await document.fonts.ready;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    if (document.documentElement.scrollWidth > document.documentElement.clientWidth + 1) throw new Error("Console overflows horizontally");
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
  let activeProfile: string | undefined;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname.startsWith("/api/")) {
      let requestBody = "";
      for await (const chunk of request) requestBody += chunk;
      const fixture = fixtureApi(url, request.method ?? "GET", requestBody);
      response.writeHead(fixture.status ?? 200, { "content-type": "application/json" }).end(JSON.stringify(fixture.value));
    } else if (url.pathname === "/visual-enter" && request.method === "POST" && activeProfile) {
      try {
        await pressEnter(activeProfile, origin);
        response.writeHead(204).end();
      } catch (error) { response.writeHead(500).end(String(error)); }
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
    for (const { name, state, route, width, height } of scenarios) {
      activeScenario = name;
      registered = false;
      projectBindingReads = [];
      registrationReads = [];
      const profile = await mkdtemp(path.join(os.tmpdir(), "phase-four-skill-layout-"));
      activeProfile = profile;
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
        if (state === "binding-destination") {
          expect({ browserReceipt, projectBindingMethods: [...new Set(projectBindingReads)] }).toEqual({
            browserReceipt: { scenario: name }, projectBindingMethods: ["GET"],
          });
        } else {
          expect(browserReceipt).toEqual({ scenario: name });
        }
        if (state === "register-group") {
          expect(registrationReads).toEqual(["inspect", "inspect", "register"].map((operation) => ({
            operation, scope: "group", groupPath: "sample/frontend", location: "https://gitlab.example/sample/skills.git",
          })));
        }
        if (state === "register-cancel") expect(registrationReads).toEqual([]);
        if (state === "register-error") {
          expect(registrationReads.map(({ operation }) => operation)).toEqual(["inspect"]);
        }
        const check = state === "bindings" ? `(() => {
          const tokens = [...document.querySelectorAll(".skill-bind-entry code")];
          return ["accessibility", "bbbbbbbbbbbb"].every(text => {
            const node = tokens.find(token => token.textContent === text);
            if (!node) return false;
            const range = document.createRange();
            range.selectNodeContents(node);
            return range.getClientRects().length === 1;
          });
        })()` : "true";
        await captureConsoleVisual(profile, origin, "skills", `${name}.png`, undefined, {
          width, height, check: `document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1 && (${check})`,
          ...(state === "binding-destination" ? { scrollTo: '[data-skill-slot="review"]' } : {}),
        });
      } finally {
        clearTimeout(timer);
        activeProfile = undefined;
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
}, 210_000);
