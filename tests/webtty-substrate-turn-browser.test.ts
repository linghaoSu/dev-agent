import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error ws is used directly in the integration harnesses.
import { WebSocketServer } from "ws";
import { XTERM_CSS_PATH } from "../apps/server/src/http/operator-auth.ts";
import { SESSION_TERMINAL_PROTOCOL } from "../apps/web/src/session-terminal.ts";

const require = createRequire(import.meta.url);
const esbuild = createRequire(require.resolve("../apps/web/node_modules/vite/package.json"))("esbuild") as {
  build(options: Record<string, unknown>): Promise<{ outputFiles: Array<{ text: string }> }>;
};
const browser = process.env.WEBTTY_TEST_CHROMIUM;

const fixture = String.raw`
  import { createRoot } from "react-dom/client";
  import { TerminalPanel } from "./src/components/TerminalPanel.tsx";
  const root = document.querySelector("#fixture");
  const task = { id: "native-turn-fixture", agent: "codex", status: "COMPLETED", trigger: "SLASH_REVIEW",
    createdAt: "2026-12-13T00:00:00Z", project: { id: 42, pathWithNamespace: "sample/project" },
    mergeRequest: { iid: 8, sourceBranch: "fixture", targetBranch: "main" },
    generation: 1, headSha: "a".repeat(40), payload: { runnerSubstrateReview: true } };
  createRoot(root).render(<TerminalPanel selectedTask={task} frameless showTerminal oauth />);
  const button = label => [...root.querySelectorAll("button")].find(element => element.textContent === label);
  const preview = () => root.querySelector(".terminal-turn-preview");
  const ready = () => root.querySelector(".terminal-toolbar [role=status]")?.textContent.includes("终端已连接");
  const connected = () => ready() && root.querySelector(".xterm-screen")?.getBoundingClientRect().height > 0;
  const paint = () => new Promise(resolve => requestAnimationFrame(resolve));
  async function waitFor(check, description) {
    const deadline = performance.now() + 5_000;
    while (!check()) {
      if (performance.now() >= deadline) throw Error(description);
      await paint();
    }
  }
  const report = value => fetch("/result", { method: "POST", body: JSON.stringify(value) });

  async function verify() {
    const select = "选取轮次用于 MR /ask", confirm = "确认公开使用轮次", copy = "复制 MR 评论";
    await waitFor(connected, "The OAuth terminal did not render its ready first screen");
    const signedInReady = root.textContent.includes("使用当前 GitLab 登录连接") &&
      !root.querySelector('[aria-label="会话令牌"]') && !button(select);
    button("重新连接").click();
    await waitFor(() => connected() && button(select), "The confirmed v2 capability did not reveal turn selection");
    const height = () => root.querySelector(".xterm-screen").clientHeight;
    const tty = root.querySelector(".xterm-helper-textarea");
    await waitFor(() => root.querySelector(".xterm-rows").textContent.includes("focus-mode-ready") &&
      connected() && button(select), "xterm did not parse DECSET 1004");
    tty.focus();
    const before = height();
    button(select).dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    button(select).focus();
    button(select).click();
    await waitFor(preview, "The selected preview was not rendered");
    const previewIsText = [...preview().querySelectorAll("pre")].map(part => part.textContent).join("\n") ===
      "Synthetic input <em>literal</em>\nSynthetic answer" && !preview().querySelector("em");
    const question = root.querySelector('[aria-label="MR /ask 问题"]');
    question.focus();
    await paint();
    await paint();
    if (height() !== before || document.activeElement !== question) throw Error("Preview disturbed terminal geometry or focus");
    root.style.height = "600px";
    await waitFor(() => height() < before && connected(), "No resize after manual height change");
    if (document.activeElement !== question) throw Error("Resize stole question focus");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(question, "Synthetic question");
    question.dispatchEvent(new Event("input", { bubbles: true }));
    const copied = [];
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async text => { copied.push(text); } } });
    let consentPrompt, consent = false;
    window.confirm = message => { consentPrompt = message; return consent; };
    await waitFor(() => button(confirm) && !button(confirm).disabled, "The confirmation button was unavailable");
    button(confirm).click();
    consent = true;
    button(confirm).click();
    const requested = await fetch("/await-confirmation", { signal: AbortSignal.timeout(5_000) });
    if (!requested.ok) throw Error("No actual Substrate confirmation frame");
    const approvalRequired = Boolean(consentPrompt?.includes("发布到 MR")) && !button(copy) && copied.length === 0;
    const released = await fetch("/send-approval", { method: "POST" });
    if (!released.ok) throw Error("Missing a pending Substrate confirmation");
    await waitFor(() => button(copy) && !button(copy).disabled, "The approval did not enable copying in the UI");
    button(copy).click();
    await waitFor(() => copied.length === 1, "The confirmed comment was not copied");
    // User-originated input with the very same bytes must still be sent.
    tty.focus();
    tty.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", code: "ArrowUp", keyCode: 38,
      bubbles: true, cancelable: true }));
    for (const data of ["\x1b[I", "\x1b[O"]) {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", data);
      tty.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    }
    await waitFor(() => root.querySelector(".xterm-rows").textContent.includes("paste-arrived"), "No real paste receipt");
    button("重新连接").click();
    const reconnected = await fetch("/await-reconnect", { signal: AbortSignal.timeout(5_000) });
    if (!reconnected.ok) throw Error("The terminal did not reconnect");
    await waitFor(connected, "The terminal did not return to ready");
    const cleared = !preview() && !button(select) && !button(confirm) && !button(copy);
    await report({ signedInReady, previewIsText, approvalRequired, copied, cleared });
  }
  verify().catch(error => report({ error: error.message }));
`;

