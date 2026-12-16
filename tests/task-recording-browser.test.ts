import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { captureConsoleVisual, consoleVisualChromeArgs } from "./helpers/console-visual-capture.ts";
import { componentThemes } from "./helpers/component-theme-capture.ts";

const require = createRequire(import.meta.url);
const esbuild = createRequire(require.resolve("../apps/web/node_modules/vite/package.json"))("esbuild") as {
  build(options: Record<string, unknown>): Promise<{ outputFiles: Array<{ text: string }> }>;
};
const chrome = process.env.WEBTTY_TEST_CHROMIUM;

const fixture = String.raw`
${componentThemes}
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
// Recreate the two service snapshots as synthetic task files. Only TaskDetail
// renders the surrounding controls, timeline, resource list and preview.
function image(synced) {
  const canvas = document.createElement("canvas");
  canvas.width = 840;
  canvas.height = 246;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fafafa";
  ctx.fillRect(0, 0, 840, 246);
  ctx.fillStyle = "#242936";
  ctx.fillRect(0, 0, 840, 46);
  ctx.font = "600 17px system-ui";
  ctx.fillStyle = "white";
  ctx.fillText("Studio  /  服务管理", 20, 30);
  ctx.fillRect(20, 100, 800, 125);
  ctx.strokeStyle = "#ddd";
  ctx.strokeRect(20, 100, 800, 125);
  ctx.fillStyle = "#354051";
  ctx.font = "21px system-ui";
  ctx.fillText("服务列表", 22, 84);
  ctx.font = "17px system-ui";
  [["名称","状态","实例数"],["web-client",synced?"已同步":"更新中",synced?"2 / 2":"1 / 2"],
    ["gateway","已同步","3 / 3"]].forEach((row,i) => {
    if (i) ctx.strokeRect(20, 100 + 41*i, 800, 0);
    row.forEach((value,j) => {
      ctx.fillStyle = j===1 && i ? (value==="已同步" ? "#157d49" : "#ad6f11") : "#354051";
      ctx.fillText(value, [36,342,580][j], 127 + 41*i);
    });
  });
  return canvas.toDataURL();
}
const first = image(false);
const last = image(true);
const steps = [
  { operationId: "1", action: "open", videoTimeMs: 0 },
  { operationId: "2", action: "screenshot", screenshotUrl: first, videoTimeMs: 100 },
  { operationId: "3", action: "screenshot", screenshotUrl: last, videoTimeMs: 200 },
  { operationId: "4", action: "click", status: "failed" },
].map((op, i) => ({ ...op, status: op.status || "ok", url: "https://studio.example.invalid/services" + (i === 1 ? "/web-client" : ""),
  timestamp: new Date(Date.UTC(2026, 11, 2, 14, 7, [32,39,46,51][i])).toISOString() }));
const operations = [
  ...steps.map(op => ({ ...op, sessionId: "video", videoUrl: "/fixture.webm" })),
  { sessionId: "expired", operationId: "1", action: "screenshot", videoUrl: "/missing.webm",
    screenshotUrl: "/missing.png", videoTimeMs: 0 },
  ...steps.map(({ videoTimeMs, ...op }) => ({ ...op, sessionId: "screenshots" })),
];
const task = id => ({ id, agent: "codex", status: "COMPLETED", trigger: "MR_ASSIGNED_REVIEW", command: {kind: "review"},
  createdAt: "2026-12-02T14:07:30Z", project: { id: 1, path: "canvas-kit", pathWithNamespace: "example/studio/canvas-kit" },
  mergeRequest: { iid: 47, title: "检查部署状态" } });
function render(id, detailId, samples = operations) {
  const detail = { task: task(detailId), auditEvents: [], logs: [], skills: [], browserArtifacts: { available: true, operations: samples, resources: [
    { name: "studio-demo", type: "service", note: "评审后删除", url: "https://example.com/demo", status: "created", createdAt: task(id).createdAt },
    { name: "web-client", type: "service", url: "javascript:void(0)", status: "cleaned", createdAt: task(id).createdAt, cleanedAt: "2026-12-02T14:08:01Z" },
  ] } };
  root.render(<TaskDetail detail={detail} logs={[]} selectedTask={task(id)} loading={false} rerunInProgress={false}
    onCancelTask={() => {}} onRerunTask={() => {}} />);
}
function selectSession(name) {
  all(".browser-session-tabs button").find(tab => tab.title === name).click();
}
const original = "sessions/96166e61-b2ef-46cf-8454-67528fa144cf/screenshots/a55e66e2-5939-4ea7-9a85-aa0e8a9e42bb.png";
const saved = "f".repeat(64);
const dir = "sessions/" + saved + "/";
const archived = dir + "screenshots/2.png";
const videoUrl = "/api/tasks/a/browser-artifacts/file?path=" + encodeURIComponent(dir + "videos/session.webm");
const code = String.fromCharCode(96);
const inline = path => code + path + code;
const split = "已核实两处变化。录制目录 " + inline(original.slice(0, original.indexOf("screenshots/"))) +
  "\n- 提交前 " + inline(original.slice(original.indexOf("screenshots/"))) +
  "\n- 提交后 " + inline("screenshots/92ca44ae-2095-45ab-be6c-2207aca15ebc.png") +
  "\n- 回放 " + inline("videos/session.webm");
const screenshotUrl = "/api/tasks/a/browser-artifacts/file?path=" + encodeURIComponent(archived);
const media = [
  { ...steps[0], sessionId: saved, videoUrl },
  { ...steps[1], sessionId: saved, screenshotUrl, videoUrl },
  ...steps.map(op => ({ ...op, sessionId: "other" })),
];
function review(path, supplied, changeSummary = "核对服务列表。截图已保存至任务产物 " + inline(path) + "。其余检查通过。", visual = false) {
  const message = JSON.stringify({ type: "item.completed", item: {
    type: "agent_message", text: JSON.stringify({ changeSummary, comments: [] }),
  } });
  const selected = { ...task("a"), command: undefined, reportStatus: "REPORTED" };
  const logs = [{ id: "report", taskId: "a", timestamp: selected.createdAt, stream: "stdout", message }];
  const detail = { task: selected, logs, skills: [], auditEvents: [], browserArtifacts: supplied,
    ...(visual && { substrateVisualVerification: "enabled", substrateVisualVerificationTrigger: "mrLabels" }) };
  root.render(<TaskDetail detail={detail} logs={logs} selectedTask={selected} loading={false} rerunInProgress={false}
    onCancelTask={() => {}} onRerunTask={() => {}} />);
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
      !text().includes("测试资源 · 2 条") || !text().includes("1 条未清理") || !text().includes("评审后删除") ||
      !query(".browser-artifacts__resource--cleaned")?.textContent.includes("已清理") ||
      !query(".browser-artifacts__resource--cleaned time")?.offsetHeight) throw new Error("Expected initial image and expanded test resources");
  const resource = query(".browser-artifacts__resource a");
  if (all(".browser-artifacts__resource a").length !== 1 || resource.href !== "https://example.com/demo" ||
      resource.title !== resource.href || resource.target !== "_blank" || resource.rel !== "noreferrer" ||
      !resource.textContent.includes("查看资源")) throw new Error("Incorrect resource link");
  // Closed details can retain the child's layout box. Check what users see
  // and the space the disclosure occupies, rather than that cached box.
  const resources = query(".browser-artifacts__test-data");
  const expandedHeight = resources.offsetHeight;
  if (!resources.open || !resource.checkVisibility()) throw new Error("Resources must start expanded");
  resources.querySelector("summary").click();
  await waitFor(() => !resources.open && !resource.checkVisibility() && resources.offsetHeight < expandedHeight,
    "Cannot collapse the resource list");
  const collapsedHeight = resources.offsetHeight;
  resources.querySelector("summary").click();
  await waitFor(() => resources.open && resource.checkVisibility() && resources.offsetHeight > collapsedHeight,
    "Cannot restore resources");
  if (query(".browser-steps").getBoundingClientRect().left <= query(".browser-recording-stage").getBoundingClientRect().left)
    throw new Error("Desktop recording did not place the timeline beside the preview");
  await capturePair("desktop-selected");
  actions()[1].click();
  await waitFor(() => selected(1) && query(".browser-enlarge img")?.src === first, "Wrong image from action selection");
  await capturePair("desktop-screenshots");
  await capture("desktop-resources", ".browser-artifacts__test-data");
  const trigger = thumbnails()[1];
  trigger.scrollIntoView({ block: "nearest" });
  trigger.click();
  await waitFor(() => query("dialog[open] img")?.src === last && selected(2), "Wrong screenshot preview");
  await capturePair("desktop-preview");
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
  all(".browser-timeline-marker")[2].click();
  await waitFor(() => selected(2) && query(".browser-enlarge img")?.src === last &&
    Math.abs(query("video").currentTime - 0.2) < 0.01 && !query("video").seeking && query("video").readyState >= 2,
    "Final screenshot or decoded video frame not ready");
  if (${Boolean(process.env.CONSOLE_VISUAL_ARTIFACTS)}) {
    // Keep the short seek regression above. Only the comparison frame uses
    // the same synthetic 24 s WebM and timestamps as the Open Design export.
    render("a", "a", operations.map((op, i) => op.sessionId !== "video" ? op : {
      ...op, videoUrl: "/services.webm", videoTimeMs: [2000, 9000, 16000, 21000][i],
    }));
    const video = () => query("video[controls]");
    await waitFor(() => video()?.currentSrc.endsWith("/services.webm") && video().duration >= 21 &&
      video().readyState >= 2 && all(".browser-timeline-marker").length === 4, "Service recording not loaded");
    all(".browser-timeline-marker")[2].click();
    await waitFor(() => selected(2) && query(".browser-enlarge img")?.src === last &&
      Math.abs(video().currentTime - 16) < 0.01 && !video().seeking && video().readyState >= 2,
      "The reference clip and screenshot did not reach the third operation");
    await capturePair("desktop-video", "video");
  }
  selectSession("expired");
  await waitFor(() => text().includes("截图不可用或已过期") && text().includes("视频不可用或已过期"), "404s not handled");
  if (query("video, .browser-timeline, .browser-thumbnail")) throw new Error("Broken controls left on screen");
  await capturePair("desktop-expired");
  selectSession("screenshots");
  await waitFor(() => thumbnails().length === 2, "Screenshots did not return");
  thumbnails()[1].click();
  await waitFor(() => query("dialog[open] img")?.src === last, "Last step selected wrong image");
  render("b", "a");
  await waitFor(() => text().includes("暂无浏览器录制"), "Stale recording exposed");
  if (query("dialog, .browser-artifacts, .detail-tab#task-detail-tab-recording .tab-dot")) throw new Error("Stale media");
  await network("/fixture-png", { method: "POST", body: await (await network(first)).blob() });
  query("#task-detail-tab-overview").click();
  review(original, { available: false, operations: media });
  const summary = () => query(".review-overview-report");
  const open = () => query(".recording-reference button");
  await waitFor(() => summary()?.textContent.includes("截图不可用或已过期"), "Missing availability notice");
  if (!summary().textContent.includes("核对服务列表。其余检查通过。") || text().includes("sessions/") ||
      summary().textContent.includes("已保存") || open()) throw new Error("Broken path in unavailable review");
  await capture("desktop-unavailable-summary");

  review(original, { available: false, operations: media }, split);
  await waitFor(() => summary()?.textContent.includes("视频不可用或已过期"), "Missing expired video notice");
  if (!summary().textContent.includes("截图不可用或已过期") || open() || /sessions\/|screenshots\/|videos\//.test(text()))
    throw new Error("Expired split paths not handled");
  review(original, { available: true, operations: media }, split);
  await waitFor(() => open()?.textContent.includes("查看本次录制") && !text().includes("已过期"), "Missing split media link");
  if (!summary().textContent.includes("提交后") || /sessions\/|screenshots\/|videos\//.test(text()) ||
    summary().querySelector("a")) throw new Error("Private file path was rendered in summary");
  await capture("desktop-split-summary");
  query("#task-detail-tab-transcript").click();
  await waitFor(() => text().includes("提交后") && open()?.textContent.includes("查看本次录制"), "Missing split evidence in transcript");
  if (/sessions\/|screenshots\/|videos\//.test(text())) throw new Error("Split paths in rendered transcript");
  query("#task-detail-tab-overview").click();
  await waitFor(summary, "Missing overview after split evidence");

  // Single-paragraph review payloads from both reporting styles. Native
  // replaces the session and operation IDs on upload, including the video.
  const [rootFolder, sessionId] = original.split("/");
  const proof = "点击前 " + inline(original.slice(original.indexOf("screenshots/"))) +
    "、点击后 " + inline("screenshots/92ca44ae-2095-45ab-be6c-2207aca15ebc.png") + " 和录制 " + inline("videos/session.webm") + "。";
  const samples = [
    ["目录核验", "录制目录 " + inline(rootFolder + "/" + sessionId + "/") + "，" + proof],
    ["会话核验", "两张显式截图和 WebM 录制，当前 shell 未设置 " + inline("BROWSER_TASK_ARTIFACT_DIR") +
      "。会话 " + inline(sessionId) + " 内的产物为" + proof],
    ["独立录像", inline("videos/session.webm")],
  ];
  const archivedMedia = [media[0], media[1],
    { ...steps[2], sessionId: saved, videoUrl, screenshotUrl: screenshotUrl.replace("2.png", "3.png") }];
  for (const [name, sentence] of samples) {
    review(original, { available: true, operations: archivedMedia }, name + "。" + sentence);
    await waitFor(() => summary()?.textContent.includes(name), "Missing single-paragraph summary");
    for (const tab of ["overview", "transcript"]) {
      query("#task-detail-tab-" + tab).click();
      await waitFor(() => text().includes(name) && open()?.textContent.includes("查看本次录制"), "Missing recording in " + tab);
      if (all(".recording-reference button").length !== 1 || !text().includes("原文件无法精确定位") ||
          /sessions\/|screenshots\/|videos\//.test(text()) || query(".recording-reference a"))
        throw new Error("Unscoped or renamed reference exposed a path or guessed a target");
      if (name === "会话核验") await capture("desktop-session-" + tab);
      open().click();
      await waitFor(() => thumbnails().length === 2 && query("video[controls]")?.videoWidth, "Could not view retained media");
    }
    query("#task-detail-tab-overview").click();
    await waitFor(summary, "Overview not restored after recording");
  }

  review(original, { available: true, operations: [{ ...media[0], status: "failed" }] }, "页面未能打开。", true);
  await waitFor(() => query('[data-testid="visual-result"] span')?.textContent ===
    "命中MR 标签 · 浏览器操作 · 失败 1 次，详见录制", "Failed open was mistaken for verification");
  query("#task-detail-tab-recording").click();
  await waitFor(() => query(".browser-step-status")?.textContent === "失败" && query("video[controls]")?.readyState >= 2, "Failed open lost recording");
  query("#task-detail-tab-overview").click();
  await waitFor(summary, "Missing overview after failed open");

  for (const partial of [
    { available: true, operations: [{ ...steps[0], sessionId: "only-steps" }] },
    { available: true, operations: [], resources: [{ name: "demo-service", status: "created" }] },
  ]) {
    review(original, partial);
    await waitFor(() => summary()?.textContent.includes("截图不可用或已过期") &&
      open()?.textContent.includes("查看本次录制"), "Missing recording fallback for readable operations or test data");
    open().click();
    await waitFor(() => query(partial.operations.length ? ".browser-step" : ".browser-artifacts__resource"),
      "No readable content for partial recording");
    if (!partial.operations.length) {
      if (query(".browser-recording-grid, .browser-artifacts__resource a") ||
          !text().includes("测试资源 · 1 条") || !text().includes("demo-service")) throw new Error("Resources-only fallback lost");
      await capturePair("desktop-resources-only");
    }
    query("#task-detail-tab-overview").click();
    await waitFor(summary, "Overview was not restored");
  }

  for (const op of [
    { ...media[1], sessionId: "foreign" },
    { ...media[1], screenshotUrl: screenshotUrl.replace("/tasks/a/", "/tasks/b/") },
  ]) {
    review(archived, { available: true, operations: [op] });
    await waitFor(() => summary()?.textContent.includes("核对服务列表") && text().includes("截图不可用或已过期"),
      "Unreadable media had a direct action");
    if (open()?.textContent.includes("查看截图")) throw new Error("Focused another task or session");
  }
  review(archived, { available: true, operations: media }, "视频回放 " + inline(dir + "videos/session.webm"));
  await waitFor(() => open()?.textContent.includes("在录制中查看视频"), "No exact match for the video");
  open().click();
  await waitFor(() => query('.browser-session-tabs [aria-selected="true"]')?.title === saved &&
    query("video[controls]")?.videoWidth, "Could not open the exact video session");
  query("#task-detail-tab-overview").click();
  review(original, { available: true, operations: media });
  await waitFor(() => open()?.textContent.includes("查看本次录制"), "Renamed file did not target the session list");
  if (text().includes(original)) throw new Error("Leaked private UUID path");
  await capture("desktop-summary");
  open().click();
  await waitFor(() => query('.browser-session-tabs [aria-selected="true"]')?.title === "other",
    "Unmatched reference incorrectly jumped to another session");
  query("#task-detail-tab-transcript").click();
  await waitFor(() => open()?.textContent.includes("查看本次录制"), "No action from transcript");
  if (text().includes(original)) throw new Error("Leaked UUID path in rendered transcript");
  all(".log-toolbar button").find(button => button.textContent === "原始日志").click();
  await waitFor(() => query(".log-stream")?.textContent.includes(original), "Lost raw path");
  query("#task-detail-tab-overview").click();
  review(archived, { available: true, operations: media }, "目录 " + inline(dir) + "，证据 " + inline("screenshots/2.png"));
  await waitFor(() => open()?.textContent.includes("在录制中查看截图"), "No exact match from summary");
  open().click();
  await waitFor(() => selected(1) && query(".browser-enlarge img")?.naturalWidth &&
    query(".browser-enlarge img")?.getAttribute("src") === screenshotUrl &&
    query('.browser-session-tabs [aria-selected="true"]')?.title === saved &&
    Math.abs(query("video").currentTime - 0.1) < 0.01, "Did not reach the exact screenshot and video time");
  actions()[0].click();
  await waitFor(() => selected(0), "Jump locked the selected step");

  // A Native review may have two screenshots and a video without creating any business resources.
  const native = ["open", "click", "screenshot", "navigate", "screenshot", "click"].map((action, i) => ({
    sessionId: "native", operationId: String(i), action, status: "ok", videoTimeMs: i * 50,
    timestamp: new Date(Date.UTC(2026, 1, 1, 9, 15, i)).toISOString(), videoUrl: "/fixture.webm",
    screenshotUrl: i === 2 ? first : i === 4 ? last : undefined,
  }));
  review(original, { available: true, operations: native }, split);
  await waitFor(() => actions().length === 6 && thumbnails().length === 2 && query("video")?.videoWidth &&
    text().includes("测试资源 · 0 条") && text().includes("本次录制未登记测试资源。"), "Missing explicit resource empty state");
  if (query(".browser-artifacts__resource")) throw new Error("Screenshots wrongly counted as test resources");
  actions()[4].click();
  await waitFor(() => selected(4) && query(".browser-enlarge img")?.src === last &&
    Math.abs(query("video").currentTime - 0.2) < 0.01, "Native steps lost screenshot or video seeking");
  await capture("desktop-empty-resources", ".browser-artifacts__test-data");
  await network("/receipt", { method: "POST", body: JSON.stringify({ preview: true, seek: true, expired: true, stale: false }) });
} catch (error) {
  await network("/receipt", { method: "POST", body: JSON.stringify({ error: String(error) }) });
}
`;

