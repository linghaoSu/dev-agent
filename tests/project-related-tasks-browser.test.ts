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
import { BrowserRouter, Link, Route, Routes, useParams } from "react-router-dom";
import { ProjectRelatedTasks } from "./src/views/profile/ProjectRelatedTasks.tsx";

const requests = [];
const networkFetch = window.fetch.bind(window);
window.fetch = (input, options) => {
  const url = new URL(input, location.origin);
  if (url.pathname !== "/api/task-groups") return networkFetch(input, options);
  const project = url.searchParams.get("project");
  const kind = url.searchParams.get("kind");
  requests.push([project, kind, url.searchParams.get("limit")]);
  const groups = project === "123" && (kind === "issue" || kind === "mr") ? [{
    key: kind + ":123:10", iid: 10,
    title: kind === "issue" ? "Plan next release" : "Respect queue scope",
    latestTask: { id: kind + "-latest", status: "COMPLETED" },
  }] : [];
  return Promise.resolve(Response.json({ groups }));
};

function Project() {
  const { id } = useParams();
  return <><Link to="/projects/456">Empty project</Link><ProjectRelatedTasks key={id} projectId={Number(id)} /></>;
}
createRoot(document.getElementById("fixture")).render(<BrowserRouter><Routes>
  <Route path="/projects/:id" element={<Project />} />
  <Route path="/tasks" element={<h1>Project task queue</h1>} />
</Routes></BrowserRouter>);

const link = (name) => [...document.querySelectorAll("a")].find(item => item.textContent.includes(name));
async function waitFor(check, description) {
  const deadline = performance.now() + 5000;
  while (!check()) {
    if (performance.now() >= deadline) throw new Error(description);
    await new Promise(resolve => requestAnimationFrame(resolve));
  }
}
function send(value) {
  return fetch("/receipt", { method: "POST", body: JSON.stringify(value) });
}

try {
  await waitFor(() => link("Plan next release") && link("Respect queue scope"), "Object panels did not load");
  const issue = new URL(link("Plan next release").href).search;
  link("Respect queue scope").click();
  await waitFor(() => location.pathname === "/tasks", "Object link did not open the task queue");
  const mergeRequest = location.search;
  history.back();
  await waitFor(() => link("Empty project"), "Back navigation did not return to the project");
  link("Empty project").click();
  await waitFor(() => document.body.textContent.includes("这个项目还没有 Issue 任务。") &&
    document.body.textContent.includes("这个项目还没有合并请求任务。"), "Empty project did not render");
  await send({ issue, mergeRequest, empty: !link("Plan next release") && !link("Respect queue scope"), requests });
} catch (error) {
  await send({ error: String(error) });
}
`;

it.skipIf(!chrome)("opens the latest issue and MR tasks and isolates empty project panels", async () => {
  const bundle = await esbuild.build({
    bundle: true, write: false, jsx: "automatic", platform: "browser", format: "esm",
    stdin: { contents: fixture, loader: "tsx", resolveDir: path.resolve("apps/web") },
  });
  let report!: (result: unknown) => void;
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
  const profile = await mkdtemp(path.join(os.tmpdir(), "project-queue-chromium-"));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No project browser fixture socket");
  const child = spawn(chrome!, ["--headless", "--no-sandbox", "--disable-dev-shm-usage",
    `--user-data-dir=${profile}`, `http://127.0.0.1:${address.port}/projects/123`], { stdio: "ignore" });
  const closed = once(child, "close");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const observed = await Promise.race([
      receipt,
      closed.then(([code]) => { throw new Error(`Chromium exited early (${code})`); }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("No project browser receipt")), 20_000); }),
    ]);
    expect(observed).toEqual({
      issue: "?project=123&task=issue-latest",
      mergeRequest: "?project=123&task=mr-latest",
      empty: true,
      requests: expect.arrayContaining([["123", "issue", "5"], ["123", "mr", "5"], ["456", "issue", "5"], ["456", "mr", "5"]]),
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
