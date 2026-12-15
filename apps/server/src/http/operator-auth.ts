import { hashToken } from "../session.ts";
import { escapeHtml } from "./html.ts";
import { timingSafeEqual } from "node:crypto";
import { createRequire } from "node:module";
import type { AppConfig } from "../config.ts";
import type { SessionStore } from "../store.ts";
import type { FastifyRequest } from "fastify";

export const require = createRequire(import.meta.url);

export const XTERM_JS_PATH = require.resolve("@xterm/xterm/lib/xterm.js");

export const XTERM_CSS_PATH = require.resolve("@xterm/xterm/css/xterm.css");

export function requiresSameOriginCookieAuth(request: FastifyRequest): boolean {
  return (request as FastifyRequest & { ws?: boolean }).ws ||
    (request.method !== "GET" && request.method !== "HEAD" && request.method !== "OPTIONS");
}

export function hasSameOrigin(request: FastifyRequest, config: AppConfig): boolean {
  const origin = headerValue(request.headers.origin);
  if (!origin) {
    return false;
  }
  return origin === requestOrigin(request) || origin === publicBaseOrigin(config);
}

export function requestOrigin(request: FastifyRequest): string {
  const protocol = isSecureRequest(request) ? "https" : "http";
  const host = headerValue(request.headers["x-forwarded-host"]) ?? headerValue(request.headers.host) ?? "";
  return `${protocol}://${host}`;
}

function isSecureRequest(request: FastifyRequest): boolean {
  return request.protocol === "https" || headerValue(request.headers["x-forwarded-proto"]) === "https";
}

export function publicBaseOrigin(config: AppConfig): string | undefined {
  try {
    return new URL(config.publicBaseUrl).origin;
  } catch {
    return undefined;
  }
}

export function headerValue(value: string | string[] | undefined): string | undefined {
  const candidate = Array.isArray(value) ? value[0] : value;
  return candidate?.trim() || undefined;
}

export function tokensEqual(actual: string, expected: string): boolean {
  const actualBuffer = Buffer.from(actual);
  const expectedBuffer = Buffer.from(expected);
  return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer);
}

export interface TerminalLinkError {
  statusCode: number;
  title: string;
  message: string;
}

export async function validateTerminalSessionLink(
  store: SessionStore,
  taskId: string,
  token: string,
): Promise<TerminalLinkError | undefined> {
  if (!token) {
    return {
      statusCode: 400,
      title: "Session token required",
      message: "This terminal link is missing its session token. Open a fresh session link from the latest GitLab comment.",
    };
  }
  const session = await store.getSession(taskId);
  if (!session) {
    return {
      statusCode: 404,
      title: "Session is no longer active",
      message: "No active terminal session exists for this task. Open a new session from GitLab or the operator dashboard.",
    };
  }
  if (session.status !== "OPEN") {
    return {
      statusCode: 410,
      title: "Session is no longer active",
      message: "This terminal session has been closed. Open a new session if you still need interactive access.",
    };
  }
  if (new Date(session.expiresAt).getTime() < Date.now()) {
    return {
      statusCode: 410,
      title: "Session token expired",
      message: "This terminal session token has expired. Open a new session link from the latest GitLab comment.",
    };
  }
  if (!session.attachTokenHash || !tokensEqual(hashToken(token), session.attachTokenHash)) {
    return {
      statusCode: 401,
      title: "Session token invalid",
      message: "This terminal link has an invalid session token. Use the exact link generated for this session.",
    };
  }
  return undefined;
}

