import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

const require = createRequire(import.meta.url);
const esbuild = createRequire(require.resolve("../apps/web/node_modules/vite/package.json"))("esbuild") as {
  build(options: Record<string, unknown>): Promise<{ outputFiles: Array<{ text: string }> }>;
};
const chrome = process.env.WEBTTY_TEST_CHROMIUM;


const fixture = String.raw`
import { createRoot } from "react-dom/client";
import { BrowserRouter, Route, Routes } from "react-router-dom";
import { SkillPackagesView } from "./src/views/skills/SkillPackagesView.tsx";

const version = "a".repeat(40);
const packageName = "sample-tools";
const file = "/api/skills/v1/sources/" + packageName + "/skills/small-review";
const content = "# Review\n\n<script>window.unexpectedScriptRan = true</script>";
const source = {
  name: packageName, scope: "personal", kind: "git", owner: "fixture", canManage: true,
  location: "https://example.com/sample/tools.git", ref: "main", status: "active",
  description: "Small review helpers", currentSha: version, warnings: [],
  createdAt: "2026-10-01T00:00:00.000Z", lastSyncedAt: "2026-10-02T00:00:00.000Z",
  skills: [{ name: "small-review", path: "skills/r/SKILL.md", description: "Inspect changed lines." }],
  referenceCount: 3, outdatedPinCount: 1,
};
const created = { ...source, name: "new", referenceCount: 1, description: "Another project", outdatedPinCount: 0 };
let registered = false;
let delayList = false;
let releaseList;
let detailReads = 0;
const reads = [];
const networkFetch = window.fetch.bind(window);
window.fetch = (input, options) => {
  const url = new URL(input, location.origin);
  const endpoint = "/api/skills/v1";
  const pkg = endpoint + "/sources/" + packageName;
  if (!url.pathname.startsWith("/api/")) return networkFetch(input, options);
  if (url.pathname === endpoint + "/sources/inspect") return Promise.resolve(Response.json({
    kind: "package", fetchedVersion: version, name: created.name, registrable: true,
    packages: [{ packageName: created.name, hasSkills: true, skills: created.skills, warnings: [], nameStatus: { state: "available" } }],
  }));
  if (url.pathname === endpoint + "/sources/" + created.name) return Promise.resolve(Response.json(created));
  if (url.pathname === endpoint + "/sources/" + created.name + "/references")
    return Promise.resolve(Response.json({ references: [{
      scopeKind: "project", scopeRef: "43", projectPath: "sample/other",
      slots: [{ role: "review", skill: "new:small-review" }], extraSkills: [],
    }], hiddenCount: 0 }));
  if (url.pathname === endpoint + "/sources") {
    if (options?.method === "POST") {
      registered = JSON.parse(options.body).name === created.name;
      return Promise.resolve(Response.json(created));
    }
    if (url.searchParams.has("deleted")) return Promise.resolve(Response.json({ sources: [] }));
    const response = Response.json({ sources: registered ? [source, created] : [source] });
    if (delayList) return new Promise(resolve => { delayList = false; releaseList = () => resolve(response); });
    return Promise.resolve(response);
  }
  if (url.pathname === pkg) {
    detailReads++;
    return Promise.resolve(Response.json(source));
  }
  if (url.pathname === pkg + "/references") return Promise.resolve(Response.json({
    name: packageName, currentSha: version, hiddenCount: 2, references: [{
      scopeKind: "project", scopeRef: "42", projectPath: "sample/web",
      slots: [
        { role: "review", skill: packageName + ":small-review", pinnedSha: "b".repeat(40) },
        { role: "fix", skill: packageName + ":small-review" },
      ],
      extraSkills: [],
    }],
  }));
  if (url.pathname === endpoint + "/roles") return Promise.resolve(Response.json({ roles: [{ id: "review", label: "评审" }] }));
  if (url.pathname === file) {
    reads.push(url.searchParams.get("version"));
    return Promise.resolve(Response.json({ content }));
  }
  return Promise.resolve(Response.json({ error: "Fixture endpoint unavailable" }, { status: 404 }));
};

const root = createRoot(document.getElementById("fixture"));
const show = userId => root.render(userId === null ? <p id="logged-out">Signed out</p> : <BrowserRouter>
  <Routes><Route path="/skills/*" element={<SkillPackagesView userId={userId} canAdmin={false} onUnauthorized={() => {}} />} /></Routes>
</BrowserRouter>);
show(2);

const find = (selector, text) => [...document.querySelectorAll(selector)].find((item) => item.textContent.includes(text));
async function waitFor(check, description) {
  const deadline = performance.now() + 5000;
  while (!check()) {
    if (performance.now() >= deadline) throw new Error(description);
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
}
try {
  const search = () => document.querySelector('[aria-label="过滤技能包"]');
  const owner = name => find('[aria-label="按归属筛选"] button', name);
  const attention = () => find("button", "只看需要处理");
  const setValue = (field, value) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const defaults = () => search()?.value === "" && owner("全部")?.matches('[aria-pressed=true]') && attention()?.matches('[aria-pressed=false]');
  const filtered = () => search()?.value === "helpers" && owner("我管理的")?.matches('[aria-pressed=true]') && attention()?.matches('[aria-pressed=true]');
  const applyFilters = async () => {
    setValue(search(), "helpers");
    owner("我管理的").click();
    attention().click();
    await waitFor(filtered, "Could not filter by text, owner and attention together");
  };
  const cleanAddress = () => {
    if (location.href.includes("helpers") || JSON.stringify(history.state).includes("helpers"))
      throw new Error("Local catalog search was copied into navigation history");
  };
  const backToList = () => document.querySelector('nav a[href="/skills"]').click();
  const register = () => find("button", "登记技能包");
  const row = () => find(".skill-pkg-name", packageName);
  await waitFor(() => find(".skill-pkg-name", packageName), "Catalog did not load");
  await applyFilters();
  find(".skill-pkg-name", packageName).click();
  const skill = () => find('button[aria-controls="skill-detail-small-review"]', "small-review");
  await waitFor(() => location.pathname === "/skills/" + packageName && skill(), "Package detail did not open");
  const lazy = reads.length === 0 && skill().getAttribute("aria-expanded") === "false";
  skill().click();
  await waitFor(() => document.querySelector(".skill-file-content"), "Skill text did not load");
  const literal = document.querySelector(".skill-file-content").textContent === content
    && !window.unexpectedScriptRan && Boolean(find(".skill-item-path", "skills/r/SKILL.md"));
  skill().click();
  await waitFor(() => skill().getAttribute("aria-expanded") === "false", "Skill row did not collapse");
  const bindings = () => find('[aria-controls="skill-detail-bindings"]', "绑定去向");
  await waitFor(() => bindings()?.textContent.includes("1 处"), "Visible binding count did not load");
  bindings().click();
  await waitFor(() => find(".skill-bind-entry", "sample/web"), "Binding destination did not load");
  const destination = find(".skill-bind-scope a", "sample/web");
  const verification = {
    lazy, exactVersion: reads[0], literal, collapsed: !document.querySelector(".skill-file-content"),
    visibleCount: bindings().textContent.includes("1 处") && document.querySelectorAll(".skill-bind-entry").length === 2
      && Boolean(find(".skill-bind-foot", "1 个可见范围，按槽位和按需技能分为 2 条绑定")),
    hiddenCount: Boolean(find(".skill-bind-foot", "另有 2 处")),
    bindingTarget: destination?.href.includes("scope=project%3A42") &&
      destination.href.includes("slot=review") && destination.hash === "#skill-binding" &&
      Boolean(find(".skill-bind-entry", "固定 bbbbbbbbbbbb")),
  };
  cleanAddress();
  backToList();
  await waitFor(() => filtered() && document.activeElement === row(), "Breadcrumb did not restore the filtered package link");
  cleanAddress();
  const count = () => document.querySelector(".skill-pkg-bindings a");
  count().click();
  await waitFor(() => location.search === "?tab=bindings" && find(".skill-bind-entry", "sample/web"), "Count link failed");
  history.back();
  await waitFor(() => filtered() && document.activeElement === count(), "Back lost the binding link or filters");
  register().click();
  await waitFor(() => location.pathname === "/skills/new" && find(".skill-wizard-head h2", "登记技能包"), "Registration did not open");
  find(".skill-source-foot button", "取消").click();
  await waitFor(() => filtered() && row() && document.activeElement === register(), "Cancelled registration lost its origin");

  row().click();
  await waitFor(skill, "No detail before a delayed catalog response");
  delayList = true;
  backToList();
  await waitFor(() => filtered() && releaseList, "List request not held");
  search().focus();
  setValue(search(), "sample");
  releaseList();
  await waitFor(row, "Held list did not resume");
  if (document.activeElement !== search() || search().value !== "sample") throw new Error("A delayed response stole focus or replaced new input");
  setValue(search(), "helpers");
  await waitFor(filtered, "Failed to restore local filter");
  register().click();
  await waitFor(() => document.querySelector(".skill-register-source input"), "Missing registration source");
  setValue(document.querySelector(".skill-register-source input"), "https://example.com/group/new.git");
  await waitFor(() => !find("button", "检查来源").disabled, "Source input did not update");
  find("button", "检查来源").click();
  await waitFor(() => find("button", "下一步：确认")?.disabled === false, "Could not inspect source");
  find("button", "下一步：确认").click();
  await waitFor(() => find(".skill-wizard-foot button", "登记"), "No confirmation step");
  find(".skill-wizard-foot button", "登记").click();
  await waitFor(() => location.pathname === "/skills/package/new" && find(".skill-detail-facts", "当前版本"), "New package did not open");
  history.back();
  await waitFor(() => defaults() && document.activeElement === find(".skill-pkg-name", created.name), "Success did not clear old filters and focus the new package");

  const newRow = () => find(".skill-pkg-name", created.name);
  newRow().click();
  await waitFor(() => location.pathname === "/skills/package/new" && skill(), "Package name opened registration");
  backToList();
  await waitFor(newRow, "Missing package after returning from detail");
  newRow().closest(".skill-pkg-row").querySelector(".skill-pkg-bindings a").click();
  await waitFor(() => location.pathname === "/skills/package/new" && find(".skill-bind-entry", "sample/other"),
    "The binding count did not open the new package's bindings");
  backToList();
  await waitFor(() => defaults() && row(), "No catalog after viewing bindings");

  await applyFilters();
  row().click();
  await waitFor(skill, "No detail before account switch");
  const previousReads = detailReads;
  show(3);
  await waitFor(() => detailReads > previousReads && skill(), "New account did not load its own detail");
  backToList();
  await waitFor(() => defaults() && row(), "Account switch inherited another account's catalog");
  await applyFilters();
  row().click();
  await waitFor(skill, "No detail before logout");
  show(null);
  await waitFor(() => document.getElementById("logged-out"), "Logout did not unmount the skill registry");
  show(3);
  await waitFor(skill, "Could not reopen the direct link after login");
  backToList();
  await waitFor(() => defaults() && row(), "A new session inherited the old search");
  await networkFetch("/receipt", { method: "POST", body: JSON.stringify({ ...verification, registration: true }) });
} catch (error) {
  await networkFetch("/receipt", { method: "POST", body: JSON.stringify({ error: String(error) }) });
}
`;

