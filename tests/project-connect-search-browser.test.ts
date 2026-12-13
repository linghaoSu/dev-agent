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
import { BrowserRouter } from "react-router-dom";
import { ProjectsView } from "./src/views/ProjectsView.tsx";

const reads = [];
const writes = [];
let directoryReads = 0;
let stale;
const config = {
  gitlabUrl: "https://gitlab.example", publicBaseUrl: "https://console.example",
  webhookUrl: "https://console.example/gitlab/webhook", sslVerification: true,
  botUsername: "demo-bot", requiredEvents: ["merge_requests_events"], oauthEnabled: true,
};
const project = (id) => ({
  id, name: "Alpha " + id, pathWithNamespace: "sample/alpha-" + id,
  webUrl: "https://gitlab.example/sample/alpha-" + id,
});
const nativeFetch = window.fetch.bind(window);
window.fetch = async (input, options) => {
  const url = new URL(input, location.origin);
  const endpoint = "/api/gitlab/projects";
  if (url.pathname === "/api/projects/connected") {
    directoryReads++;
    if (directoryReads === 1) return Response.json({ pathsPending: true, projects: [{ projectId: 88 }] });
    if (directoryReads === 2) return new Promise(resolve => {
      stale = () => resolve(Response.json({ projects: [{ projectId: 88, path: "previous/stale" }] }));
    });
    return Response.json({ projects: [{ projectId: 88 }, { projectId: 21, path: "sample/newly-connected" }] });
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
      : page === 1 ? Array.from({ length: 20 }, (_, index) => ({ ...project(index + 1), matchRank: 2 }))
        : [{ ...project(21), name: "Alpha", matchRank: 1 }];
    return Response.json({ ...config, pattern, truncated: false, projects, ...(pattern === "Alpha" && page === 1 ? { nextPage: 2 } : {}) });
  }
  if (url.pathname === endpoint + "/connect-status") return Response.json({
    projects: JSON.parse(options.body).projectIds.map((id) => ({
      ...project(id), status: id === 2 ? "configured" : "unconfigured",
      botAccessLevel: id === 2 ? 30 : 0, missing: id === 2 ? [] : ["bot_access", "webhook"],
    })),
  });
  if (url.pathname === endpoint + "/connect") {
    const ids = JSON.parse(options.body).projectIds;
    writes.push(ids);
    if (writes.length === 2) return Response.json({ error: "gitlab unavailable" }, { status: 503 });
    return Response.json({ results: ids.map((id) => ({
      ...project(id), status: "ok", member: { action: "added" }, hook: { action: "created" },
      audit: { recorded: writes.length !== 1 || id !== 31 },
    })) });
  }
  return nativeFetch(input, options);
};
createRoot(document.getElementById("fixture")).render(<BrowserRouter>
  <ProjectsView />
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
  const highlighted = document.querySelector(".repo-path-t mark")?.textContent === "Alpha";
  checkbox(1).click();
  const clear = document.querySelector('button[aria-label="清空已选"]');
  clear.focus();
  if (document.activeElement !== clear) throw new Error("Clear selection was not focusable");
  clear.click();
  await waitFor(() => !checkbox(1).checked && document.activeElement === input, "Clearing selection did not restore search focus");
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
  const retry = () => find("button", "仅重试失败项目");
  await waitFor(() => retry() && document.activeElement === retry(), "Audit-only failure did not focus retry");
  await waitFor(() => stale && find(".project-tree a", "newly-connected"), "A pending lookup blocked the connection refresh");
  stale();
  async function confirmRetry() {
    retry().click();
    await waitFor(() => find("dialog.repo-confirm button", "确认重试 1 个"), "Retry confirmation did not name the audit failure");
    find("dialog.repo-confirm button", "确认重试 1 个").click();
  }
  await confirmRetry();
  await waitFor(() => writes.length === 2 && find('[role="alert"]', "gitlab unavailable")
    && document.activeElement === retry(), "Transport failure lost retry or its focus");
  if (directoryReads !== 3 || !find(".project-tree a", "newly-connected") || !find(".project-tree a", "项目 #88"))
    throw new Error("A stale lookup replaced the connected repository or missing names retried without a pending flag");
  await confirmRetry();
  await waitFor(() => writes.length === 3 && !retry() && document.activeElement === input, "Successful retry did not restore search focus");
  await nativeFetch("/receipt", { method: "POST", body: JSON.stringify({
    noSearchOnOpen, focusedSearch, highlighted, configuredShown, cooldown, appended, noEarlyWrite: Boolean(noEarlyWrite), reads, writes,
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
      noSearchOnOpen: true, focusedSearch: true, highlighted: true, configuredShown: true, cooldown: true, appended: true, noEarlyWrite: true,
      reads: [["Alpha", 1], ["Alpha", 2], ["Alpha", 2], ["Gamma", 1]], writes: [[1, 21, 31], [31], [31]],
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
