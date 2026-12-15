import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

const browser = process.env.WEBTTY_TEST_CHROMIUM;
const require = createRequire(import.meta.url);
const esbuild = createRequire(require.resolve("../apps/web/node_modules/vite/package.json"))("esbuild") as {
  build(options: Record<string, unknown>): Promise<{ outputFiles: Array<{ text: string }> }>;
};

const fixture = String.raw`
  import { useCallback, useState } from "react";
  import { createRoot } from "react-dom/client";
  import { fetchTaskDetail } from "./src/api.ts";
  import { LogPanel } from "./src/components/LogPanel.tsx";
  import { isTaskDetailStable } from "./src/components/shared.ts";
  import { usePolling } from "./src/hooks.ts";

  const load = () => fetchTaskDetail("synthetic-timeline");
  function Timeline() {
    const [detail, setDetail] = useState(null);
    const [interrupted, setInterrupted] = useState(false);
    const onError = useCallback(() => setInterrupted(true), []);
    usePolling({ enabled: !detail || !isTaskDetailStable(detail.task), intervalMs: 40, load, onData: setDetail, onError });
    return <main data-status={detail?.task.status} data-interrupted={String(interrupted)}>
      <LogPanel embedded isReviewTask task={detail?.task} logs={detail?.logs ?? []} />
    </main>;
  }
  createRoot(document.getElementById("fixture")).render(<Timeline />);
  const rows = selector => [...document.querySelectorAll(".transcript-item" + selector)];
  const content = () => document.querySelector(".transcript-stream")?.textContent ?? "";
  const assert = (value, description) => { if (!value) throw new Error(description); };
  async function until(test, description) {
    const end = performance.now() + 4000;
    while (!test()) {
      if (performance.now() > end) throw new Error(description);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  const stage = phase => fetch("/stage/" + phase, {method: "POST"});
  const button = label => [...document.querySelectorAll("button")].find(value => value.textContent.trim() === label);
  async function checkCommand() {
    const row = rows(".command")[0];
    assert(row.textContent.includes("cat -n /workspace/src/example.ts") && row.textContent.includes("运行中"),
      "running command is missing its arguments, path or status");
    const output = [...row.querySelectorAll("button")].find(value => value.textContent.includes("输出"));
    assert(output, "live command output is unavailable");
    output.click();
    await until(() => row.textContent.includes("one\n  two"), "multiline command output did not accumulate");
  }
  async function run() {
    const running = () => document.querySelector("main")?.dataset.status === "RUNNING";
    if (!location.hash) {
      await until(() => running() && content().includes("Live"), "missing assistant chunk during review");
      await stage(1);
      await until(() => running() && content().includes("Live answer") && rows(".command").length === 1,
        "incremental output missing while review is running");
      await checkCommand();
      location.hash = "resume";
      location.reload();
      return false;
    }
    await until(() => running() && rows(".assistant").length === 1, "running snapshot missing after reload");
    await until(() => content().includes("Live answer") && rows(".command").length === 1, "interleaved live chunks did not merge");
    assert(!content().includes("unknown event") && !content().includes("有失败"), "live chunks were marked as failures");
    await checkCommand();
    await stage(2);
    await until(() => document.querySelector("main").dataset.interrupted === "true", "failed poll was not observed");
    assert(content().includes("Live answer"), "interrupted poll cleared the prior snapshot");
    await stage(3);
    await until(() => content().includes("Verified answer") && content().includes("fixture-model"), "full replay did not restore ordinary and controlled frames");
    assert(rows(".assistant").length === 1 && rows(".command").length === 1 && !content().includes("Live answer"), "replay duplicated or retained partial rows");
    assert(!content().includes("有失败") && rows(".raw").length === 1 && !rows(".raw")[0].querySelector(".bg-danger-fg"), "unknown frame was treated as failure");
    assert(rows(".command")[0].textContent.includes("exit 0"), "missing successful command exit");
    await stage(4);
    await until(() => rows(".command.failed").length === 1 && content().includes("有失败"), "actual command failure was not marked");
    assert(rows(".raw").every(row => !row.querySelector(".bg-danger-fg")), "unrecognized event was marked red");
    await until(() => document.querySelector("main").dataset.status === "COMPLETED", "missing terminal status");
    // Completion of the second turn folds the first. Expand it before counting both turns.
    const folded = () => [...document.querySelectorAll('.transcript-stream button[data-state="closed"]')]
      .find(node => node.textContent.includes("轮次 1"));
    await until(folded, "previous command turn was not folded");
    folded().click();
    await until(() => rows(".assistant").length === 1 && rows(".command").length === 2, "wrong row count after expanding prior turn");
    const failed = rows(".command.failed")[0].textContent;
    assert(failed.includes("ls -l /workspace/unknown") && failed.includes("exit 2") &&
      failed.includes("not found\n  /workspace/unknown"), "failed command or multiline diagnostic missing");
    button("原始日志").click();
    await until(() => document.querySelector(".log-stream")?.textContent.includes("controlled.output.delta"), "raw frame disappeared");
    const raw = document.querySelector(".log-stream").textContent;
    assert(raw.includes("item.started") && raw.includes("fixture.future") && raw.includes("Verified answer"), "original frames were altered");
  }
  run().then(done => done !== false && fetch("/receipt", {method: "POST", body: "passed"}))
    .catch(error => fetch("/receipt", {method: "POST", body: error.message}));
`;

