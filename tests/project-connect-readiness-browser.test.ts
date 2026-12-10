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
import { BrowserRouter, Link, Route, Routes } from "react-router-dom";
import { DEFAULT_PROFILE_SETTINGS } from "@ci-agent/shared";
import { ProjectProfileView } from "./src/views/profile/ProjectProfileView.tsx";
import { ProjectsView } from "./src/views/ProjectsView.tsx";

const reads = [];
const writes = [];
const config = {
  gitlabUrl: "https://gitlab.example", publicBaseUrl: "https://console.example",
  webhookUrl: "https://console.example/gitlab/webhook", sslVerification: true,
  botUsername: "demo-bot", reviewTrigger: "reviewer", requiredEvents: ["merge_requests_events"], oauthEnabled: true,
};
const project = (id) => ({
  id, name: "Alpha " + id, pathWithNamespace: "sample/alpha-" + id,
  webUrl: "https://gitlab.example/sample/alpha-" + id,
});
const nativeFetch = window.fetch.bind(window);
window.fetch = async (input, options) => {
  const url = new URL(input, location.origin);
  const endpoint = "/api/gitlab/projects";
  if (url.pathname === "/api/profile/integrated") return Response.json({ all: false, scope: { integrated: 0, upstream: 0, mirrors: 0, lastScannedAt: null }, projects: [], upstream: [] });
  const profile = /\/api\/projects\/(\d+)\/profile$/.exec(url.pathname);
  if (profile) return Response.json({
    projectId: Number(profile[1]), projectPath: project(Number(profile[1])).pathWithNamespace,
    settings: DEFAULT_PROFILE_SETTINGS, role: "maintainer", rules: [],
  });
  const effective = /\/api\/projects\/(\d+)\/settings\/effective$/.exec(url.pathname);
  if (effective) return Response.json({
    projectPath: project(Number(effective[1])).pathWithNamespace,
    settings: [
      { key: "runPreference.defaultAgent", value: "codex", source: { layer: "system" } },
      { key: "credential.binding", value: effective[1] === "1"
        ? { agent: "codex", status: "resolved", bindingId: "b1" }
        : { agent: "codex", status: "none" }, source: { layer: "project" } },
      { key: "reviewView.mode", value: false, source: { layer: "system" } },
    ],
  });
  if (url.pathname === "/api/projects/1/credential-bindings") {
    return Response.json({ bindings: [{ id: "b1", verifiedOk: true, label: "fixture-codex" }] });
  }
  if (url.pathname === "/api/gitlab/connect-config") return Response.json(config);
  if (url.pathname === endpoint + "/connect-candidates") {
    const page = Number(url.searchParams.get("page"));
    const pattern = url.searchParams.get("pattern");
    reads.push([pattern, page]);
    if (page === 2 && reads.filter(([, n]) => n === 2).length === 1) {
      return Response.json({ error: "GitLab 搜索请求过多，请稍后重试", code: "gitlab_rate_limited", retryAfterSeconds: 1 }, { status: 429 });
    }
    const projects = pattern === "Gamma" ? [project(31)]
      : pattern === "21" ? [project(21)]
      : page === 1 ? Array.from({ length: 20 }, (_, index) => ({ ...project(index + 1), matchRank: 2 }))
        : [{ ...project(21), name: "Alpha", matchRank: 1 }];
    return Response.json({ ...config, pattern, truncated: false, projects, ...(pattern === "Alpha" && page === 1 ? { nextPage: 2 } : {}) });
  }
  if (url.pathname === endpoint + "/connect-status") return Response.json({
    projects: JSON.parse(options.body).projectIds.map((id) => {
      const configured = id === 2 || writes.filter((batch) => batch.includes(id)).length >= (id === 21 ? 2 : 1);
      const partial = id === 21 && writes.filter((batch) => batch.includes(id)).length === 1;
      return { ...project(id), status: configured ? "configured" : partial ? "partial" : "unconfigured",
        botAccessLevel: configured || partial ? 30 : 0, missing: configured ? [] : partial ? ["webhook"] : ["bot_access", "webhook"] };
    }),
  });
  if (url.pathname === endpoint + "/connect") {
    const ids = JSON.parse(options.body).projectIds;
    writes.push(ids);
    return Response.json({ results: ids.map((id) => ({
      ...project(id), status: id === 21 && writes.length === 1 ? "partial" : "ok",
      member: { action: writes.length > 1 ? "skipped" : "added" },
      hook: id === 21 && writes.length === 1 ? { action: "failed", error: "Webhook unavailable" } : { action: "created" },
    })) });
  }
  return nativeFetch(input, options);
};
createRoot(document.getElementById("fixture")).render(<BrowserRouter>
  <Link to="/profile/21/connection">Partial project</Link>
  <Routes><Route path="/projects" element={<ProjectsView />} /><Route path="/profile/*" element={<ProjectProfileView />} /></Routes>
</BrowserRouter>);

