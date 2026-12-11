import type { Terminal } from "@xterm/xterm";

export const SESSION_TERMINAL_PROTOCOL = "ci-agent-terminal.v2";
/**
 * Browsers only let a client close with 1000 or 3000–4999 (anything else
 * throws InvalidAccessError and leaves the socket open), so client-initiated
 * closes use private codes mirroring 1002 / 1011.
 */
export const CLIENT_PROTOCOL_ERROR = 4002;
export const CLIENT_UNCONFIRMED = 4011;
export type TerminalInputOptions = { kind: "wheel" };
export type TerminalStatus = "idle" | "connecting" | "connecting-slow" | "preparing" | "preparing-slow"
  | "resizing" | "ready" | "disconnected" | "error";
export type CompletedTurnPreview = { text: string; answer: string };

const SLOW_CONNECTION_MS = 15_000;
const TURN_PREVIEW_BYTES = 16 * 1024;
const TURN_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function idleWarning(value: unknown) {
  if (!value || typeof value !== "object") return;
  const { generation, sequence, closeAt, now } = value as Record<string, unknown>;
  if (typeof generation !== "string" || !TURN_ID.test(generation) || typeof sequence !== "number" ||
    !Number.isSafeInteger(sequence) || sequence < 1 || typeof now !== "number" || !Number.isSafeInteger(now) || now < 0 ||
    !(closeAt === null || (typeof closeAt === "number" && Number.isSafeInteger(closeAt) && closeAt > 0))) return;
  return { generation, sequence, delayMs: closeAt === null ? null : Math.max(0, closeAt - now) };
}

function completedTurnPreview(value: unknown): CompletedTurnPreview | undefined {
  if (!value || typeof value !== "object") return;
  const { text, answer } = value as Partial<CompletedTurnPreview>;
  if (typeof text !== "string" || typeof answer !== "string" || !text.trim() || !answer.trim()) return;
  const encoder = new TextEncoder();
  if (encoder.encode(text).length <= TURN_PREVIEW_BYTES && encoder.encode(answer).length <= TURN_PREVIEW_BYTES) return { text, answer };
}

function validTerminalSize(value: unknown): value is { cols: number; rows: number } {
  if (!value || typeof value !== "object") return false;
  const { cols, rows } = value as { cols?: unknown; rows?: unknown };
  return typeof cols === "number" && Number.isSafeInteger(cols) && cols >= 2 && cols <= 500
    && typeof rows === "number" && Number.isSafeInteger(rows) && rows >= 2 && rows <= 400;
}

export function sessionTerminalCloseMessage({ code, reason }: Pick<CloseEvent, "code" | "reason">): string {
  if (code === 4401 && reason === "Session token expired") return "会话已过期，请刷新任务后开启新会话。";
  if (code === 4401) return "登录或连接凭据无效，请确认登录和会话状态后重试。";
  if (code === 4403 && reason === "Session authorization revoked") return "会话已结束或访问权限已撤销，请刷新任务查看状态，需要时重新开启会话。";
  if (code === 4403) return "当前登录用户不能连接这条会话。";
  if (code === 4410 && reason === "agent_executable_unavailable") return "Runner 镜像找不到所选 Agent 的可执行文件。请联系管理员安装对应的 Agent 或配置可用的可执行文件，然后开启新会话。";
  if (code === 4404) return "当前会话不可连接，请刷新任务查看会话状态。";
  if (code === 4409 && reason === "copilot_token_issue_failed") return "Copilot 代理令牌签发失败。请稍后开启新会话，或在 MR 中重新执行 /session open。";
  if (code === 4409 && reason === "custom_gateway_token_issue_failed") return "自定义网关的代理令牌签发失败。请稍后开启新会话，或在 MR 中重新执行 /session open。";
  if (code === 4409 && reason === "credential_lookup_error") return "凭证门禁或凭证注入查询异常，请稍后重试连接。";
  if (code === 4409) return "当前会话的凭据不可用，请检查凭据绑定后重试。";
  if (code === 1000 && reason === "Terminal size changed in another connection") return "另一连接正在调整终端尺寸，请重新连接。";
  if (code === 1012) return "服务正在重启，请稍后重试连接当前会话。";
  if (code === 1011) return "服务端无法连接终端，请刷新任务查看会话状态后重试。";
  return "连接已断开，可重试连接当前会话。";
}