const frame = (value: object, index: number) => ({
  id: String(index), timestamp: new Date(Date.UTC(2026, 11, 11, 0, 0, index)).toISOString(),
  stream: "stdout", message: JSON.stringify(value) + "\n",
});
const events = [
  { type: "thread.started", thread_id: "fixture-thread" },
  { type: "turn.started" },
  { type: "item.started", item: { type: "command_execution", id: "one", command: "cat -n /workspace/src/example.ts", status: "inProgress" } },
  { type: "item.started", item: { type: "agent_message", id: "reply", text: "" } },
  { type: "controlled.output.delta", kind: "assistant", item_id: "reply", text: "Live" },
  { type: "controlled.output.delta", kind: "command", item_id: "one", text: "one\n  " },
  { type: "controlled.output.delta", kind: "assistant", item_id: "reply", text: " answer" },
  { type: "controlled.output.delta", kind: "command", item_id: "one", text: "two" },
  { type: "item.completed", item: { type: "command_execution", id: "one", command: "cat -n /workspace/src/example.ts", status: "completed", exit_code: 0, aggregated_output: "final output" } },
  { type: "item.completed", item: { type: "agent_message", id: "reply", text: "Verified answer" } },
  { type: "session.model", model: "fixture-model" },
  { type: "fixture.future" },
  { type: "turn.completed" },
  { type: "turn.started" },
  { type: "item.completed", item: { type: "command_execution", id: "two", command: "ls -l /workspace/unknown", status: "failed", exit_code: 2, aggregated_output: "not found\n  /workspace/unknown" } },
  { type: "turn.completed" },
].map(frame);

it.skipIf(!browser)("folds controlled output in live task detail polling and after reconnecting in Chromium", async () => {
  const compiled = await esbuild.build({
    bundle: true, write: false, jsx: "automatic", platform: "browser", format: "esm",
    alias: { "@": path.resolve("apps/web/src") }, stdin: { contents: fixture, loader: "tsx", resolveDir: path.resolve("apps/web") },
  });
  let phase = 0;
  let report!: (value: string) => void;
  const received = new Promise<string>(resolve => { report = resolve; });
  const server = createServer((req, res) => {
    if (req.url === "/") {
      res.writeHead(200, { "content-type": "text/html" }).end('<!doctype html><meta charset="utf-8"><div id="fixture"></div><script type="module" src="/fixture.js"></script>');
    } else if (req.url === "/fixture.js") {
      res.writeHead(200, { "content-type": "text/javascript" }).end(compiled.outputFiles[0]!.text);
    } else if (req.url === "/api/tasks/synthetic-timeline") {
      if (phase === 2) res.writeHead(503).end();
      else res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        task: { id: "synthetic-timeline", trigger: "SLASH_REVIEW", status: phase === 4 ? "COMPLETED" : "RUNNING" },
        logs: events.slice(0, [5, 8, 0, 13, 16][phase]) }));
    } else if (req.method === "POST" && req.url?.startsWith("/stage/")) {
      phase = Number(req.url.split("/").at(-1));
      res.writeHead(204).end();
    } else if (req.method === "POST" && req.url === "/receipt") {
      let body = "";
      req.on("data", chunk => { body += String(chunk); });
      req.on("end", () => { res.writeHead(204).end(); report(body); });
    } else {
      res.writeHead(404).end();
    }
  });
  const profile = await mkdtemp(path.join(os.tmpdir(), "task-timeline-chromium-"));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No task timeline fixture socket");
  const child = spawn(browser!, ["--headless", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
    "--no-first-run", `--user-data-dir=${profile}`, `http://127.0.0.1:${address.port}/`], { stdio: "ignore" });
  const browserClosed = once(child, "close");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      received,
      browserClosed.then(() => { throw new Error("Chromium exited before the transcript was checked"); }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("No task timeline receipt")), 25_000); }),
    ]);
    expect(result).toBe("passed");
  } finally {
    clearTimeout(timer);
    child.kill();
    await browserClosed.catch(() => {});
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 30_000);
