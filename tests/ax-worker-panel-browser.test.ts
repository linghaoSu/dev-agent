import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { expect, it } from "vitest";
import { registerAxWorkerPoolRoutes, type AxWorkerPoolOperator } from "../apps/server/src/http/ax-worker-pools.ts";

import { captureConsoleVisual, consoleVisualChromeArgs } from "./helpers/console-visual-capture.ts";

const require = createRequire(import.meta.url);
const esbuild = createRequire(require.resolve("../apps/web/node_modules/vite/package.json"))("esbuild") as {
  build(options: Record<string, unknown>): Promise<{ outputFiles: Array<{ text: string }> }>;
};
const chrome = process.env.WEBTTY_TEST_CHROMIUM;

const workerRoute = "/api/system/ax/worker-pools";
const uid = (number: number) => `40000000-0000-4000-8000-${String(number).padStart(12, "0")}`;

function scopedOperator(): AxWorkerPoolOperator {
  const pool = { namespace: "sample", name: "ax-main" };
  const atespace = "dev-agent";
  const task = "task-demo-205-0007";
  const sandbox = `ci-agent-${createHash("sha256").update(task).digest("hex").slice(0, 40)}`;
  const assigned = (name: string, tenant: string, number: number) => ({
    actor: { atespace: tenant, name }, actorUid: uid(number),
    metadata: { createTime: { seconds: String(Math.floor(Date.now() / 1000) - 78 * 60), nanos: 0 } },
  });
  const assignments = new Map([
    ["ax-main-02", [assigned(sandbox, atespace, 42)]],
    ["ax-main-03", [assigned("unmatched-internal-actor", atespace, 43)]],
    ["ax-main-04", [assigned("foreign-actor-must-not-render", "foreign-tenant", 44)]],
  ]);
  const rows = [{
    id: task, projectId: 42, projectPath: "sample/frontend", mergeRequestIid: 205, executionId: "exec-demo-205-b7f1",
    triggeredBy: "@alice", privateReviewQuestion: false, sandboxName: sandbox, sandboxAtespace: atespace,
    payload: { runnerSandbox: {
      version: 1, backend: "ax", name: sandbox, atespace, image: "synthetic",
      pinnedTemplate: { name: "fixture", uid: uid(20) }, pinnedActorUid: uid(42),
    } },
  }];
  return {
    pools: [pool], atespace, getPool: async () => ({ ...pool, uid: uid(1), desiredReplicas: 12, readyReplicas: 9 }),
    substrate: {
      listWorkers: async () => Array.from({ length: 9 }, (_, index) => ({
        metadata: { name: `ax-main-0${index + 1}`, uid: uid(index + 2) },
        workerNamespace: pool.namespace, workerPool: pool.name, workerPodUid: uid(index + 12),
        status: { state: index === 2 ? 2 : 1 },
      })),
      listAssignments: async (worker) => assignments.get(worker.metadata.name) ?? [],
    },
    db: { $queryRaw: (async () => rows) as unknown as AxWorkerPoolOperator["db"]["$queryRaw"] },
    client: { getTask: async () => undefined },
  };
}