it.skipIf(!browser)("requires a confirmed OAuth terminal turn before copying a Substrate MR question in desktop Chromium", async () => {
  const [xtermCss, consoleCss, compiled] = await Promise.all([
    readFile(XTERM_CSS_PATH), readFile("apps/web/src/styles.css"),
    esbuild.build({ bundle: true, write: false, jsx: "automatic", platform: "browser", format: "esm",
      alias: { "@": path.resolve("apps/web/src") },
      stdin: { contents: fixture, loader: "tsx", resolveDir: path.resolve("apps/web") } }),
  ]);
  const previewId = "33000000-0000-4000-8000-000000000003", approvalId = "44000000-0000-4000-8000-000000000004";
  const frames: Array<{ type: string; data?: string }> = [], attachPaths: string[] = [];
  let confirmSocket: { send(data: string): void } | undefined;
  let confirmed!: () => void, reconnected!: () => void, report!: (value: unknown) => void;
  const confirmation = new Promise<void>(resolve => { confirmed = resolve; });
  const reconnect = new Promise<void>(resolve => { reconnected = resolve; });
  const result = new Promise<unknown>(resolve => { report = resolve; });
  const html = '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/console.css"><link rel="stylesheet" href="/xterm.css">' +
    '<div id="fixture" style="height:720px;width:1100px;display:flex;flex-direction:column"></div><script type="module" src="/fixture.js"></script>';
  const server = createServer((req, res) => {
    switch (req.url) {
      case "/console.css": res.writeHead(200, { "content-type": "text/css" }).end(consoleCss); break;
      case "/xterm.css": res.writeHead(200, { "content-type": "text/css" }).end(xtermCss); break;
      case "/fixture.js": res.writeHead(200, { "content-type": "text/javascript" }).end(compiled.outputFiles[0]!.text); break;
      case "/await-confirmation":
        void confirmation.then(() => { if (!res.destroyed) res.writeHead(204).end(); });
        break;
      case "/await-reconnect":
        void reconnect.then(() => { if (!res.destroyed) res.writeHead(204).end(); });
        break;
      case "/send-approval":
        if (!confirmSocket) { res.writeHead(409).end(); break; }
        confirmSocket.send(JSON.stringify({ type: "confirmed-completed-turn", approvalId }));
        res.writeHead(204).end();
        break;
      case "/result": {
        let body = "";
        req.setEncoding("utf8").on("data", chunk => { body += chunk; }).on("end", () => {
          res.end();
          try { report(JSON.parse(body)); } catch { report({ error: "invalid fixture result" }); }
        });
        break;
      }
      default: res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html);
    }
  });
  const sockets = new WebSocketServer({ server, path: "/api/tasks/native-turn-fixture/session" });
  sockets.on("connection", (socket: {
    protocol: string; send(data: string): void; on(event: "message", callback: (data: Buffer) => void): void;
  }, request: { url?: string }) => {
    if (socket.protocol !== SESSION_TERMINAL_PROTOCOL) return;
    attachPaths.push(request.url ?? "");
    const connection = attachPaths.length;
    socket.on("message", data => {
      const frame = JSON.parse(data.toString());
      frames.push(frame);
      if (connection !== 2) return;
      if (frame.type === "resize") {
        socket.send(JSON.stringify({ ...frame, type: "resized" }));
      } else if (frame.type === "input" && frame.data === "\x1b[O") {
        socket.send(JSON.stringify({ type: "data", data: "paste-arrived" }));
      } else if (frame.type === "select-completed-turn") {
        socket.send(JSON.stringify({ type: "completed-turn", turnId: previewId,
          preview: { text: "Synthetic input <em>literal</em>", answer: "Synthetic answer" } }));
      } else if (frame.type === "confirm-completed-turn") {
        confirmSocket = socket;
        confirmed();
      }
    });
    socket.send(JSON.stringify({ type: "ready", resize: connection === 2, selectCompletedTurn: true, confirmCompletedTurn: connection === 2 }));
    socket.send(JSON.stringify({ type: "data", data: connection === 2 ? "\x1b[?1004hfocus-mode-ready" : "Synthetic terminal ready> " }));
    if (connection === 3) reconnected();
  });
  const profile = await mkdtemp(path.join(os.tmpdir(), "substrate-turn-chromium-"));
  await once(server.listen(0, "127.0.0.1"), "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No fixture socket");
  const child = spawn(browser!, ["--headless", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
    "--window-size=1360,1000", "--no-first-run", `--user-data-dir=${profile}`, `http://127.0.0.1:${address.port}/`],
    { stdio: "ignore" });
  const closed = once(child, "close");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const observed = await Promise.race([result,
      closed.then(([code]) => { throw new Error(`Chromium exited early (${code})`); }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error("No Substrate terminal receipt")), 25_000); })]);
    console.log("Desktop Substrate terminal receipt", { observed, frames, attachPaths });
    expect(observed).toEqual({ signedInReady: true, previewIsText: true, approvalRequired: true,
      copied: [`/ask approved-terminal-turn=${approvalId}\nSynthetic question`], cleared: true });
    expect(attachPaths).toHaveLength(3);
    expect(attachPaths.every(route => !new URL(route, "https://console.example.test").searchParams.has("token"))).toBe(true);
    expect(frames.filter(frame => frame.type !== "resize")).toEqual([
      { type: "select-completed-turn" }, { type: "confirm-completed-turn", turnId: previewId },
      { type: "input", data: "\x1b[A" }, { type: "input", data: "\x1b[I" }, { type: "input", data: "\x1b[O" },
    ]);
    const start = frames.findIndex(frame => frame.type === "select-completed-turn");
    const end = frames.findIndex(frame => frame.type === "confirm-completed-turn");
    expect(frames.slice(start + 1, end).map(frame => frame.type)).toEqual(["resize"]);
  } finally {
    clearTimeout(timer);
    child.kill();
    await closed.catch(() => {});
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 35_000);