export function renderTerminalPage(taskId: string, token: string, geometry: { cols: number; rows: number } = { cols: 120, rows: 40 }): string {
  const sessionQuery = new URLSearchParams({ token });
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>CI Agent Terminal</title>
    <link rel="stylesheet" href="/api/assets/xterm.css" />
    <style>
      * { box-sizing: border-box; }
      html, body { width: 100%; height: 100%; }
      body { margin: 0; display: grid; grid-template-rows: auto minmax(0, 1fr); overflow: hidden; font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #d8dee8; background: #0f1720; }
      header { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-width: 0; padding: 10px 14px; border-bottom: 1px solid #263241; background: #111923; }
      h1 { margin: 0; color: #eff6fb; font-size: 14px; letter-spacing: 0; }
      header > div { display: flex; align-items: center; gap: 12px; font-size: 12px; }
      #status, #idle-warning { color: #67d2bd; }
      #terminal { min-width: 0; min-height: 0; padding: 12px; overflow: auto; background: #0f1720; }
      #terminal .xterm { width: max-content; }
      #terminal .xterm-viewport { background: transparent; }
    </style>
  </head>
  <body>
    <header>
      <h1>Task ${escapeHtml(taskId)} Terminal</h1>
      <div>
        <span id="idle-warning" role="status" hidden>
          终端已空闲 15 分钟，继续输入可保持会话。
          <span id="idle-countdown" aria-live="off"></span>
        </span>
        <span id="status">connecting</span>
      </div>
    </header>
    <main id="terminal" aria-label="Interactive terminal"></main>
    <script src="/api/assets/xterm.js"></script>
    <script>
      const terminalElement = document.getElementById("terminal");
      const status = document.getElementById("status");
      const idleWarning = document.getElementById("idle-warning");
      const countdown = document.getElementById("idle-countdown");
      let idleGeneration;
      let idleSequence = 0;
      let idleTimer;
      function clearIdleWarning() {
        if (idleTimer !== undefined) clearInterval(idleTimer);
        idleTimer = undefined;
        idleWarning.hidden = true;
        countdown.textContent = "";
      }
      function showIdleWarning(warning) {
        if (!warning || typeof warning.generation !== "string" ||
            !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(warning.generation) ||
            (idleGeneration !== undefined && warning.generation !== idleGeneration) ||
            !Number.isSafeInteger(warning.sequence) || warning.sequence <= idleSequence ||
            !Number.isSafeInteger(warning.now) || warning.now < 0 ||
            (warning.closeAt !== null && (!Number.isSafeInteger(warning.closeAt) || warning.closeAt <= 0))) return;
        idleGeneration = warning.generation;
        idleSequence = warning.sequence;
        clearIdleWarning();
        if (warning.closeAt === null) return;
        const deadline = performance.now() + Math.max(0, warning.closeAt - warning.now);
        const tick = () => {
          const seconds = Math.max(0, Math.ceil((deadline - performance.now()) / 1000));
          countdown.textContent = seconds > 0
            ? Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0") + " 后关闭"
            : "正在确认是否关闭";
          if (seconds === 0 && idleTimer !== undefined) {
            clearInterval(idleTimer);
            idleTimer = undefined;
          }
        };
        idleWarning.hidden = false;
        if (deadline > performance.now()) idleTimer = setInterval(tick, 1000);
        tick();
      }
      const TerminalCtor = window.Terminal;
      if (!TerminalCtor) {
        status.textContent = "xterm failed to load";
        throw new Error("xterm failed to load");
      }
      // The standalone terminal observes the remote size without requesting resize.
      const fixedSize = ${JSON.stringify(geometry)};
      const terminal = new TerminalCtor({
        ...fixedSize,
        cursorBlink: true,
        fontFamily: "SFMono-Regular, Menlo, Consolas, monospace",
        fontSize: 13,
        lineHeight: 1.35,
        scrollback: 5000,
        theme: {
          background: "#0f1720",
          foreground: "#d8dee8",
          cursor: "#67d2bd",
          selectionBackground: "#29526a"
        }
      });
      terminal.open(terminalElement);
      const screen = terminal.element?.querySelector(".xterm-screen");
      function cursorScroll() {
        const buffer = terminal.buffer.active;
        if (buffer.viewportY !== buffer.baseY || !screen) return;
        const cell = screen.getBoundingClientRect();
        const frame = terminalElement.getBoundingClientRect();
        const width = cell.width / terminal.cols;
        const height = cell.height / terminal.rows;
        if (!(width > 0 && height > 0)) return;
        function scrollDelta(start, size, min, max) {
          if (start < min) return start - min;
          return Math.max(0, start + size - max);
        }
        const left = frame.left + terminalElement.clientLeft;
        const top = frame.top + terminalElement.clientTop;
        const cursorX = Math.min(buffer.cursorX, terminal.cols - 1);
        return {
          x: scrollDelta(cell.left + cursorX * width, width, left, left + terminalElement.clientWidth),
          y: scrollDelta(cell.top + buffer.cursorY * height, height, top, top + terminalElement.clientHeight)
        };
      }
      let followingCursor = true;
      let scrollLeft = terminalElement.scrollLeft;
      let scrollTop = terminalElement.scrollTop;
      function rememberScroll() {
        scrollLeft = terminalElement.scrollLeft;
        scrollTop = terminalElement.scrollTop;
      }
      function trackUserScroll() {
        // A growing viewport can clamp our saved position without a user's intervention.
        const expectedLeft = Math.min(scrollLeft, Math.max(0, terminalElement.scrollWidth - terminalElement.clientWidth));
        const expectedTop = Math.min(scrollTop, Math.max(0, terminalElement.scrollHeight - terminalElement.clientHeight));
        const moved = Math.abs(terminalElement.scrollLeft - expectedLeft) >= 1 ||
          Math.abs(terminalElement.scrollTop - expectedTop) >= 1;
        rememberScroll();
        if (moved) {
          const offset = cursorScroll();
          followingCursor = Boolean(offset && Math.abs(offset.x) < 1 && Math.abs(offset.y) < 1);
        }
      }
      function revealCursor() {
        trackUserScroll();
        if (!followingCursor) return;
        const offset = cursorScroll();
        if (!offset) return;
        terminalElement.scrollLeft += offset.x;
        terminalElement.scrollTop += offset.y;
        rememberScroll();
      }
      const followCursor = () => window.requestAnimationFrame(revealCursor);
      const resumeFollowing = () => {
        followingCursor = true;
        rememberScroll();
        followCursor();
      };
      terminalElement.addEventListener("scroll", trackUserScroll);
      terminal.onKey(resumeFollowing);
      terminalElement.addEventListener("input", resumeFollowing);
      terminalElement.addEventListener("paste", resumeFollowing, true);
      terminal.onCursorMove(followCursor);
      const resizeObserver = new ResizeObserver(followCursor);
      resizeObserver.observe(terminalElement);
      if (screen) resizeObserver.observe(screen);
      terminalElement.addEventListener("click", () => terminal.focus());
      terminal.focus();
      terminal.writeln("Connecting to CI Agent session...");
      const protocol = location.protocol === "https:" ? "wss" : "ws";
      const socket = new WebSocket(
        protocol + "://" + location.host + "/api/tasks/${encodeURIComponent(taskId)}/session?${sessionQuery.toString()}",
        "ci-agent-terminal.v2"
      );
      let ready = false;
      terminal.options.disableStdin = true;
      terminal.onData((data) => {
        if (ready && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "input", data }));
      });
      socket.addEventListener("open", () => {
        status.textContent = "preparing";
        terminal.writeln("Connection established. Preparing the session...");
      });
      socket.addEventListener("message", (event) => {
        const packet = JSON.parse(event.data);
        if (packet.type === "ready") {
          if (packet.size) terminal.resize(packet.size.cols, packet.size.rows);
          ready = true;
          terminal.options.disableStdin = false;
          status.textContent = "ready";
          terminal.focus();
        } else if (packet.type === "data") {
          if (packet.idleWarning === undefined) terminal.write(packet.data, followCursor);
          else if (ready) showIdleWarning(packet.idleWarning);
        }
      });
      socket.addEventListener("error", () => {
        ready = false;
        clearIdleWarning();
        status.textContent = "error";
        terminal.write("\\r\\nConnection failed.\\r\\n");
      });
      socket.addEventListener("close", (event) => {
        ready = false;
        clearIdleWarning();
        status.textContent = "closed";
        terminal.options.disableStdin = true;
        let proxyProvider;
        if (event.code === 4409 && event.reason === "custom_gateway_token_issue_failed") proxyProvider = "自定义网关的";
        if (event.code === 4409 && event.reason === "copilot_token_issue_failed") proxyProvider = "Copilot ";
        const message = proxyProvider
          ? proxyProvider + "代理令牌签发失败。请稍后开启新会话，或在 MR 中重新执行 /session open。"
          : event.code === 4410 && event.reason === "agent_executable_unavailable"
            ? "Runner 镜像找不到所选 Agent 的可执行文件。请联系管理员配置对应的 Agent，然后开启新会话。"
            : event.code === 1011 && event.reason === "Session attach failed" && !ready
              ? "终端未能启动。请在任务详情的运行过程查看启动日志和会话状态。"
              : "Disconnected (" + event.code + ").";
        terminal.write("\\r\\n" + message + "\\r\\n");
      });
    </script>
  </body>
</html>`;
}

export function renderTerminalLinkErrorPage(title: string, message: string): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(title)}</title>
    <style>
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #d8dee8; background: #0f1720; }
      main { width: min(520px, calc(100vw - 32px)); }
      h1 { margin: 0 0 14px; color: #eff6fb; font-size: 18px; letter-spacing: 0; }
      p { margin: 0; color: #9fb0c3; font-size: 13px; line-height: 1.5; }
    </style>
  </head>
  <body>
    <main>
      <h1>${escapeHtml(title)}</h1>
      <p>${escapeHtml(message)}</p>
    </main>
  </body>
</html>`;
}