const fixture = String.raw`
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { App } from "./src/App.tsx";

const mode = new URLSearchParams(location.search).get("mode");
const manager = mode !== "member";
const networkFetch = window.fetch.bind(window);
let workerRequests = 0;
const observedAt = "2026-12-11T06:25:06.000Z";
const worker = (number, assignments = []) => ({
  id: String(number), name: "ax-main-0" + number, state: "active",
  ready: true, available: !assignments.length, assignmentCount: assignments.length, assignments,
});
const workers = [
  worker(1), worker(2, [{
    actorId: "actor/demo/review/8f32",
    createdAt: "2026-12-11T05:07:12.000Z",
    task: { id: "task-demo-205-0007", projectId: 42, projectPath: "sample/frontend", mergeRequestIid: 205, triggeredBy: "@alice", executionId: "exec-demo-205-b7f1" },
  }]),
  { ...worker(3, [{ actorId: "actor/demo/internal", createdAt: "2026-12-11T05:50:00.000Z", task: null }]),
    state: "draining", ready: false },
  { ...worker(4), available: false, assignmentCount: 1 },
  ...[5, 6, 7, 8, 9].map((number) => worker(number)),
];
const pool = {
  id: "main", name: "ax-main", namespace: "sample", desiredReplicas: 12, registeredWorkers: 9,
  readyReplicas: 9, schedulableWorkers: 8, freeWorkers: 6, occupiedWorkers: 3,
  workers, capabilities: { scale: false, stop: false },
};
const mock = {
  "/api/auth/gitlab/me": {
    user: { id: 42, username: "alice" }, canWrite: manager, canManageAgentAuth: manager, skillRegistryEnabled: false,
  },
  "/api/task-groups": { groups: [], total: 0 },
  "/api/project-stars": { projectIds: [] },
  "/api/approvals": { approvals: [] },
  "/api/auth-sources": { agents: [], readOnly: !manager },
  "/api/runners": { runners: [], readOnly: !manager, defaultAgent: "codex" },
  "/api/system/version-info": { server: { node: "24", startedAt: observedAt }, backend: "ax", runners: [] },
  "/api/auth-sources/credentials": { bindings: [] },
  "/api/preferences/system": { system: { defaultAgent: "codex", perAgent: { opencode: { model: "fixture/model" } } } },
};
window.fetch = (input, options) => {
  const pathname = new URL(input, location.origin).pathname;
  if (pathname === "/api/system/ax/worker-pools") {
    workerRequests += 1;
    if (mode === "wired") return networkFetch(input, options);
    if (mode === "denied" && workerRequests > 1) return Promise.resolve(new Response(null, { status: 403 }));
    if (mode === "unavailable" && workerRequests === 1) return Promise.resolve(new Response(null, { status: 503 }));
    return Promise.resolve(Response.json({ observedAt, pools: mode === "unavailable" ? [] : [pool] }));
  }
  if (pathname.startsWith("/api/")) return Promise.resolve(
    pathname in mock ? Response.json(mock[pathname]) : new Response(null, { status: 404 }),
  );
  return networkFetch(input, options);
};

createRoot(document.getElementById("root")).render(<BrowserRouter><App /></BrowserRouter>);

const panel = () => document.querySelector(".ax-worker-panel");
const has = (text) => panel()?.textContent.includes(text);
const refresh = () => panel()?.querySelector('.ax-worker-panel-head button');
async function waitFor(condition, message) {
  const deadline = performance.now() + 6500;
  while (!condition()) {
    if (performance.now() >= deadline) throw new Error(message);
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
}
const check = (condition, message) => { if (!condition) throw new Error(message); };
const frame = async (name) => {
  const response = await networkFetch("/capture/" + name, { method: "POST" });
  if (!response.ok) throw new Error("Could not capture " + name);
};
try {
  if (!manager) {
    await waitFor(() => location.pathname === "/settings/system" && document.body.textContent.includes("部署状态"),
      "Ordinary user did not enter read-only deployment status");
    check(!panel() && workerRequests === 0, "Ordinary user reached the AX Worker topology");
  } else if (mode === "unavailable") {
    await waitFor(() => has("暂无法读取 AX Worker 池") && !refresh().disabled, "Upstream failure was not shown");
    check(!panel().querySelector(".ax-worker-metrics"), "Unknown state displayed numerical capacity");
    await frame("unavailable-390");
    refresh().click();
    await waitFor(() => has("暂无 AX Worker 池"), "An empty successful result looked like an outage");
  } else {
    await waitFor(() => panel()?.querySelectorAll(".ax-worker-table tbody tr").length === 9 && !refresh().disabled,
      "Manager did not receive the worker snapshot");
    const counts = [...panel().querySelectorAll(".ax-worker-metrics dd")].map(el => el.textContent.trim());
    check(counts.join(" ") === "12 9 9 6 3", "Capacity counters were conflated");
    check(has("3 个副本未就绪") && has("AX 可调度 8 个"), "Kubernetes readiness and scheduler capacity were conflated");
    check(has("AX 内部占用") && has("停止接单") && has("部分占用详情不可见"),
      "Draining, internal and inaccessible assignments were lost");
    const first = panel().querySelector(".ax-worker-table tbody tr");
    check(first.querySelector("th").textContent === "ax-main-02", "An idle worker preceded the in-use worker");
    const link = first.querySelector('a[href="/tasks?task=task-demo-205-0007"]');
    check(link?.textContent === "sample/frontend !205" && link.closest("tr") === first, "Authorized task link missing");
    check((mode === "wired" || first.textContent.includes("13:07:12")) && first.textContent.includes("约 1 小时 18 分钟"),
      "The occupancy time and duration did not use the matching observation");
    if (mode === "denied") {
      refresh().click();
      await waitFor(() => has("当前账号无权查看"), "Access removal did not show the denial");
      check(!panel().querySelector(".ax-worker-table") && !refresh(), "Previously visible worker data lingered after 403");
    } else {
      check(!panel().textContent.includes("foreign-actor-must-not-render"), "Foreign occupancy exposed its identity");
      const details = first.querySelector("details");
      check(!details.open, "Full identifiers were expanded by default");
      await frame(mode === "wired" ? "wired-overview-1440" : "overview-1440");
      await frame(mode === "wired" ? "wired-overview-390" : "overview-390");
      details.querySelector("summary").click();
      await waitFor(() => details.open && details.textContent.includes("@alice") && details.textContent.includes("exec-demo-205-b7f1"),
        "Authorized trigger and execution identity were not visible");
      await frame(mode === "wired" ? "wired-assignment-390" : "assignment-390");
    }
  }
  await networkFetch("/receipt", { method: "POST", body: JSON.stringify({ mode }) });
} catch (error) {
  await networkFetch("/receipt", { method: "POST", body: JSON.stringify({ mode, error: String(error) }) });
}
`;