const find = (selector, text) => [...document.querySelectorAll(selector)].find((item) => item.textContent.includes(text));
async function waitFor(check, failure) {
  const deadline = performance.now() + 7000;
  while (!check()) {
    if (performance.now() >= deadline) throw new Error(failure);
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
}
const checkbox = (id) => document.querySelector('input[aria-label="选择 sample/alpha-' + id + '"]');
try {
  await waitFor(() => find("button", "接入项目"), "Projects did not render the connect action");
  find("button", "接入项目").click();
  await waitFor(() => document.querySelector("dialog[open] #repo-pattern"), "Project search did not open");
  const noSearchOnOpen = reads.length === 0;
  const input = document.querySelector("#repo-pattern");
  const focusedSearch = document.activeElement === input;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "Alpha");
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await waitFor(() => checkbox(1) && find("tr", "已配置"), "Search or row states did not load");
  const configuredShown = [...document.querySelectorAll("tr")].some((row) =>
    row.textContent.includes("Alpha 2") && row.textContent.includes("已配置") && !row.hidden);
  checkbox(1).click();
  find("button", "加载更多").click();
  await waitFor(() => find("button", "重试搜索"), "Rate-limited search did not expose retry");
  const cooldown = find("button", "重试搜索").disabled && reads.length === 2;
  find("button", "重试搜索").click();
  await waitFor(() => !find("button", "重试搜索")?.disabled, "Retry remained blocked after GitLab's wait");
  find("button", "重试搜索").click();
  await waitFor(() => checkbox(21), "Retry did not load the next page");
  const appended = checkbox(1).checked
    && document.querySelector('tr[data-status="unconfigured"] input') === checkbox(21);
  checkbox(21).click();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "Gamma");
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await waitFor(() => checkbox(31), "New keyword did not show its own candidate");
  checkbox(31).click();
  find("button", "接入所选项目").click();
  await waitFor(() => find("dialog", "sample/alpha-21"), "Selected projects did not reach confirmation");
  const noEarlyWrite = writes.length === 0 && find("dialog", "sample/alpha-1") && find("dialog button", "确认接入 3 个");
  find("dialog button", "确认接入 3 个").click();
  await waitFor(() => writes.length === 1 && find(".repo-other-results a", "检查缺失项"), "Confirmation did not show the chosen IDs");
  const partialLink = find(".repo-other-results a", "检查缺失项").getAttribute("href");
  const successLink = document.querySelector('.repo-other-results a[href="/profile/1/connection"]');
  successLink.click();
  await waitFor(() => location.pathname === "/profile/1/connection"
    && find(".project-review-readiness", "上次验证通过") && find(".project-first-review a", "前往 GitLab 合并请求"), "First review was not available");
  const firstReview = find(".project-first-review a", "前往 GitLab 合并请求").href;
  find("a", "Partial project").click();
  await waitFor(() => location.pathname === "/profile/21/connection" && find("button", "检查并修复接入")
    && find(".project-review-readiness a", "检查项目凭证"), "Partial project did not open");
  const partialBlocked = !document.querySelector(".project-first-review") && Boolean(find(".chip", "Webhook"));
  find("button", "检查并修复接入").click();
  await waitFor(() => checkbox(21) && reads.some(([value]) => value === "21"), "Exact project retry did not load");
  if (!checkbox(21).checked) checkbox(21).click();
  find("button", "接入所选项目").click();
  await waitFor(() => find("dialog button", "确认接入 1 个"), "Exact project retry did not reach confirmation");
  const noEarlyRetry = writes.length === 1;
  find("dialog button", "确认接入 1 个").click();
  await waitFor(() => writes.length === 2 && document.querySelector('.repo-other-results a[href="/profile/21/connection"]')
    && !find(".repo-other-results a", "检查缺失项"), "Retry did not connect just the incomplete project");
  await nativeFetch("/receipt", { method: "POST", body: JSON.stringify({
    noSearchOnOpen, focusedSearch, configuredShown, cooldown, appended, noEarlyWrite: Boolean(noEarlyWrite),
    firstReview, partialLink, partialBlocked, noEarlyRetry, reads, writes,
  }) });
} catch (error) {
  await nativeFetch("/receipt", { method: "POST", body: JSON.stringify({ error: String(error) }) });
}
`;

it.skipIf(!chrome)("searches GitLab a page at a time and confirms project IDs selected across pages", async () => {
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
  const profile = await mkdtemp(path.join(os.tmpdir(), "project-connect-chromium-"));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No project connect browser fixture socket");
  const child = spawn(chrome!, ["--headless", "--no-sandbox", "--disable-dev-shm-usage",
    `--user-data-dir=${profile}`, `http://127.0.0.1:${address.port}/projects`], { stdio: "ignore" });
  const closed = once(child, "close");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    expect(await Promise.race([
      receipt,
      closed.then(([code]) => { throw new Error(`Chromium exited early (${code})`); }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("No project connect browser receipt")), 22_000); }),
    ])).toEqual({
      noSearchOnOpen: true, focusedSearch: true, configuredShown: true, cooldown: true, appended: true, noEarlyWrite: true,
      firstReview: "https://gitlab.example/sample/alpha-1/-/merge_requests",
      partialLink: "/profile/21/connection", partialBlocked: true, noEarlyRetry: true,
      reads: [["Alpha", 1], ["Alpha", 2], ["Alpha", 2], ["Gamma", 1], ["21", 1]], writes: [[1, 21, 31], [21]],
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