it.skipIf(!chrome)("browses the current task’s recordings, screenshots and unavailable files in Chromium", async () => {
  const [css, shortMovie, bundle] = await Promise.all([
    readFile("apps/web/src/styles.css"),
    readFile("tests/fixtures/browser-blue.webm"),
    esbuild.build({ bundle: true, write: false, jsx: "automatic", platform: "browser", format: "esm",
      define: { "import.meta.env.DEV": "false" }, alias: { "@": path.resolve("apps/web/src") },
      stdin: { contents: fixture, loader: "tsx", resolveDir: path.resolve("apps/web") } }),
  ]);
  const services = process.env.CONSOLE_VISUAL_ARTIFACTS
    ? (await readFile("docs/design/settings-desktop/console.html", "utf8"))
      .match(/const mediaSample="data:video\/webm;base64,([A-Za-z0-9+/=]+)"/)?.[1]
    : undefined;
  const serviceMovie = services && Buffer.from(services, "base64");
  const profile = await mkdtemp(path.join(os.tmpdir(), "task-recording-chromium-"));
  let report!: (value: unknown) => void;
  const receipt = new Promise<unknown>(resolve => { report = resolve; });
  let fixturePng: Buffer | undefined;
  const server = createServer(async (request, response) => {
    if (request.method === "POST" && request.url === "/fixture-png") {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      fixturePng = Buffer.concat(chunks);
      return response.writeHead(204).end();
    }
    const managed = request.url?.startsWith("/api/tasks/a/browser-artifacts/file?");
    if (managed && request.url?.endsWith(".png") && fixturePng) {
      return response.writeHead(200, { "content-type": "image/png" }).end(fixturePng);
    }
    if (request.url?.startsWith("/missing.")) return response.writeHead(404).end();
    if (request.url === "/fixture.webm" || request.url === "/services.webm" || (managed && request.url?.endsWith(".webm"))) {
      const movie = request.url === "/services.webm" ? serviceMovie : shortMovie;
      if (!movie) return response.writeHead(404).end();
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
      <div class="app-shell" style="display:block"><main aria-label="任务详情" id="fixture"></main></div>
      <script type="module" src="/fixture.js"></script>`);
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
