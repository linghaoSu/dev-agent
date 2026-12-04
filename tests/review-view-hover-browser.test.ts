import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { expect, it } from "vitest";

import { devReviewView } from "../apps/web/src/views/review/dev-fixture.ts";
import { hoverLanguage } from "../apps/web/src/views/review/hover.ts";

const require = createRequire(import.meta.url);
const esbuild = createRequire(require.resolve("../apps/web/node_modules/vite/package.json"))("esbuild") as {
  build(options: Record<string, unknown>): Promise<{ outputFiles: Array<{ text: string }> }>;
};
const chrome = process.env.WEBTTY_TEST_CHROMIUM;

const fixture = String.raw`
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { ReviewViewPage } from "./src/views/review/ReviewViewPage.tsx";
const root = createRoot(document.getElementById("fixture"));
const toolbar = () => document.querySelector(".rv-type-state");
const notice = () => document.querySelector(".rv-type-notice");
async function wait(check, description) {
  const deadline = performance.now() + 7000;
  while (!check()) {
    if (performance.now() >= deadline) throw new Error(description + ": " + document.body.innerText.slice(0, 300));
    await new Promise(resolve => requestAnimationFrame(resolve));
  }
}
async function render(id, iid) {
  root.render(<BrowserRouter><ReviewViewPage key={id} id={id} /></BrowserRouter>);
  await wait(() => document.title.includes("MR !" + iid) && document.querySelector(".rv-diff-toolbar"), "diff did not render");
}
try {
  await render("without-index", 11);
  const absentQuiet = !toolbar() && !notice();
  await render("history", 12);
  const historical = notice()?.textContent.includes("历史版本不提供类型信息") && !toolbar();
  await render("pending-failure", 13);
  const waiting = toolbar()?.textContent.includes("类型信息生成中") && !notice();
  await wait(() => toolbar()?.textContent.includes("类型信息不可用"), "unavailable toolbar never appeared");
  const unavailableWithoutReady = !toolbar()?.textContent.includes("类型信息已就绪");
  const refresh = toolbar().querySelector("button");
  const refreshAvailable = refresh?.textContent === "刷新" && !refresh.disabled;
  refresh.click();
  await wait(() => notice()?.textContent.includes("依赖安装失败"), "failure details did not appear");
  const noFalseToast = !document.body.textContent.includes("类型信息已加载");
  await fetch("/receipt", {method: "POST", body: JSON.stringify({absentQuiet, historical, waiting, unavailableWithoutReady, refreshAvailable, noFalseToast})});
} catch (error) {
  await fetch("/receipt", {method: "POST", body: JSON.stringify({error: String(error)})});
}
`;

it.skipIf(!chrome)("keeps absent hover quiet and reports a completed failure on the real diff toolbar", async () => {
  const base = devReviewView("sample-hover-unavailable");
  const files = base.diff!.files.filter(file => file.newPath && hoverLanguage(file.newPath)).slice(0, 3);
  const initial = { ...base, diff: { ...base.diff!, files } };
  const { hover, ...withoutIndex } = initial;
  const [bundle, css] = await Promise.all([
    esbuild.build({ bundle: true, write: false, jsx: "automatic", platform: "browser", format: "esm",
      define: { "import.meta.env.DEV": "false" },
      alias: { "@": path.resolve("apps/web/src") },
      stdin: { contents: fixture, loader: "tsx", resolveDir: path.resolve("apps/web") } }),
    readFile("apps/web/src/styles.css", "utf8"),
  ]);
  const html = '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/style.css"><main id="fixture"></main><script type="module" src="/fixture.js"></script>';
  let report!: (value: unknown) => void;
  const receipt = new Promise(resolve => { report = resolve; });
  let reads = 0;
  const server = createServer((req, res) => {
    const id = /^\/api\/review-views\/([^/?]+)$/.exec(req.url ?? "")?.[1];
    if (id) {
      const iid = id === "without-index" ? 11 : id === "history" ? 12 : 13;
      const pending = id === "pending-failure" && reads++ === 0;
      const payload = { ...withoutIndex, view: { ...base.view, id, mergeRequestIid: iid, status: iid === 12 ? "SUPERSEDED" : "READY" },
        newer: pending ? {id: "later", status: "GENERATING"} : undefined,
        hover: iid === 13 ? pending ? { ...hover!, status: "pending" } : hover : undefined };
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(payload));
      return;
    }
    if (req.url === "/receipt") {
      let body = "";
      req.setEncoding("utf8").on("data", chunk => { body += chunk; }).on("end", () => {
        res.end();
        try { report(JSON.parse(body)); } catch { report({ error: "invalid browser receipt" }); }
      });
      return;
    }
    if (req.url === "/fixture.js") { res.writeHead(200, { "Content-Type": "text/javascript" }).end(bundle.outputFiles[0]!.text); return; }
    if (req.url === "/style.css") { res.writeHead(200, { "Content-Type": "text/css" }).end(css); return; }
    if (req.url?.startsWith("/api/")) { res.writeHead(404, { "Content-Type": "application/json" }).end("{}"); return; }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html);
  });
  const profile = await mkdtemp(path.join(os.tmpdir(), "review-hover-chromium-"));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No review view fixture socket");
  const child = spawn(chrome!, ["--headless", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
    `--user-data-dir=${profile}`, `http://127.0.0.1:${address.port}/reviews/fixture?view=files`], { stdio: "ignore" });
  const closed = once(child, "close");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const observed = await Promise.race([
      receipt,
      closed.then(([code]) => { throw new Error(`Chromium exited early (${code})`); }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("No review hover browser receipt")), 28_000); }),
    ]);
    console.log("Review hover browser receipt", observed);
    expect(observed).toEqual({ absentQuiet: true, historical: true, waiting: true, unavailableWithoutReady: true, refreshAvailable: true, noFalseToast: true });
  } finally {
    clearTimeout(timer);
    child.kill();
    await closed.catch(() => undefined);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 35_000);
