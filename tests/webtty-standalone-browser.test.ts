import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";

import { describe, expect, it } from "vitest";
// @ts-expect-error ws is used directly in the integration harnesses.
import { WebSocketServer } from "ws";
import { renderTerminalPage, XTERM_CSS_PATH, XTERM_JS_PATH } from "../apps/server/src/http/operator-auth.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { SessionManager } from "../apps/server/src/session.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { Task } from "../packages/shared/src/index.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";

const browser = process.env.WEBTTY_TEST_CHROMIUM;
const MATRIX = [
  [1280, 600, 1, 120, 40, "raw-ax"],
  [1280, 720, 1, 120, 40, "raw-ax"],
  [1300, 720, 1, 120, 40, "fixed"], [1915, 1050, 1, 120, 40, "fixed"],
  [1300, 720, 1.25, 120, 40, "fixed"], [1915, 1050, 1.25, 120, 40, "fixed"],
  [1300, 720, 1, 80, 24, "fixed"],
] as const;
const FIXTURE_SCRIPT = String.raw`
  function onInitialOutput(event) {
    if (JSON.parse(event.data).type !== "data") return;
    socket.removeEventListener("message", onInitialOutput);
    const subscription = terminal.onWriteParsed(() => {
      subscription.dispose();
      checkTerminal().catch(error => report({ error: error.message }));
    });
  }
  socket.addEventListener("message", onInitialOutput);
  const paint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const report = result => fetch("/result", { method: "POST", body: JSON.stringify(result) });
  async function verifyIdleWarning() {
    const warning = document.getElementById("idle-warning");
    const countdown = document.getElementById("idle-countdown");
    async function deliver(path) {
      const received = new Promise(resolve => socket.addEventListener("message", resolve, { once: true }));
      await fetch(path, { method: "POST" });
      await received;
      await paint();
    }
    const initiallyHidden = warning.hidden;
    await deliver("/idle-warning");
    const visible = !warning.hidden && warning.getAttribute("role") === "status" &&
      getComputedStyle(warning).display !== "none" && /后关闭/.test(countdown.textContent);
    await deliver("/idle-reset");
    return initiallyHidden && visible && warning.hidden && countdown.textContent === "";
  }
  async function remoteWrite(path) {
    const parsed = new Promise(resolve => {
      socket.addEventListener("message", () => {
        const subscription = terminal.onWriteParsed(() => {
          subscription.dispose();
          resolve();
        });
      }, { once: true });
    });
    await fetch(path, { method: "POST" });
    await parsed;
    await paint();
  }
  async function checkTerminal() {
    await paint();
    const initialHeight = innerHeight;
    function cursorPosition() {
      const buffer = terminal.buffer.active;
      const screen = terminal.element.querySelector(".xterm-screen").getBoundingClientRect();
      const frame = terminalElement.getBoundingClientRect();
      const x = screen.left + Math.min(buffer.cursorX, terminal.cols - 1) * screen.width / terminal.cols;
      const y = screen.top + buffer.cursorY * screen.height / terminal.rows;
      return {
        x, y, right: x + screen.width / terminal.cols, bottom: y + screen.height / terminal.rows,
        viewLeft: frame.left, viewTop: frame.top, viewRight: frame.left + terminalElement.clientWidth,
        viewBottom: frame.top + terminalElement.clientHeight,
      };
    }
    function cursorVisible() {
      const { x, y, right, bottom, viewLeft, viewTop, viewRight, viewBottom } = cursorPosition();
      return x >= viewLeft - 1 && y >= viewTop - 1 && right <= viewRight + 1 && bottom <= viewBottom + 1;
    }
    const buffer = terminal.buffer.active;
    const queued = buffer.getLine(buffer.baseY + buffer.cursorY).translateToString().includes("Queued:");
    // xterm renders after parsing, so give the browser time to measure and reveal the first prompt.
    const firstPromptDeadline = performance.now() + 1_000;
    while (!cursorVisible() && performance.now() < firstPromptDeadline) await paint();
    const initialCursor = cursorVisible();
    const initialPosition = cursorPosition();
    const answerVisible = () => {
      const outer = terminalElement.getBoundingClientRect();
      const inner = terminal.element.querySelector(".xterm-viewport").getBoundingClientRect();
      const rows = [...terminal.element.querySelectorAll(".xterm-rows > div")];
      return ["113 minus 46", "Answer: 67"].every(text => rows.some(row => {
        const bounds = row.getBoundingClientRect();
        return row.textContent.includes(text) && bounds.top >= Math.max(inner.top, outer.top) - 1 &&
          bounds.bottom <= Math.min(inner.bottom, outer.top + terminalElement.clientHeight) + 1;
      }));
    };
    const rawAnswerInitiallyVisible = !rawAxFixture || answerVisible();
    if (rawAxFixture && initialHeight > 600) {
      window.frameElement.height = "600";
      await paint();
    }
    const rawAnswerAfterResize = !rawAxFixture || (innerHeight === 600 && cursorVisible() && answerVisible());
    terminalElement.style.height = Math.floor(terminalElement.clientHeight * 0.65) + "px";
    terminalElement.style.width = "360px";
    await paint();
    const resizedCursor = cursorVisible();
    const scrolledHorizontally = terminalElement.scrollWidth > terminalElement.clientWidth &&
      terminalElement.scrollLeft > 0;
    terminalElement.scrollLeft = 0;
    terminalElement.scrollTop = 0;
    await paint();
    await remoteWrite("/repaint");
    const preservedAfterRepaint = terminalElement.scrollLeft === 0 && terminalElement.scrollTop === 0 && !cursorVisible();
    await remoteWrite("/cursor-query");
    const preservedAfterHorizontalQuery = terminalElement.scrollLeft === 0 && terminalElement.scrollTop === 0 && !cursorVisible();

    terminal.textarea.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true,
    }));
    await paint();
    const restoredAfterKeyboard = terminalElement.scrollLeft > 0 && terminalElement.scrollTop > 0 && cursorVisible();

    terminal.scrollLines(-10);
    const historyY = buffer.viewportY;
    const { scrollTop, scrollLeft } = terminalElement;
    const historyPreserved = () => historyY < buffer.baseY && buffer.viewportY === historyY &&
      terminalElement.scrollTop === scrollTop && terminalElement.scrollLeft === scrollLeft;
    terminalElement.style.height = Math.floor(terminalElement.clientHeight * 0.8) + "px";
    await new Promise(resolve => terminal.write("\r\nmore output", resolve));
    await paint();
    const preservedHistory = historyPreserved();
    await remoteWrite("/cursor-query");
    const preservedHistoryAfterQuery = historyPreserved();
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "fixture input\n");
    terminal.textarea.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    await paint();
    await report({ scale: devicePixelRatio, width: innerWidth, height: initialHeight, rawAnswerInitiallyVisible, rawAnswerAfterResize,
      cols: terminal.cols, rows: terminal.rows, queued, initialCursor, initialPosition, resizedCursor, scrolledHorizontally, preservedHistory, preservedHistoryAfterQuery,
      preservedAfterRepaint, preservedAfterHorizontalQuery, restoredAfterKeyboard,
      restoredCursor: buffer.viewportY === buffer.baseY && cursorVisible(),
      idleWarningVisibleAndCleared: idleWarningFixture ? await verifyIdleWarning() : undefined });
  }
`;