/** The negotiated stream separates lifecycle packets from arbitrary CLI JSON/ANSI. */
export function bindSessionTerminalSocket(socket: WebSocket, terminal: Terminal, options: {
  isCurrent: () => boolean;
  onStatus: (status: TerminalStatus) => void;
  onClose: (event: CloseEvent) => void;
  onIdleWarning?: (delayMs: number | null) => void;
  onPreparationFailure?: () => void;
  focusTerminal?: () => void;
  /** Opted-in AX clients fit locally before requesting the matching remote size. */
  onResizeSupported?: (supported: boolean) => void;
  onResizeConfirmed?: () => void;
  onSelectCompletedTurnSupported?: (supported: boolean) => void;
  onConfirmCompletedTurnSupported?: (supported: boolean) => void;
  onCompletedTurn?: (turnId: string | null, preview?: CompletedTurnPreview) => void;
  onConfirmedCompletedTurn?: (approvalId: string | null) => void;
  /**
   * Docker sessions only: a server that predates the subprotocol (it confirms
   * none, or answers with raw output instead of a ready packet) falls back to
   * the legacy raw stream instead of refusing the connection.
   */
  allowLegacy?: boolean;
}): (input: string, options?: TerminalInputOptions) => void {
  let ready = false;
  let receivedReady = false;
  let idleGeneration: string | undefined;
  let idleSequence = 0;
  let canSelectCompletedTurn = false;
  let canConfirmCompletedTurn = false;
  let legacy = false;
  let failed = false;
  let sequence = 0;
  let pending: { sequence: number; cols: number; rows: number } | undefined;
  let confirmed: { cols: number; rows: number } | undefined;
  let resizeSubscription: { dispose(): void } | undefined;
  let resizeTimer: ReturnType<typeof setTimeout> | undefined;
  let connectionTimer: ReturnType<typeof setTimeout> | undefined;
  const showPhase = (status: "connecting" | "preparing") => {
    clearTimeout(connectionTimer);
    options.onStatus(status);
    connectionTimer = setTimeout(() => {
      if (options.isCurrent() && !ready && !failed) {
        options.onStatus(status === "connecting" ? "connecting-slow" : "preparing-slow");
      }
    }, SLOW_CONNECTION_MS);
  };
  terminal.options.disableStdin = true;
  socket.binaryType = "arraybuffer";
  showPhase("connecting");
  const fail = () => {
    failed = true;
    ready = false;
    terminal.options.disableStdin = true;
    options.onStatus("error");
    clearTimeout(connectionTimer);
    clearTimeout(resizeTimer);
  };
  const enableInput = () => {
    clearTimeout(connectionTimer);
    terminal.options.disableStdin = false;
    options.onStatus("ready");
    if (options.focusTerminal) options.focusTerminal();
    else terminal.focus();
  };
  const resize = () => {
    if (!options.isCurrent() || failed || !ready || pending) return;
    const { cols, rows } = terminal;
    if (confirmed?.cols === cols && confirmed.rows === rows) { enableInput(); return; }
    if (!validTerminalSize({ cols, rows })) {
      fail(); socket.close(CLIENT_PROTOCOL_ERROR, "Invalid terminal dimensions"); return;
    }
    terminal.options.disableStdin = true;
    options.onStatus("resizing");
    pending = { sequence: ++sequence, cols, rows };
    try { socket.send(JSON.stringify({ type: "resize", ...pending })); }
    catch { fail(); socket.close(CLIENT_UNCONFIRMED, "Terminal resize delivery was not confirmed"); return; }
    resizeTimer = setTimeout(() => {
      if (!options.isCurrent() || failed || !pending) return;
      fail(); socket.close(CLIENT_UNCONFIRMED, "Terminal resize was not confirmed");
    }, 30_000);
  };
  const enterLegacy = () => {
    legacy = true;
    ready = true;
    enableInput();
  };
  const writeRaw = (data: unknown) => {
    if (typeof data === "string") terminal.write(data);
    else if (data instanceof ArrayBuffer) terminal.write(new Uint8Array(data));
  };
  socket.onopen = () => {
    if (!options.isCurrent() || failed || ready) return;
    if (options.allowLegacy && !socket.protocol) {
      enterLegacy();
      return;
    }
    if (socket.protocol !== SESSION_TERMINAL_PROTOCOL) {
      fail();
      terminal.writeln("\r\n服务端不支持终端准备确认，请刷新部署后重试。");
      socket.close(CLIENT_PROTOCOL_ERROR, "Terminal protocol not negotiated");
    } else showPhase("preparing");
  };
  socket.onmessage = (event) => {
    if (!options.isCurrent() || failed) return;
    if (legacy) { writeRaw(event.data); return; }
    let packet: { type?: unknown; data?: unknown; resize?: unknown; size?: unknown; sequence?: unknown; cols?: unknown; rows?: unknown;
      selectCompletedTurn?: unknown; confirmCompletedTurn?: unknown; turnId?: unknown; preview?: unknown; approvalId?: unknown; idleWarning?: unknown } | undefined;
    try { packet = typeof event.data === "string" ? JSON.parse(event.data) : undefined; }
    catch { /* Raw output from an older server cannot confirm readiness. */ }
    if (!ready && options.allowLegacy && packet?.type !== "ready") {
      // A server older than the subprotocol echoes the requested name but
      // streams raw output; keep it usable the way it was before.
      enterLegacy();
      writeRaw(event.data);
      return;
    }
    if (packet?.type === "ready" && !ready && packet.data === undefined
      && (packet.resize === undefined || typeof packet.resize === "boolean")
      && (packet.size === undefined || (packet.resize !== true && validTerminalSize(packet.size)))) {
      receivedReady = true;
      ready = true;
      clearTimeout(connectionTimer);
      options.onResizeSupported?.(packet.resize === true);
      canSelectCompletedTurn = packet.selectCompletedTurn === true;
      canConfirmCompletedTurn = canSelectCompletedTurn && packet.confirmCompletedTurn === true;
      options.onSelectCompletedTurnSupported?.(canSelectCompletedTurn);
      options.onConfirmCompletedTurnSupported?.(canConfirmCompletedTurn);
      if (validTerminalSize(packet.size)) terminal.resize(packet.size.cols, packet.size.rows);
      if (packet.resize === true && options.onResizeSupported) {
        resizeSubscription = terminal.onResize(resize);
        resize();
      } else enableInput();
    } else if (ready && packet?.type === "resized" && pending &&
      Object.keys(packet).length === 4 && packet.sequence === pending.sequence && packet.cols === pending.cols && packet.rows === pending.rows) {
      confirmed = { cols: pending.cols, rows: pending.rows };
      pending = undefined;
      clearTimeout(resizeTimer);
      options.onResizeConfirmed?.();
      resize(); // A newer local size waits for this acknowledgment, then replaces it.
    } else if (ready && packet?.type === "completed-turn" &&
      (packet.turnId === null || (typeof packet.turnId === "string" && TURN_ID.test(packet.turnId)))) {
      if (options.onConfirmCompletedTurnSupported ? canConfirmCompletedTurn : canSelectCompletedTurn) {
        options.onCompletedTurn?.(packet.turnId, completedTurnPreview(packet.preview));
      }
    } else if (ready && packet?.type === "confirmed-completed-turn" &&
      (packet.approvalId === null || (typeof packet.approvalId === "string" && TURN_ID.test(packet.approvalId) &&
        packet.approvalId !== "00000000-0000-0000-0000-000000000000"))) {
      if (canConfirmCompletedTurn) options.onConfirmedCompletedTurn?.(packet.approvalId);
    } else if (ready && packet?.type === "data" && typeof packet.data === "string") {
      if (options.onIdleWarning && packet.idleWarning !== undefined) {
        const warning = idleWarning(packet.idleWarning);
        if (warning && (!idleGeneration || warning.generation === idleGeneration) && warning.sequence > idleSequence) {
          idleGeneration = warning.generation;
          idleSequence = warning.sequence;
          options.onIdleWarning(warning.delayMs);
        }
      } else terminal.write(packet.data);
    } else {
      fail();
      terminal.writeln("\r\n终端协议不匹配，请刷新部署后重试。");
      socket.close(CLIENT_PROTOCOL_ERROR, "Invalid terminal packet");
    }
  };
  socket.onerror = () => { if (options.isCurrent()) fail(); };
  socket.onclose = (event) => {
    ready = false;
    clearTimeout(connectionTimer);
    clearTimeout(resizeTimer);
    resizeSubscription?.dispose();
    if (!options.isCurrent()) return;
    terminal.options.disableStdin = true;
    options.onStatus("disconnected");
    options.onClose(event);
    if (!receivedReady && event.code === 1011 && event.reason === "Session attach failed") {
      options.onPreparationFailure?.();
    }
  };
  // Never queue input during preparation: a queued Return could accept a trust prompt.
  return (input, inputOptions) => {
    if (options.isCurrent() && ready && !pending && !failed && socket.readyState === WebSocket.OPEN) {
      if (legacy) { socket.send(input); return; }
      socket.send(JSON.stringify({ type: inputOptions?.kind === "wheel" ? "wheel" : "input", data: input }));
    }
  };
}

export function sessionWebSocketUrl(taskId: string, location: Pick<Location, "protocol" | "host">, token?: string, resize = false): string {
  const protocol = location.protocol === "https:" ? "wss" : "ws";
  const values = new URLSearchParams(token === undefined ? undefined : { token });
  if (resize) values.set("terminalResize", "1");
  // URLSearchParams.size is missing in older browsers; test the serialized form.
  const serialized = values.toString();
  const query = serialized ? `?${serialized}` : "";
  return `${protocol}://${location.host}/api/tasks/${encodeURIComponent(taskId)}/session${query}`;
}