it.skipIf(!chrome)("opens catalog details, synchronized skill text, visible bindings and registration in Chromium", async () => {
  const bundle = await esbuild.build({
    bundle: true, write: false, jsx: "automatic", platform: "browser", format: "esm",
    define: { "import.meta.env.DEV": "false" }, alias: { "@": path.resolve("apps/web/src") },
    stdin: { contents: fixture, loader: "tsx", resolveDir: path.resolve("apps/web") },
  });
  let report!: (value: unknown) => void;
  const receipt = new Promise<unknown>((resolve) => { report = resolve; });
  const server = createServer(async (request, response) => {
    if (request.url === "/fixture.js") {
      response.writeHead(200, { "content-type": "application/javascript" }).end(bundle.outputFiles[0]!.text);
    } else if (request.url === "/receipt" && request.method === "POST") {
      let body = "";
      for await (const chunk of request) body += chunk;
      report(JSON.parse(body));
      response.writeHead(204).end();
    } else {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        .end('<!doctype html><main id="fixture"></main><script type="module" src="/fixture.js"></script>');
    }
  });
  const profile = await mkdtemp(path.join(os.tmpdir(), "skill-catalog-chromium-"));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No skill catalog browser fixture socket");
  const child = spawn(chrome!, ["--headless", "--no-sandbox", "--disable-dev-shm-usage", "--window-size=1440,900",
    `--user-data-dir=${profile}`, `http://127.0.0.1:${address.port}/skills`], { stdio: "ignore" });
  const closed = once(child, "close");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    expect(await Promise.race([
      receipt,
      closed.then(([code]) => { throw new Error(`Chromium exited early (${code})`); }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("No skill catalog browser receipt")), 22_000); }),
    ])).toEqual({
      lazy: true, exactVersion: "a".repeat(40), literal: true, collapsed: true,
      visibleCount: true, hiddenCount: true, bindingTarget: true, registration: true,
    });
  } finally {
    clearTimeout(timer);
    child.kill();
    await closed.catch(() => undefined);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 30_000);
