import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { captureConsoleVisual, consoleVisualChromeArgs } from "./helpers/console-visual-capture.ts";

const require = createRequire(import.meta.url);
const esbuild = createRequire(require.resolve("../apps/web/node_modules/vite/package.json"))("esbuild") as {
  build(options: Record<string, unknown>): Promise<{ outputFiles: Array<{ text: string }> }>;
};
const browser = process.env.WEBTTY_TEST_CHROMIUM;

const fixture = String.raw`
  import { createRoot } from "react-dom/client";
  import { TaskDetail } from "./src/components/TaskDetail.tsx";
  const panel = document.querySelector("#fixture");
  const task = {
    id: "synthetic-task", agent: "codex", status: "COMPLETED", trigger: "MR_ASSIGNED_REVIEW",
    createdAt: "2026-12-03T00:00:00Z",
    mergeRequest: { iid: 205, title: "修复表格的列宽抖动", sourceBranch: "feature", targetBranch: "main" },
    project: { id: 1, path: "project", pathWithNamespace: "fixture/project" },
    promptComposition: { promptHash: "fixture-prompt-hash",
      routedSkill: { role: "review", skill: "fixture-review:team-guidance", outcome: "used" },
      blocks: ["task-statement", "project-prompt", "routed-skill", "project-profile", "merge-request-context"].map(id => ({ id, hash: "synthetic-hash" })),
    },
  };
  createRoot(panel).render(<TaskDetail selectedTask={task} logs={[]} loading={false} rerunInProgress={false}
    detail={{ task, logs: [], skills: [], promptBlocksAvailable: [0, 1, 2, 3, 4] }}
    onCancelTask={() => {}} onRerunTask={() => {}} />);
  async function waitFor(check) {
    const deadline = performance.now() + 5_000;
    while (!check()) {
      if (performance.now() > deadline) throw new Error("The provenance fixture did not render");
      await new Promise(resolve => requestAnimationFrame(resolve));
    }
  }
  async function run() {
    await waitFor(() => document.querySelector("#task-detail-tab-provenance"));
    document.querySelector("#task-detail-tab-provenance").click();
    await waitFor(() => document.querySelector(".prompt-composition"));
    const open = [...document.querySelectorAll(".prompt-block.openable")][1];
    open.click();
    await waitFor(() => document.querySelector(".prompt-block-content")?.textContent.includes("优先使用项目术语。"));
    const sources = [...document.querySelectorAll(".prompt-block-source")].map(node => node.textContent.trim());
    const receipts = [];
    for (const [label, width] of [["desktop", 720], ["narrow", 390]]) {
      panel.style.width = width + "px";
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const title = document.querySelector(".prompt-composition-head h3").getBoundingClientRect();
      const button = document.querySelector("[data-testid=prompt-full-text]").getBoundingClientRect();
      const spacing = document.querySelector(".prompt-block-content").getBoundingClientRect().top - open.getBoundingClientRect().bottom;
      const columns = new Set([...document.querySelectorAll(".prompt-block-source")].map(node => node.getBoundingClientRect().left));
      receipts.push({ width: panel.clientWidth, aligned: columns.size === 1, spacing, headerSameRow: title.right < button.left && title.bottom >= button.top });
      const { x, y, width: capturedWidth, height } = document.querySelector(".detail-panel").getBoundingClientRect();
      const response = await fetch("/capture/" + label + ".png", { method: "POST", body: JSON.stringify({ x, y, width: capturedWidth, height }) });
      if (!response.ok) throw new Error(await response.text());
    }
    await fetch("/receipt", { method: "POST", body: JSON.stringify({ sources, receipts }) });
  }
  run().catch(error => fetch("/receipt", { method: "POST", body: JSON.stringify({ error: error.message }) }));
`;

describe.skipIf(!browser)("task prompt provenance in Chromium", () => {
  it("keeps heading and action aligned with each block's source and retained text", async () => {
    const [css, bundle] = await Promise.all([
      readFile("apps/web/src/styles.css"),
      esbuild.build({ bundle: true, write: false, jsx: "automatic", platform: "browser", format: "esm",
        alias: { "@": path.resolve("apps/web/src") },
        stdin: { contents: fixture, loader: "tsx", resolveDir: path.resolve("apps/web") } }),
    ]);
    const profile = await mkdtemp(path.join(os.tmpdir(), "task-provenance-chromium-"));
    const script = bundle.outputFiles[0]!.text;
    let report!: (value: unknown) => void;
    const receipt = new Promise(resolve => { report = resolve; });
    const server = createServer((req, res) => {
      if (req.url === "/console.css") return res.writeHead(200, { "Content-Type": "text/css" }).end(css);
      if (req.url === "/fixture.js") return res.writeHead(200, { "Content-Type": "text/javascript" }).end(script);
      if (req.url === "/api/tasks/synthetic-task/prompt-blocks/1") {
        return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          ordinal: 1, blockId: "project-prompt", contentHash: "synthetic-hash", content: "优先使用项目术语。\n按变更范围给出结果。",
        }));
      }
      const screenshot = req.url?.match(/^\/capture\/(desktop|narrow)\.png$/)?.[1];
      if (req.method === "POST" && (screenshot || req.url === "/receipt")) {
        let body = "";
        req.setEncoding("utf8").on("data", chunk => { body += chunk; }).on("end", () => {
          if (screenshot) {
            void captureConsoleVisual(profile, origin, "provenance", screenshot + ".png", JSON.parse(body)).then(
              () => res.writeHead(204).end(), error => res.writeHead(500).end(String(error)),
            );
          } else {
            res.end();
            report(JSON.parse(body));
          }
        });
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(`<!doctype html><meta charset="utf-8">
        <link rel="stylesheet" href="/console.css"><style>#fixture { width: 720px; margin: 12px auto; } #fixture .detail-panel { height: 710px; }</style>
        <main id="fixture"></main><script type="module" src="/fixture.js"></script>`);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No fixture socket");
    const origin = `http://127.0.0.1:${address.port}`;
    const chrome = spawn(browser!, ["--headless", "--no-sandbox", "--disable-dev-shm-usage", "--no-first-run",
      "--window-size=1360,1000", ...consoleVisualChromeArgs, `--user-data-dir=${profile}`, origin], { stdio: "ignore" });
    const closed = once(chrome, "close");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([
        receipt, closed.then(() => { throw new Error("Chromium exited before its receipt"); }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("No provenance browser receipt")), 20_000); }),
      ]);
      expect(outcome).toEqual({
        sources: ["任务约定", "项目全局 Prompt", "技能包", "项目画像", "GitLab 上下文"],
        receipts: [720, 390].map(width => ({ width, aligned: true, spacing: 10, headerSameRow: true })),
      });
    } finally {
      clearTimeout(timer);
      chrome.kill();
      await closed.catch(() => {});
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 25_000);
});
