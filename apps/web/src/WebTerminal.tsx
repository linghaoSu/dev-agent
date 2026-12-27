import { Terminal } from "@xterm/xterm";
import { useCallback, useEffect, useRef, useState } from "react";

import { bindSessionTerminalSocket, SESSION_TERMINAL_PROTOCOL, sessionTerminalCloseMessage, sessionWebSocketUrl, type TerminalInputOptions, type TerminalStatus } from "./session-terminal.ts";
import { bindTerminalWheel } from "./terminal-wheel.ts";
import { fitSessionTerminal } from "./terminal-size.ts";
import { bindTerminalViewport } from "./terminal-viewport.ts";
import { createPortal } from "react-dom";

type WebTerminalProps = {
  taskId: string;
  connectTarget?: HTMLElement | null;
  oauth?: boolean;
  backend?: "docker" | "ax" | "sandbox";
  resizeOnConnect?: boolean;
  onResizeConfirmed?: () => void;
  onDisconnect?: (event: CloseEvent) => void;
  onReady?: () => void;
  allowReconnect?: boolean;
};

export function WebTerminal(props: WebTerminalProps) {
  // Switching tasks or authentication modes owns a new terminal and connection state.
  return <TaskWebTerminal key={`${props.taskId}:${props.backend ?? "docker"}:${Boolean(props.oauth)}`} {...props} />;
}

export function SessionIdleWarning({ seconds }: { seconds: number }) {
  return <span role="status">
    终端已空闲 15 分钟，继续输入可保持会话。
    <span aria-live="off">{seconds > 0
      ? ` ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")} 后关闭`
      : " 正在确认是否关闭"}</span>
  </span>;
}

const terminalStatusMessage: Record<TerminalStatus, string> = {
  idle: "",
  connecting: "正在建立终端连接…",
  "connecting-slow": "终端连接尚未建立，可点击重新连接。",
  preparing: "连接已建立，等待会话验证与终端就绪…",
  "preparing-slow": "终端准备时间较长，可继续等待或重新连接当前会话。",
  resizing: "正在同步终端尺寸，暂不能输入…",
  ready: "终端已连接，请按屏幕提示操作。",
  error: "连接失败，请确认登录和会话状态后重试。",
  disconnected: "连接已断开。",
};