const layout = `(() => {
  const panel = document.querySelector(".ax-worker-panel");
  const bounds = panel.getBoundingClientRect();
  return panel.scrollWidth <= panel.clientWidth + 1 && bounds.left >= 0 && bounds.right <= innerWidth
    && document.documentElement.scrollWidth <= innerWidth;
})()`;

it.skipIf(!chrome).each(["manager", "member", "denied", "unavailable", "wired"])(
  "limits AX Worker status to authorized system readers and renders real capacity facts (%s)",
  async (mode) => {
    const bundle = await esbuild.build({
      bundle: true, write: false, jsx: "automatic", platform: "browser", format: "esm",
      define: { "import.meta.env.DEV": "false" }, alias: { "@": path.resolve("apps/web/src") },
      stdin: { contents: fixture, loader: "tsx", resolveDir: path.resolve("apps/web") },
    });
    const profile = await mkdtemp(path.join(os.tmpdir(), "ax-worker-panel-chromium-"));
    const [css, darkLogo, logo] = await Promise.all([
      readFile("apps/web/src/styles.css"), readFile("apps/web/public/logo-dark.svg"), readFile("apps/web/public/logo.svg"),
    ]);
    let resolveReceipt!: (value: unknown) => void;
    const receipt = new Promise((resolve) => { resolveReceipt = resolve; });
    let origin = "";
    const ax = mode === "wired" ? Fastify() : undefined;
    if (ax) {
      registerAxWorkerPoolRoutes(ax, {
        isSystemManager: (request) => request.headers["x-fixture-access"] === "manager",
        hasProjectAccess: async (_request, projectId) => projectId === 42,
      }, scopedOperator());
      expect((await ax.inject(workerRoute)).statusCode).toBe(403);
    }
    const server = createServer(async (request, response) => {
      const url = request.url ?? "/";
      if (url === workerRoute && ax) {
        try {
          const snapshot = await ax.inject({ url: workerRoute, headers: { "x-fixture-access": "manager" } });
          expect(snapshot.statusCode).toBe(200);
          expect(snapshot.headers["cache-control"]).toBe("no-store");
          expect(snapshot.body).not.toContain(uid(44));
          response.writeHead(200, { "content-type": "application/json" }).end(snapshot.body);
        } catch (error) {
          resolveReceipt({ error: String(error) });
          response.writeHead(500).end();
        }
      } else if (url === "/fixture.js") {
        response.writeHead(200, { "content-type": "application/javascript" }).end(bundle.outputFiles[0]!.text);
      } else if (url === "/fixture.css") {
        response.writeHead(200, { "content-type": "text/css" }).end(css);
      } else if (url === "/logo.svg" || url === "/logo-dark.svg") {
        response.writeHead(200, { "content-type": "image/svg+xml" }).end(url === "/logo.svg" ? logo : darkLogo);
      } else if (url === "/receipt") {
        let body = "";
        for await (const chunk of request) body += chunk;
        resolveReceipt(JSON.parse(body));
        response.writeHead(204).end();
      } else if (url.startsWith("/capture/")) {
        const frame = url.slice("/capture/".length);
        const narrow = frame.endsWith("-390");
        try {
          await captureConsoleVisual(profile, origin, "ax-worker-panel", `${frame}.png`, undefined, {
            width: narrow ? 390 : 1440, height: narrow ? 844 : 900,
            scrollTo: frame.includes("assignment") ? ".ax-worker-assignment details[open]" : ".ax-worker-panel-head",
            check: layout,
          });
          response.writeHead(204).end();
        } catch (error) {
          response.writeHead(500).end(String(error));
        }
      } else {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(
          '<!doctype html><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/fixture.css"><div id="root"></div><script type="module" src="/fixture.js"></script>',
        );
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No AX Worker fixture socket");
    origin = `http://127.0.0.1:${address.port}`;
    const child = spawn(chrome!, ["--headless", "--no-sandbox", "--disable-dev-shm-usage", ...consoleVisualChromeArgs,
      `--user-data-dir=${profile}`, `${origin}/settings/system?mode=${mode}`], {
      stdio: "ignore", env: { ...process.env, TZ: "Asia/Shanghai" },
    });
    const closed = once(child, "close");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      expect(await Promise.race([
        receipt,
        closed.then(([code]) => { throw new Error(`Chromium exited before the worker receipt (${code})`); }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("No AX Worker browser receipt")), 18_000); }),
      ])).toEqual({ mode });
    } finally {
      clearTimeout(timer);
      child.kill();
      await closed.catch(() => undefined);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await ax?.close();
      await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 25_000,
);