describe.skipIf(!browser)("standalone WebTTY in Chromium", () => {
  it.each(MATRIX)("keeps the cursor and history at %sx%s scale %s with a %sx%s PTY (%s)", async (width, height, scale, cols, rows, kind) => {
    const [js, css] = await Promise.all([readFile(XTERM_JS_PATH), readFile(XTERM_CSS_PATH)]);
    const rawAx = kind === "raw-ax";
    const exactViewport = rawAx;
    const verifyIdle = kind === "fixed" && width === 1300 && height === 720 && scale === 1 && cols === 120 && rows === 40;
    const manager = new SessionManager(new InMemoryStore(), { runnerBackend: "ax" } as AppConfig, {} as DockerAgentRunner);
    const geometry = rawAx ? await manager.webTerminalGeometry({ id: "browser-fixture" } as Task, 1)
      : cols === 120 && rows === 40 ? undefined : { cols, rows };
    const html = renderTerminalPage("browser-fixture", "", geometry).replace("</body>",
      `<script>const rawAxFixture = ${rawAx};const idleWarningFixture = ${verifyIdle};${FIXTURE_SCRIPT}</script></body>`);
    let connected = false;
    let reported = false;
    let inputCount = 0;
    let readResult!: (body: Record<string, unknown>) => void;
    let readInput!: (messages: string[]) => void;
    const result = new Promise<Record<string, unknown>>(resolve => { readResult = resolve; });
    const input = new Promise<string[]>(resolve => { readInput = resolve; });
    const server = createServer((req, res) => {
      if (req.url === "/result") {
        let body = "";
        req.setEncoding("utf8").on("data", chunk => { body += chunk; }).on("end", () => {
          res.end();
          reported = true;
          try { readResult(JSON.parse(body)); } catch { readResult({ error: "invalid fixture result" }); }
        });
      } else if (req.url === "/cursor-query" || req.url === "/repaint") {
        const message = req.url === "/cursor-query" ? "\u001b[6n" : "\u001b[0m";
        for (const socket of sockets.clients) socket.send(JSON.stringify({ type: "data", data: message }));
        res.writeHead(204).end();
      } else if (verifyIdle && (req.url === "/idle-warning" || req.url === "/idle-reset")) {
        const resetting = req.url === "/idle-reset";
        const now = Date.now();
        for (const socket of sockets.clients) socket.send(JSON.stringify({ type: "data", data: "fixture warning",
          idleWarning: { generation: "dc4e9d58-4ade-439e-84df-001360da7a90", sequence: resetting ? 2 : 1,
            now, closeAt: resetting ? null : now + 300_000 } }));
        res.writeHead(204).end();
      } else if (req.url === "/viewport-fixture") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(
          `<!doctype html><body style="margin:0"><iframe title="Terminal fixture" src="/" width="${width}" height="${height}" style="border:0"></iframe>`,
        );
      } else if (req.url === "/api/assets/xterm.js") {
        res.writeHead(200, { "Content-Type": "text/javascript" }).end(js);
      } else if (req.url === "/api/assets/xterm.css") {
        res.writeHead(200, { "Content-Type": "text/css" }).end(css);
      } else {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html);
      }
    });
    const sockets = new WebSocketServer({ server, path: "/api/tasks/browser-fixture/session" });
    sockets.on("connection", (socket: { on(event: string, cb: (data: Buffer) => void): void; send(data: string): void }) => {
      connected = true;
      const messages: string[] = [];
      socket.on("message", data => {
        messages.push(JSON.parse(data.toString()).data);
        inputCount = messages.length;
        if (messages.length === 4) readInput(messages);
      });
      socket.send(JSON.stringify({ type: "ready" }));
      const display = Array.from({ length: 70 }, (_, index) => `prior line ${index}\r\n`).join("") +
        (rawAx ? "\u001b[32;1H113 minus 46\u001b[35;1HAnswer: 67" : "") +
        `\u001b[${rows};${cols - 24}HQueued: fixture response`;
      socket.send(JSON.stringify({ type: "data", data: display }));
    });

    const profile = await mkdtemp(path.join(os.tmpdir(), "webtty-chromium-"));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No fixture socket");
    const windowSize = exactViewport ? "1360,1000" : `${width},${height}`;
    const fixturePath = exactViewport ? "/viewport-fixture" : "/";
    const child = spawn(browser!, ["--headless", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
      "--no-first-run", `--window-size=${windowSize}`, `--force-device-scale-factor=${scale}`,
      `--user-data-dir=${profile}`, `http://127.0.0.1:${address.port}${fixturePath}`], { stdio: "ignore" });
    const browserClosed = once(child, "close");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const [observed, messages] = await Promise.race([
        Promise.all([result, input]),
        browserClosed.then(([code]) => { throw new Error(`Chromium exited early (${code})`); }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`No browser terminal receipt (connected=${connected}, reported=${reported}, inputs=${inputCount})`)), 30_000);
        }),
      ]);
      console.log("Standalone WebTTY browser receipt", observed);
      expect(observed).toMatchObject({ scale, cols, rows, queued: true, initialCursor: true,
        resizedCursor: true, scrolledHorizontally: true, preservedHistory: true, preservedHistoryAfterQuery: true,
        preservedAfterRepaint: true, preservedAfterHorizontalQuery: true, restoredAfterKeyboard: true, restoredCursor: true,
        rawAnswerInitiallyVisible: true, rawAnswerAfterResize: true });
      if (verifyIdle) expect(observed.idleWarningVisibleAndCleared).toBe(true);
      if (exactViewport) {
        expect(observed.width).toBe(width);
        expect(observed.height).toBe(height);
      } else {
        // Headless Chromium reserves some window height for browser controls.
        expect(observed.width).toBeGreaterThanOrEqual(width - 4);
        expect(observed.width).toBeLessThanOrEqual(width + 4);
        expect(observed.height).toBeGreaterThanOrEqual(height * 0.7);
        expect(observed.height).toBeLessThanOrEqual(height + 4);
      }
      expect(messages).toEqual([`\u001b[${rows};${cols}R`, "\r", `\u001b[${rows};12R`, "fixture input\r"]);
    } finally {
      clearTimeout(timer);
      child.kill();
      await browserClosed.catch(() => {});
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 35_000);
});
