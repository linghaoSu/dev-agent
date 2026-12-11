import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import Fastify, { type FastifyRequest } from "fastify";
import { expect, it, vi } from "vitest";
import { registerAxWorkerPoolScaleRoute, type RecordWorkerPoolScale } from "../apps/server/src/http/ax-worker-pool-scale.ts";
import { registerAxWorkerPoolRoutes, type AxWorkerPoolOperator } from "../apps/server/src/http/ax-worker-pools.ts";

import { captureConsoleVisual, consoleVisualChromeArgs } from "./helpers/console-visual-capture.ts";

const require = createRequire(import.meta.url);
const esbuild = createRequire(require.resolve("../apps/web/node_modules/vite/package.json"))("esbuild") as {
  build(options: Record<string, unknown>): Promise<{ outputFiles: Array<{ text: string }> }>;
};
const chrome = process.env.WEBTTY_TEST_CHROMIUM;

const workerRoute = "/api/system/ax/worker-pools";
const fixtureObservedAt = "2026-12-11T06:25:06.000Z";
const uid = (number: number) => `40000000-0000-4000-8000-${String(number).padStart(12, "0")}`;

function scopedOperator(onWrite: () => void) {
  let replicas = 12;
  let resourceVersion = "301";
  const scalePath = "/apis/ate.dev/v1alpha1/namespaces/sample/workerpools/ax-main/scale";
  const pool = { namespace: "sample", name: "ax-main" };
  const atespace = "dev-agent";
  const task = "task-demo-205-0007";
  const sandbox = `ci-agent-${createHash("sha256").update(task).digest("hex").slice(0, 40)}`;
  const assigned = (name: string, tenant: string, number: number, createdAt: string) => ({
    actor: { atespace: tenant, name }, actorUid: uid(number),
    metadata: { createTime: { seconds: String(Date.parse(createdAt) / 1000), nanos: 0 } },
  });
  const assignments = new Map([
    ["ax-main-02", [assigned(sandbox, atespace, 42, "2026-12-11T05:07:12.000Z")]],
    ["ax-main-03", [assigned("unmatched-internal-actor", atespace, 43, "2026-12-11T05:50:00.000Z")]],
    ["ax-main-04", [assigned("foreign-actor-must-not-render", "foreign-tenant", 44, "2026-12-11T06:10:00.000Z")]],
  ]);
  const rows = [{
    id: task, projectId: 42, projectPath: "sample/frontend", mergeRequestIid: 205, executionId: "exec-demo-205-b7f1",
    triggeredBy: "@alice", privateReviewQuestion: false, sandboxName: sandbox, sandboxAtespace: atespace,
    payload: { runnerSandbox: {
      version: 1, backend: "ax", name: sandbox, atespace, image: "synthetic",
      pinnedTemplate: { name: "fixture", uid: uid(20) }, pinnedActorUid: uid(42),
    } },
  }];
  const operator: AxWorkerPoolOperator = {
    pools: [pool], atespace, getPool: async () => ({ ...pool, uid: uid(1), desiredReplicas: replicas, readyReplicas: 9, resourceVersion }),
    scale: {
      maxReplicas: new Map([["sample/ax-main", 16]]),
      transport: async ({ path, body }) => {
        expect(path).toBe(scalePath);
        if (body) {
          onWrite();
          expect(body).toEqual({ kind: "Scale", apiVersion: "autoscaling/v1",
            metadata: { namespace: pool.namespace, name: pool.name, uid: uid(1), resourceVersion: "301" },
            spec: { replicas: 14 },
          });
          replicas = 14;
          resourceVersion = "302";
        }
        return { status: 200, body: {
          metadata: { ...pool, uid: uid(1), resourceVersion }, spec: { replicas },
        } };
      },
    },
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
  return operator;
}

const fixture = String.raw`
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { App } from "./src/App.tsx";

const mode = new URLSearchParams(location.search).get("mode");
const manager = mode !== "member";
const wiredScale = mode === "wired-scale";
const scaling = mode.startsWith("scale-") || wiredScale;
const networkFetch = window.fetch.bind(window);
let workerRequests = 0;
let scaleRequests = 0;
let submittedScale;
let scaleOperationId;
let desiredReplicas = 12;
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
if (mode === "multiple") {
  workers[1].assignments.push({ actorId: "actor/demo/second", createdAt: "2026-12-11T05:25:00.000Z", task: null });
  workers[1].assignmentCount += 1;
}
const pool = {
  id: "40000000-0000-4000-8000-000000000001", name: "ax-main", namespace: "sample", desiredReplicas: 12, registeredWorkers: 9,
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
  if (pathname === "/api/system/ax/worker-pools/sample/ax-main/scale") {
    scaleRequests += 1;
    submittedScale = { method: options.method, ...JSON.parse(options.body) };
    if (wiredScale) return networkFetch(input, options).then(async (response) => {
      scaleOperationId = (await response.clone().json()).operationId;
      return response;
    });
    if (mode === "scale-denied") return Promise.resolve(Response.json({ code: "forbidden" }, { status: 403 }));
    if (mode === "scale-conflict") return Promise.resolve(Response.json({ code: "AX_WORKER_POOL_CHANGED" }, { status: 409 }));
    desiredReplicas = 14;
    if (mode === "scale-unconfirmed") return Promise.resolve(Response.json(
      { code: "AX_WORKER_POOL_SCALE_UNCONFIRMED", operationId: "AX-SCALE-0042" }, { status: 503 },
    ));
    return Promise.resolve(Response.json(
      { state: "accepted", operationId: "AX-SCALE-0042", desiredReplicas, scaleResourceVersion: "302" }, { status: 202 },
    ));
  }
  if (pathname === "/api/system/ax/worker-pools") {
    workerRequests += 1;
    if (wiredScale) return networkFetch(input, options);
    if (mode === "denied" && workerRequests > 1) return Promise.resolve(new Response(null, { status: 403 }));
    if ((mode === "unavailable" && workerRequests === 1) || (mode === "scale-refresh-failed" && workerRequests === 2)) {
      return Promise.resolve(new Response(null, { status: 503 }));
    }
    const snapshot = scaling ? {
      ...pool, desiredReplicas, maxReplicas: 16, scaleResourceVersion: workerRequests === 1 ? "301" : "302",
      capabilities: { scale: true, stop: false },
    } : pool;
    return Promise.resolve(Response.json({ observedAt, pools: mode === "unavailable" ? [] : [snapshot] }));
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
    await waitFor(() => panel()?.querySelectorAll(".ax-worker-table tbody").length === 9 && !refresh().disabled,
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
    const timestamp = first.querySelector(".ax-worker-start-cell");
    check(timestamp.textContent.includes("13:07:12") && timestamp.textContent.includes("约 1 小时 18 分钟")
      && !link.closest("td").textContent.includes("13:07:12") && has("观测时间 14:25:06"),
      "The occupancy time did not use the separate matching observation in Shanghai time");
    if (mode === "multiple") {
      const second = first.nextElementSibling;
      check(first.querySelector("th").rowSpan === 2 && second.querySelector(".ax-worker-start-cell").textContent.includes("13:25:00"),
        "Multiple assignments did not stay under the same Worker with independent start times");
    }
    if (scaling) {
      const editor = () => panel().querySelector(".ax-worker-scale-editor");
      const button = (text) => [...panel().querySelectorAll("button")].find((item) => item.textContent.trim() === text);
      const action = button("扩容");
      check(action && !action.disabled, "Enabled scope has no expansion entry");
      action.click();
      await waitFor(() => editor()?.querySelector("input"), "Expansion editor did not open");
      const input = editor().querySelector("input");
      const enter = (value) => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      };
      enter("11");
      await waitFor(() => button("提交扩容")?.disabled && editor()?.textContent.includes("13 至 16"), "Shrink was accepted");
      enter("17");
      check(button("提交扩容").disabled && scaleRequests === 0, "Pool ceiling was bypassed");
      enter("14");
      await waitFor(() => !button("提交扩容").disabled, "Valid expansion could not be submitted");
      if (mode === "scale-accepted" || wiredScale) {
        const prefix = wiredScale ? "wired-" : "";
        await frame(prefix + "scale-edit-1440");
        await frame(prefix + "scale-edit-390");
      }
      if (mode === "scale-conflict") {
        refresh().click();
        await waitFor(() => workerRequests === 2 && !refresh().disabled && !button("提交扩容").disabled,
          "Refresh did not preserve the original edit");
      }
      button("提交扩容").click();
      const denied = mode === "scale-denied";
      const responseText = denied ? "当前账号无权查看" : mode === "scale-conflict" ? "Worker 池已更新"
        : mode === "scale-unconfirmed" ? "暂无法确认扩容是否受理" : "扩容目标已受理";
      await waitFor(() => !editor() && has(responseText) && (denied || !refresh().disabled),
        "Expansion result did not settle");
      check(scaleRequests === 1 && JSON.stringify(submittedScale) === JSON.stringify({
        method: "PUT", poolUid: pool.id, scaleResourceVersion: "301", targetReplicas: 14,
      }), "Expansion did not retain the initially observed identity and version");
      if (denied) {
        check(!panel().querySelector(".ax-worker-table") && !button("扩容") && workerRequests === 1,
          "Denied write did not immediately clear topology");
      } else {
        if (mode === "scale-refresh-failed") {
          const receipt = () => panel().querySelector(".ax-worker-scale-receipt").textContent;
          check(has("刷新失败，正在显示上次读取的状态") && receipt().includes("本次无法核对最新就绪副本数")
            && !receipt().includes("当前观测到") && button("扩容").disabled,
            "Failed read treated old readiness as the current observation");
          await frame("scale-refresh-failed-390");
          refresh().click();
          await waitFor(() => workerRequests === 3 && !refresh().disabled && receipt().includes("当前观测到 9 个就绪副本"),
            "A later successful read did not repair the accepted receipt");
        }
        const latest = [...panel().querySelectorAll(".ax-worker-metrics dd")].map((element) => element.textContent.trim());
        check(latest.join(" ") === (mode === "scale-conflict" ? "12 9 9 6 3" : "14 9 9 6 3"),
          "Readiness was conflated with the requested replica count");
        check(workerRequests === (["scale-conflict", "scale-refresh-failed"].includes(mode) ? 3 : 2), "Result was not refreshed exactly once");
        check(has(wiredScale ? scaleOperationId : "AX-SCALE-0042") === (mode !== "scale-conflict"),
          "Operation receipt was lost or fabricated");
      }
      await frame((mode === "scale-refresh-failed" ? "scale-refresh-recovered" : mode) + "-390");
    } else if (mode === "denied") {
      refresh().click();
      await waitFor(() => has("当前账号无权查看"), "Access removal did not show the denial");
      check(!panel().querySelector(".ax-worker-table") && !refresh(), "Previously visible worker data lingered after 403");
    } else {
      check(![...panel().querySelectorAll("button")].some((button) => button.textContent.trim() === "扩容"),
        "Read-only pool displayed a write action");
      const details = first.querySelector("details");
      check(!details.open, "Full identifiers were expanded by default");
      await frame(mode === "multiple" ? "multiple-1440" : "overview-1440");
      await frame(mode === "multiple" ? "multiple-390" : "overview-390");
      details.querySelector("summary").click();
      await waitFor(() => details.open && details.textContent.includes("@alice") && details.textContent.includes("exec-demo-205-b7f1"),
        "Authorized trigger and execution identity were not visible");
      await frame(mode === "multiple" ? "multiple-expanded-390" : "assignment-390");
    }
  }
  await networkFetch("/receipt", { method: "POST", body: JSON.stringify({ mode }) });
} catch (error) {
  await networkFetch("/receipt", { method: "POST", body: JSON.stringify({ mode, error: error instanceof Error ? error.stack ?? error.message : String(error) }) });
}
`;

const layout = `(() => {
  const panel = document.querySelector(".ax-worker-panel");
  const bounds = panel.getBoundingClientRect();
  return panel.scrollWidth <= panel.clientWidth + 1 && bounds.left >= 0 && bounds.right <= innerWidth
    && document.documentElement.scrollWidth <= innerWidth;
})()`;

it.skipIf(!chrome).each(["manager", "member", "denied", "unavailable", "multiple",
  "scale-accepted", "scale-conflict", "scale-unconfirmed", "scale-denied", "scale-refresh-failed", "wired-scale"])(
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
    const ax = mode === "wired-scale" ? Fastify() : undefined;
    const audit: Array<{ scope: Parameters<RecordWorkerPoolScale>[1]; result: Parameters<RecordWorkerPoolScale>[2] }> = [];
    const scaleRoute = `${workerRoute}/sample/ax-main/scale`;
    if (ax) {
      const operator = scopedOperator(() => expect(audit.map(({ result }) => result)).toEqual(["requested"]));
      const access = {
        isSystemManager: (request: FastifyRequest) =>
          request.headers["x-fixture-access"] === "manager",
        hasProjectAccess: async (_request: unknown, projectId: number | string) => projectId === 42,
      };
      registerAxWorkerPoolRoutes(ax, access, operator);
      registerAxWorkerPoolScaleRoute(ax, access, async (_request, scope, result) => { audit.push({ scope, result }); }, operator.scale);
      expect((await ax.inject(workerRoute)).statusCode).toBe(403);
      expect((await ax.inject({ url: scaleRoute, method: "PUT" })).statusCode).toBe(403);
    }
    const server = createServer(async (request, response) => {
      const url = request.url ?? "/";
      if (ax && (url === workerRoute || url === scaleRoute)) {
        try {
          const headers = { "x-fixture-access": "manager", "content-type": "application/json" };
          let result;
          if (url === workerRoute) {
            vi.useFakeTimers({ toFake: ["Date"] });
            vi.setSystemTime(new Date(fixtureObservedAt));
            result = await ax.inject({ url, headers });
            expect(result.statusCode).toBe(200);
            expect(result.json().observedAt).toBe(fixtureObservedAt);
            expect(result.body).not.toContain(uid(44));
          } else {
            let payload = "";
            for await (const chunk of request) payload += chunk;
            expect(request.method).toBe("PUT");
            result = await ax.inject({ method: "PUT", url, headers, payload });
            expect(result.statusCode).toBe(202);
            expect(audit.map(({ result }) => result)).toEqual(["requested", "accepted"]);
            for (const { scope } of audit) {
              expect(scope).toMatchObject({ poolUid: uid(1), currentReplicas: 12, targetReplicas: 14, operationId: result.json().operationId });
            }
          }
          expect(result.headers["cache-control"]).toBe("no-store");
          response.writeHead(result.statusCode, { "content-type": "application/json" }).end(result.body);
        } catch (error) {
          resolveReceipt({ error: String(error) });
          response.writeHead(500).end();
        } finally {
          vi.useRealTimers();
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
            scrollTo: frame.startsWith("assignment") ? ".ax-worker-assignment details[open]" : ".ax-worker-panel-head",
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
