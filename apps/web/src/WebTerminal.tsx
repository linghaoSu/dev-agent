import { Terminal } from "@xterm/xterm";
import { useCallback, useEffect, useRef, useState } from "react";

import { bindSessionTerminalSocket, SESSION_TERMINAL_PROTOCOL, sessionTerminalCloseMessage, sessionWebSocketUrl, type CompletedTurnPreview, type TerminalInputOptions, type TerminalStatus } from "./session-terminal.ts";
import { bindTerminalWheel } from "./terminal-wheel.ts";
import { fitSessionTerminal } from "./terminal-size.ts";
import { bindTerminalViewport } from "./terminal-viewport.ts";
import { copyText } from "./lib/clipboard.ts";

type WebTerminalProps = {
  taskId: string;
  oauth?: boolean;
  backend?: "docker" | "ax" | "sandbox";
  resizeOnConnect?: boolean;
  onResizeConfirmed?: () => void;
  onDisconnect?: () => void;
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

const confirmTurnPublication = "允许 MR /ask 使用选中轮次的输入和回答，并将新回答发布到 MR？";

function TaskWebTerminal({ taskId, oauth = false, backend, resizeOnConnect = false, onResizeConfirmed, onDisconnect }: WebTerminalProps) {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const turnCapable = useRef(false);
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
  const [canSelectTurn, setCanSelectTurn] = useState(false);
  const [selectedTurn, setSelectedTurn] = useState<{ id: string; preview?: CompletedTurnPreview }>();
  const pendingTurnApproval = useRef<{ question: string; superseded?: true } | undefined>(undefined);
  const [confirmingTurn, setConfirmingTurn] = useState(false);
  const [approvedDockerTurn, setApprovedDockerTurn] = useState<{ approvalId: string; question: string }>();
  const [question, setQuestion] = useState("");
  const [questionStatus, setQuestionStatus] = useState("");
  const [manualQuestionCommand, setManualQuestionCommand] = useState("");
  const resizeSupportedRef = useRef(false);
  const fitRef = useRef<(() => void) | null>(null);
  const focusPromptRef = useRef<((returnToLive: boolean) => void) | undefined>(undefined);
  const docker = backend === undefined || backend === "docker";
  const preferResize = oauth && (backend !== "ax" || resizeOnConnect);
  // Detail polling can pick up a later resize receipt. It must not reopen a live socket.
  const initialResize = useRef(preferResize);
  const onDisconnectRef = useRef(onDisconnect);
  useEffect(() => { onDisconnectRef.current = onDisconnect; }, [onDisconnect]);
  const onResizeConfirmedRef = useRef(onResizeConfirmed);
  useEffect(() => { onResizeConfirmedRef.current = onResizeConfirmed; }, [onResizeConfirmed]);
  const resetTurnSelection = useCallback(() => {
    pendingTurnApproval.current = undefined;
    setCanSelectTurn(false);
    setSelectedTurn(undefined);
    setConfirmingTurn(false);
    setApprovedDockerTurn(undefined);
    setQuestionStatus("");
    setManualQuestionCommand("");
  }, []);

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
    // Codex enables focus reporting with standalone DECSET 1004. xterm
    // would otherwise emit CSI I/O through onData on toolbar focus changes.
    // Consume this output mode, never filter keyboard, paste or PTY input.
    const focusMode = terminal.parser.registerCsiHandler({ prefix: "?", final: "h" }, params =>
      turnCapable.current && params.length === 1 && params[0] === 1004);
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
      focusMode.dispose();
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
    resetTurnSelection();
    resizeSupportedRef.current = false;
    setResizeSupported(false);
    if (backend === "ax") terminalRef.current.resize(120, 40);
    const terminal = terminalRef.current;
    const socket = new WebSocket(sessionWebSocketUrl(taskId, window.location, oauth ? undefined : token, requestResize), SESSION_TERMINAL_PROTOCOL);
    socketRef.current = socket;
    let firstFocus = true;
    turnCapable.current = false;
    inputRef.current = bindSessionTerminalSocket(socket, terminal, {
      isCurrent: () => socketRef.current === socket,
      onStatus: (next) => {
        setStatus(next);
        if (next === "error" || next === "disconnected") setIdleDeadline(null);
      },
      onIdleWarning: (remaining) => {
        if (remaining !== null) setIdleSeconds(Math.ceil(remaining / 1000));
        setIdleDeadline(remaining === null ? null : performance.now() + remaining);
      },
      focusTerminal: () => {
        if (turnCapable.current && !firstFocus) return;
        const focusPrompt = focusPromptRef.current;
        if (focusPrompt) focusPrompt(firstFocus || !resizeSupportedRef.current);
        else terminal.focus();
        firstFocus = false;
      },
      // Docker servers that predate the subprotocol keep their raw stream; an
      // AX Session server always negotiates v2.
      allowLegacy: backend !== "ax",
      ...(oauth && (backend === "ax" || docker) ? {
        ...(docker ? { onConfirmCompletedTurnSupported: (enabled: boolean) => {
          turnCapable.current = enabled;
          setCanSelectTurn(enabled);
        } } : { onSelectCompletedTurnSupported: setCanSelectTurn }),
        onCompletedTurn: (turnId: string | null, preview?: CompletedTurnPreview) => {
          // Without a turn ID in the acknowledgement, keep a superseded
          // confirmation in flight until its response can be discarded.
          if (pendingTurnApproval.current) pendingTurnApproval.current.superseded = true;
          setApprovedDockerTurn(undefined);
          setManualQuestionCommand("");
          const turn = turnId && (!docker || preview) ? { id: turnId, preview } : undefined;
          setSelectedTurn(turn);
          setQuestionStatus(turn ? "已选中最近完成的轮次。" : "当前没有可选的已完成轮次。");
        },
        ...(docker ? { onConfirmedCompletedTurn: (approvalId: string | null) => {
          const pending = pendingTurnApproval.current;
          if (!pending) return;
          pendingTurnApproval.current = undefined;
          setConfirmingTurn(false);
          if (pending.superseded) return;
          if (!approvalId) {
            setSelectedTurn(undefined);
            setQuestionStatus("轮次未获确认，请重新选取。");
            return;
          }
          setApprovedDockerTurn({ approvalId, question: pending.question });
          setQuestionStatus("轮次已确认，可以复制 MR 评论。");
        } } : {}),
      } : {}),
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
        resetTurnSelection();
        if (backend === "ax") terminalRef.current?.resize(120, 40);
        setActiveSocket(null);
        const message = sessionTerminalCloseMessage(event);
        setCloseMessage(message);
        onDisconnectRef.current?.();
        terminalRef.current?.writeln(`\r\n${message}`);
      },
    });
    setActiveSocket(socket);
  }, [backend, docker, oauth, resetTurnSelection, taskId, token]);

  useEffect(() => {
    if (oauth) connect(initialResize.current);
  }, [connect, oauth]);

  function selectTurn() {
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN || pendingTurnApproval.current) return;
    setManualQuestionCommand("");
    if (docker) {
      setSelectedTurn(undefined);
      setApprovedDockerTurn(undefined);
      setQuestionStatus("");
    }
    socket.send(JSON.stringify({ type: "select-completed-turn" }));
  }

  async function copyQuestion(id: string, text: string) {
    const socket = socketRef.current;
    const command = `/ask approved-terminal-turn=${id}\n${text}`;
    const copied = await copyText(command);
    if (socketRef.current === socket) {
      setManualQuestionCommand(copied ? "" : command);
      setQuestionStatus(copied ? "已复制。将命令粘贴到当前 MR 的评论并发送。" : "请手动复制命令并粘贴到当前 MR 的评论。");
    }
  }

  function confirmOrCopyQuestion() {
    if (!selectedTurn || !question.trim()) return;
    if (!docker) {
      if (window.confirm(confirmTurnPublication)) void copyQuestion(selectedTurn.id, question.trim());
      return;
    }
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN || status !== "ready" || pendingTurnApproval.current) return;
    if (approvedDockerTurn) {
      void copyQuestion(approvedDockerTurn.approvalId, approvedDockerTurn.question);
      return;
    }
    if (!selectedTurn.preview || !window.confirm(confirmTurnPublication)) return;
    pendingTurnApproval.current = { question: question.trim() };
    setConfirmingTurn(true);
    setQuestionStatus("正在确认选中的轮次…");
    try {
      socket.send(JSON.stringify({ type: "confirm-completed-turn", turnId: selectedTurn.id }));
    } catch {
      pendingTurnApproval.current = undefined;
      setConfirmingTurn(false);
      setQuestionStatus("无法确认轮次，请重新连接。");
    }
  }

  // Keep the PTY geometry independent of preview/status height. A resize
  // can make the TUI request an automatic cursor response after selection.
  const turnPanel = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const panel = turnPanel.current;
    if (panel && canSelectTurn && (questionStatus || selectedTurn)) panel.scrollTop = panel.scrollHeight;
  }, [canSelectTurn, questionStatus, selectedTurn, manualQuestionCommand]);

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
        <button onClick={() => connect(preferResize)} type="button">
          {activeSocket ? "重新连接" : "连接"}
        </button>
        {fixed && oauth && status === "ready" ? (
          <button onClick={() => connect(true)} type="button">尝试同步尺寸</button>
        ) : null}
        {offerFixedReconnect ? (
          <button onClick={() => connect(false)} type="button">以固定尺寸重连</button>
        ) : null}
        {canSelectTurn && status === "ready" ? (
          <button onClick={selectTurn} disabled={confirmingTurn} type="button">选取轮次用于 MR /ask</button>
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
      <div ref={turnPanel} className={docker && canSelectTurn && resizeSupported ? "terminal-turn-scroll" : undefined}
        style={docker && canSelectTurn && resizeSupported ? undefined : { display: "contents" }}>
      <div
        className={fixed ? "terminal-frame terminal-frame-fixed" : resizeSupported ? "terminal-frame terminal-frame-resizable" : "terminal-frame"}
        ref={mountRef}
        tabIndex={fixed ? 0 : undefined}
        role={fixed ? "region" : undefined}
        aria-label={fixed ? "固定尺寸终端，可滚动查看" : undefined}
      />
      {docker && canSelectTurn && selectedTurn?.preview ? (
        <section className="terminal-turn-preview" aria-label="选中轮次预览">
          <div>输入<pre>{selectedTurn.preview.text}</pre></div>
          <div>回答<pre>{selectedTurn.preview.answer}</pre></div>
        </section>
      ) : null}
      {selectedTurn && canSelectTurn ? <div className="terminal-toolbar">
        <input value={question} disabled={confirmingTurn} onChange={event => {
          setQuestion(event.target.value);
          setManualQuestionCommand("");
          if (approvedDockerTurn) {
            setApprovedDockerTurn(undefined);
            setQuestionStatus("");
          }
        }} aria-label="MR /ask 问题" placeholder="输入想在 MR 中询问的问题" />
        <button type="button" disabled={!question.trim() || (docker && (confirmingTurn || status !== "ready"))}
          onClick={confirmOrCopyQuestion}>
          {docker ? (approvedDockerTurn ? "复制 MR 评论" : "确认公开使用轮次") : "确认并复制 MR 评论"}
        </button>
      </div> : null}
      {manualQuestionCommand ? <div className="terminal-toolbar">
        <textarea aria-label="MR /ask 评论命令" readOnly rows={3} value={manualQuestionCommand}
          onFocus={event => event.currentTarget.select()} />
      </div> : null}
      {questionStatus ? <span role="status">{questionStatus}</span> : null}
      </div>
    </div>
  );
}
