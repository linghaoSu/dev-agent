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

import { TaskDetail } from "./src/components/TaskDetail.tsx";
const root = createRoot(document.querySelector("#fixture"));
const query = selector => document.querySelector(selector);
const all = selector => [...document.querySelectorAll(selector)];
const text = () => query(".detail-body")?.textContent ?? "";
const network = window.fetch.bind(window);
async function waitFor(check, description) {
  const deadline = performance.now() + 5000;
  while (!check()) {
    if (performance.now() >= deadline) throw new Error(description + ": " + document.body.textContent.slice(0, 160));
    await new Promise(resolve => requestAnimationFrame(resolve));
  }
}

async function capture(name, scrollTo) {
  const response = await network("/capture/" + name + ".png", {
    method: "POST", body: JSON.stringify({ width: 1440, height: 900, scrollTo }),
  });
  if (!response.ok) throw new Error(await response.text());
}
function image(title) {
  const canvas = document.createElement("canvas");
  canvas.width = 960;
  canvas.height = 480;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#f1f5f9";
  ctx.fillRect(0, 0, 960, 480);
  ctx.fillStyle = "#243450";
  ctx.fillRect(0, 0, 960, 70);
  ctx.font = "24px sans-serif";
  ctx.fillStyle = "#ffffff";
  ctx.fillText("Demo  /  Browser verification", 32, 42);
  ctx.fillStyle = "#243450";
  ctx.font = "bold 48px sans-serif";
  ctx.fillText(title, 48, 230);
  return canvas.toDataURL();
}
const first = image("Project overview");
const last = image("Task details");
const steps = [
  { operationId: "1", action: "open", videoTimeMs: 0 },
  { operationId: "2", action: "screenshot", screenshotUrl: first, videoTimeMs: 100 },
  { operationId: "3", action: "screenshot", screenshotUrl: last, videoTimeMs: 200 },
  { operationId: "4", action: "click", status: "failed" },
].map((op, i) => ({ ...op, status: op.status || "ok", timestamp: new Date(Date.UTC(2026, 1, 1, 9, 15, i)).toISOString() }));
const operations = [
  ...steps.map(op => ({ ...op, sessionId: "video", videoUrl: "/fixture.webm" })),
  { sessionId: "expired", operationId: "1", action: "screenshot", videoUrl: "/missing.webm",
    screenshotUrl: "/missing.png", videoTimeMs: 0 },
  ...steps.map(({ videoTimeMs, ...op }) => ({ ...op, sessionId: "screenshots" })),
];
const task = id => ({ id, agent: "codex", status: "COMPLETED", trigger: "MR_ASSIGNED_REVIEW", command: {kind: "review"},
  createdAt: "2026-12-03T00:00:00Z", project: { id: 1, path: "project", pathWithNamespace: "fixture/project" },
  mergeRequest: { iid: 47, title: "浏览器验证" } });
function render(id, detailId) {
  const detail = { task: task(detailId), auditEvents: [], logs: [], skills: [], browserArtifacts: { available: true, operations, resources: [
    { name: "demo-service", type: "service", url: "https://example.com/demo", status: "created", createdAt: task(id).createdAt },
    { name: "temp-group", type: "group", status: "cleaned", cleanedAt: task(id).createdAt },
  ] } };
  root.render(<TaskDetail detail={detail} logs={[]} selectedTask={task(id)} loading={false} rerunInProgress={false}
    onCancelTask={() => {}} onRerunTask={() => {}} />);
}
function selectSession(name) {
  all(".browser-session-tabs button").find(tab => tab.title === name).click();
}
const thumbnails = () => all(".browser-artifact-list .browser-thumbnail");
const actions = () => all(".browser-artifact-list button[aria-pressed]");
const selected = i => actions()[i]?.getAttribute("aria-pressed") === "true" &&
  actions().filter(button => button.getAttribute("aria-pressed") === "true").length === 1;
