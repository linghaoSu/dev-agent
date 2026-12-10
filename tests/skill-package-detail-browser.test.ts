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
  referenceCount: 3,
};
const reads = [];
const networkFetch = window.fetch.bind(window);
window.fetch = (input, options) => {
  const url = new URL(input, location.origin);
  const endpoint = "/api/skills/v1";
  const pkg = endpoint + "/sources/" + packageName;
  if (!url.pathname.startsWith("/api/")) return networkFetch(input, options);
  if (url.pathname === endpoint + "/sources") return Promise.resolve(Response.json({
    sources: url.searchParams.has("deleted") ? [] : [source],
  }));
  if (url.pathname === pkg) return Promise.resolve(Response.json(source));
  if (url.pathname === pkg + "/references") return Promise.resolve(Response.json({
    name: packageName, currentSha: version, hiddenCount: 2, references: [{
      scopeKind: "project", scopeRef: "42", projectPath: "sample/web",
      slots: [{ role: "review", skill: packageName + ":small-review", pinnedSha: "b".repeat(40) }],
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

createRoot(document.getElementById("fixture")).render(<BrowserRouter>
  <Routes><Route path="/skills/*" element={<SkillPackagesView userId={2} canAdmin={false} onUnauthorized={() => {}} />} /></Routes>
</BrowserRouter>);

const find = (selector, text) => [...document.querySelectorAll(selector)].find((item) => item.textContent.includes(text));
async function waitFor(check, description) {
  const deadline = performance.now() + 5000;
  while (!check()) {
    if (performance.now() >= deadline) throw new Error(description);
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
}
try {
  await waitFor(() => find(".skill-pkg-name", packageName), "Catalog did not load");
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
    visibleCount: bindings().textContent.includes("1 处") && document.querySelectorAll(".skill-bind-entry").length === 1,
    hiddenCount: Boolean(find(".skill-bind-foot", "另有 2 处")),
    bindingTarget: destination?.href.includes("scope=project%3A42") &&
      destination.href.includes("slot=review") && destination.hash === "#skill-binding" &&
      Boolean(find(".skill-bind-entry", "固定 bbbbbbbbbbbb")),
  };
  document.querySelector('nav a[href="/skills"]').click();
  await waitFor(() => find("button", "登记技能包"), "Catalog return did not load");
  find("button", "登记技能包").click();
  await waitFor(() => location.pathname === "/skills/new" && find(".skill-wizard-head h2", "登记技能包"), "Registration did not open");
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
  const child = spawn(chrome!, ["--headless", "--no-sandbox", "--disable-dev-shm-usage",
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