function TaskWebTerminal({ connectTarget, taskId, oauth = false, backend, resizeOnConnect = false, onResizeConfirmed, onDisconnect, onReady, allowReconnect = true }: WebTerminalProps) {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const inputRef = useRef<((input: string, options?: TerminalInputOptions) => void) | null>(null);
  const [token, setToken] = useState("");
  const [activeSocket, setActiveSocket] = useState<WebSocket | null>(null);
  const [status, setStatus] = useState<TerminalStatus>("idle");
  const [closeMessage, setCloseMessage] = useState("");
  const [idleDeadline, setIdleDeadline] = useState<number | null>(null);
  const [idleSeconds, setIdleSeconds] = useState(0);
  const [offerFixedReconnect, setOfferFixedReconnect] = useState(false);
  const [resizeSupported, setResizeSupported] = useState(false);
  const resizeSupportedRef = useRef(false);
  const fitRef = useRef<(() => void) | null>(null);
  const focusPromptRef = useRef<((returnToLive: boolean) => void) | undefined>(undefined);
  const preferResize = oauth && (backend !== "ax" || resizeOnConnect);
  // Detail polling can pick up a later resize receipt. It must not reopen a live socket.
  const initialResize = useRef(preferResize);
  const onReadyRef = useRef(onReady);
  useEffect(() => { onReadyRef.current = onReady; }, [onReady]);
  const onDisconnectRef = useRef(onDisconnect);
  useEffect(() => { onDisconnectRef.current = onDisconnect; }, [onDisconnect]);
  const onResizeConfirmedRef = useRef(onResizeConfirmed);
  useEffect(() => { onResizeConfirmedRef.current = onResizeConfirmed; }, [onResizeConfirmed]);
  useEffect(() => {
    if (!mountRef.current) {
      return;
    }

    const terminal = new Terminal({
      ...(backend === "ax" ? { cols: 120, rows: 40 } : {}),
      disableStdin: true,
      cursorBlink: true,
      smoothScrollDuration: 0,
      fastScrollSensitivity: 1,
      fontFamily: "SFMono-Regular, Menlo, Consolas, monospace",
      fontSize: 13,
      lineHeight: 1.35,
      theme: {
        background: "#0f1720",
        foreground: "#d8dee8",
        cursor: "#67d2bd",
      },
    });
    terminal.open(mountRef.current);
    const frame = mountRef.current;
    const fit = () => {
      if (resizeSupportedRef.current) fitSessionTerminal(terminal, frame);
    };
    fitRef.current = fit;
    const observer = new ResizeObserver(fit);
    observer.observe(frame);
    const renderDisposable = terminal.onRender(fit);
    const viewport = backend === "ax" ? bindTerminalViewport(terminal, frame) : undefined;
    focusPromptRef.current = viewport?.focusPrompt;
    const disposeWheel = bindTerminalWheel(terminal, (data) => inputRef.current?.(data, { kind: "wheel" }));
    if (!oauth) terminal.writeln("粘贴会话令牌后点击连接。");
    const dataDisposable = terminal.onData((data) => inputRef.current?.(data));
    terminalRef.current = terminal;

    return () => {
      socketRef.current?.close();
      socketRef.current = null;
      inputRef.current = null;
      fitRef.current = null;
      focusPromptRef.current = undefined;
      observer.disconnect();
      renderDisposable.dispose();
      viewport?.dispose();
      disposeWheel();
      dataDisposable.dispose();
      terminal.dispose();
      terminalRef.current = null;
    };
  }, [backend, oauth, taskId]);

  useEffect(() => {
    return () => { activeSocket?.close(); };
  }, [activeSocket]);

  useEffect(() => {
    if (idleDeadline === null) return;
    const update = () => setIdleSeconds(Math.max(0, Math.ceil((idleDeadline - performance.now()) / 1000)));
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [idleDeadline]);

  const connect = useCallback((requestResize = false) => {
    if (!terminalRef.current) return;
    if (!oauth && !token) {
      terminalRef.current?.writeln("\r\n缺少会话令牌。");
      return;
    }
    socketRef.current?.close();
    setCloseMessage("");
    setIdleDeadline(null);
    setOfferFixedReconnect(false);
    resizeSupportedRef.current = false;
    setResizeSupported(false);
    if (backend === "ax") terminalRef.current.resize(120, 40);
    const terminal = terminalRef.current;
    const socket = new WebSocket(sessionWebSocketUrl(taskId, window.location, oauth ? undefined : token, requestResize), SESSION_TERMINAL_PROTOCOL);
    socketRef.current = socket;
    let firstFocus = true;
    inputRef.current = bindSessionTerminalSocket(socket, terminal, {
      isCurrent: () => socketRef.current === socket,
      onStatus: (next) => {
        setStatus(next);
        if (next === "ready") onReadyRef.current?.();
        if (next === "error" || next === "disconnected") setIdleDeadline(null);
      },
      onIdleWarning: (remaining) => {
        if (remaining !== null) setIdleSeconds(Math.ceil(remaining / 1000));
        setIdleDeadline(remaining === null ? null : performance.now() + remaining);
      },
      focusTerminal: () => {
        const focusPrompt = focusPromptRef.current;
        if (focusPrompt) focusPrompt(firstFocus || !resizeSupportedRef.current);
        else terminal.focus();
        firstFocus = false;
      },
      // Docker servers that predate the subprotocol keep their raw stream; an
      // AX Session server always negotiates v2.
      allowLegacy: backend !== "ax",
      ...(requestResize ? {
        onResizeSupported: (supported: boolean) => {
          resizeSupportedRef.current = supported;
          setResizeSupported(supported);
          if (supported) fitRef.current?.();
          else terminalRef.current?.resize(120, 40);
        },
        onResizeConfirmed: () => onResizeConfirmedRef.current?.(),
      } : {}),
      ...(backend === "ax" && oauth && requestResize ? { onPreparationFailure: () => setOfferFixedReconnect(true) } : {}),
      onClose: (event) => {
        socketRef.current = null;
        inputRef.current = null;
        resizeSupportedRef.current = false;
        setResizeSupported(false);
        if (backend === "ax") terminalRef.current?.resize(120, 40);
        setActiveSocket(null);
        const message = sessionTerminalCloseMessage(event);
        setCloseMessage(message);
        onDisconnectRef.current?.(event);
        terminalRef.current?.writeln(`\r\n${message}`);
      },
    });
    setActiveSocket(socket);
  }, [backend, oauth, taskId, token]);

  useEffect(() => {
    if (oauth) connect(initialResize.current);
  }, [connect, oauth]);

  const connectButton = (
    <button className={connectTarget && oauth ? "text-button" : undefined} onClick={() => connect(preferResize)} type="button">
      {activeSocket || status === "disconnected" ? "重新连接" : "连接"}
    </button>
  );
  const fixed = backend === "ax" && !resizeSupported;
  return (
    <div className="webtty">
      <div className="terminal-toolbar">
        {oauth ? <span>使用当前 GitLab 登录连接</span> : <input
          value={token}
          onChange={(event) => setToken(event.target.value)}
          placeholder="来自 /session open 的会话令牌"
          aria-label="会话令牌"
        />}
        {allowReconnect && (connectTarget && oauth ? createPortal(connectButton, connectTarget) : connectButton)}
        {allowReconnect && fixed && oauth && status === "ready" ? (
          <button onClick={() => connect(true)} type="button">尝试同步尺寸</button>
        ) : null}
        {allowReconnect && offerFixedReconnect ? (
          <button onClick={() => connect(false)} type="button">以固定尺寸重连</button>
        ) : null}
        {/* A toolbar reflow resizes the PTY and can make the TUI query xterm.
            Its automatic replies would be indistinguishable from user input. */}
        <div className="terminal-connection-status">
          {idleDeadline !== null ? <SessionIdleWarning seconds={idleSeconds} /> : (
            <span role="status">
              {closeMessage || (fixed && status === "ready" ? "固定尺寸终端已连接，请按屏幕提示操作。" : terminalStatusMessage[status])}
            </span>
          )}
        </div>
      </div>
      <div
        className={fixed ? "terminal-frame terminal-frame-fixed" : resizeSupported ? "terminal-frame terminal-frame-resizable" : "terminal-frame"}
        ref={mountRef}
        tabIndex={fixed ? 0 : undefined}
        role={fixed ? "region" : undefined}
        aria-label={fixed ? "固定尺寸终端，可滚动查看" : undefined}
      />
    </div>
  );
}