try {
  render("a", "a");
  await waitFor(() => query("#task-detail-tab-recording"), "Missing tab");
  query("#task-detail-tab-recording").click();
  await waitFor(() => thumbnails().length === 2 && thumbnails().every(t => t.querySelector("img")?.naturalWidth) &&
    selected(2), "Screenshots not shown at both actions");
  if (query("video, .browser-timeline, .browser-artifact-list a")) throw new Error("Unexpected link or video");
  if (query(".browser-enlarge img")?.src !== last || !text().includes("操作时间轴") ||
      !text().includes("2 条测试数据，1 条未清理") || query(".browser-artifacts__resource a")?.textContent !== "https://example.com/demo" ||
      !query(".browser-artifacts__resource--cleaned time")?.offsetHeight) throw new Error("Expected initial image and expanded test data");
  actions()[1].click();
  await waitFor(() => selected(1) && query(".browser-enlarge img")?.src === first, "Wrong image from action selection");
  await capture("desktop-screenshots");
  await capture("desktop-resources", ".browser-artifacts__test-data");
  const trigger = thumbnails()[0];
  trigger.scrollIntoView({ block: "nearest" });
  trigger.click();
  await waitFor(() => query("dialog[open] img")?.src === first && selected(1), "Wrong screenshot preview");
  await capture("desktop-preview");
  query("dialog[open]").requestClose();
  await waitFor(() => !query("dialog[open]") && document.activeElement === trigger, "Modal did not return focus");
  selectSession("video");
  await waitFor(() => query("video[controls]")?.videoWidth && all(".browser-timeline-marker").length === 3,
    "Expected decoded video and only timed markers");
  actions()[2].click();
  await waitFor(() => selected(2) && Math.abs(query("video").currentTime - 0.2) < 0.01, "Action did not seek");
  all(".browser-timeline-marker")[1].click();
  await waitFor(() => selected(1) && Math.abs(query("video").currentTime - 0.1) < 0.01, "Marker did not seek");
  if (query(".browser-enlarge img")?.src !== first) throw new Error("Marker did not update screenshot");
  await capture("desktop-video", "video");
  selectSession("expired");
  await waitFor(() => text().includes("截图不可用或已过期") && text().includes("视频不可用或已过期"), "404s not handled");
  if (query("video, .browser-timeline, .browser-thumbnail")) throw new Error("Broken controls left on screen");
  await capture("desktop-expired");
  selectSession("screenshots");
  await waitFor(() => thumbnails().length === 2, "Screenshots did not return");
  thumbnails()[1].click();
  await waitFor(() => query("dialog[open] img")?.src === last, "Last step selected wrong image");
  render("b", "a");
  await waitFor(() => text().includes("暂无浏览器录制"), "Stale recording exposed");
  if (query("dialog, .browser-artifacts, .detail-tab#task-detail-tab-recording .tab-dot")) throw new Error("Stale media");
  await network("/receipt", { method: "POST", body: JSON.stringify({ preview: true, seek: true, expired: true, stale: false }) });
} catch (error) {
  await network("/receipt", { method: "POST", body: JSON.stringify({ error: String(error) }) });
}
`;

it.skipIf(!chrome)("browses the current task’s recordings, screenshots and unavailable files in Chromium", async () => {
  const [css, movie, bundle] = await Promise.all([
    readFile("apps/web/src/styles.css"),
    readFile("tests/fixtures/browser-blue.webm"),
    esbuild.build({ bundle: true, write: false, jsx: "automatic", platform: "browser", format: "esm",
      define: { "import.meta.env.DEV": "false" }, alias: { "@": path.resolve("apps/web/src") },
      stdin: { contents: fixture, loader: "tsx", resolveDir: path.resolve("apps/web") } }),
  ]);
  const profile = await mkdtemp(path.join(os.tmpdir(), "task-recording-chromium-"));
  let report!: (value: unknown) => void;
  const receipt = new Promise<unknown>(resolve => { report = resolve; });
  const server = createServer(async (request, response) => {
    if (request.url?.startsWith("/missing.")) return response.writeHead(404).end();
    if (request.url === "/fixture.webm") {
      const range = request.headers.range?.match(/^bytes=(\d+)-$/);
      const start = Number(range?.[1] ?? 0);
      if (start >= movie.length) return response.writeHead(416).end();
      return response.writeHead(range ? 206 : 200, {
        "content-type": "video/webm", "accept-ranges": "bytes", "content-length": movie.length - start,
        ...(range ? { "content-range": `bytes ${start}-${movie.length - 1}/${movie.length}` } : {}),
      }).end(movie.subarray(start));
    }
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
        await captureConsoleVisual(profile, origin, "task-recording", name, undefined, JSON.parse(body));
        return response.writeHead(204).end();
      } catch (error) {
        return response.writeHead(500).end(String(error));
      }
    }
    return response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html><meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <link rel="stylesheet" href="/fixture.css"><style>#fixture { width: 900px; margin: auto; } .detail-panel { height: 100vh; }</style>
      <main aria-label="任务详情" id="fixture"></main><script type="module" src="/fixture.js"></script>`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No recording browser fixture socket");
  const origin = `http://127.0.0.1:${address.port}`;
  const child = spawn(chrome!, ["--headless", "--no-sandbox", "--disable-dev-shm-usage", "--no-first-run", "--window-size=1440,900",
    ...consoleVisualChromeArgs, `--user-data-dir=${profile}`, `${origin}/tasks`], { stdio: "ignore" });
  const closed = once(child, "close");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    expect(await Promise.race([
      receipt, closed.then(([code]) => { throw new Error(`Chromium exited before recording receipt (${code})`); }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("No recording browser receipt")), 33_000); }),
    ])).toEqual({ preview: true, seek: true, expired: true, stale: false });
  } finally {
    clearTimeout(timer);
    child.kill();
    await closed.catch(() => undefined);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 40_000);
