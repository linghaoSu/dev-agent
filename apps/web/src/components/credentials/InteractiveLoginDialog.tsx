import { Terminal } from "@xterm/xterm";
import { useEffect, useRef, useState } from "react";
import { GuideButton } from "../onboarding/Guide.tsx";

import {
  stopInteractiveLogin,
  type CredentialView,
  type InteractiveLoginView,
} from "../../api.ts";

/**
 * The server allows one terminal per login flow and refuses a second one with
 * 4409 "Login session already attached" (interactive-login.ts). That happens
 * when another tab or window reattached the same running session; this dialog
 * must then leave it alone — finishing or abandoning here would DELETE the
 * login the other page is still completing.
 */
export function attachedElsewhere(event: Pick<CloseEvent, "code" | "reason">): boolean {
  return event.code === 4409 && event.reason === "Login session already attached";
}

function closeTerminal(socket: WebSocket | null) {
  if (!socket) return;
  // A deliberate close (including 放弃登录) must not offer a reconnect.
  socket.onclose = null;
  socket.onmessage = null;
  socket.close();
}

/**
 * Terminal for one credential's interactive login (#82 P2-9).
 *
 * Deliberately not a second mode of `WebTerminal`: that component's contract is
 * "paste a task session token, connect to /api/tasks/:id/session", and every
 * branch it would need for a second URL and a second auth model makes both
 * paths harder to reason about. The xterm setup is repeated; the twenty lines
 * are cheaper than the coupling.
 *
 * The socket authenticates with the same-origin session cookie — there is no
 * token in the URL, because this stream can drive a container holding the
 * credential's plaintext directory.
 */
export function InteractiveLoginDialog({
  credential,
  session,
  onClose,
  onDetach,
}: {
  credential: CredentialView;
  session: InteractiveLoginView;
  onClose: (finished?: InteractiveLoginView) => void;
  /** Close this terminal without ending the server-side login. */
  onDetach: (reason: "paused" | "elsewhere") => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const mountRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const [connection, setConnection] = useState<"connecting" | "connected" | "closed" | "elsewhere">("connecting");
  const [closing, setClosing] = useState<"finish" | "abandon" | null>(null);
  const connected = connection === "connected";
  const elsewhere = connection === "elsewhere";

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  useEffect(() => {
    if (!mountRef.current) return;
    const terminal = new Terminal({
      cursorBlink: true,
      fontFamily: "SFMono-Regular, Menlo, Consolas, monospace",
      fontSize: 13,
      lineHeight: 1.35,
      theme: { background: "#0f1720", foreground: "#d8dee8", cursor: "#67d2bd" },
    });
    terminal.open(mountRef.current);
    terminal.writeln("正在连接登录容器…");
    setConnection("connecting");
    let accepted = false;
    const dataDisposable = terminal.onData((data) => {
      const socket = socketRef.current;
      if (accepted && socket?.readyState === WebSocket.OPEN) socket.send(data);
    });
    terminalRef.current = terminal;

    const protocol = window.location.protocol === "https:" ? "wss" : "ws";
    const socket = new WebSocket(`${protocol}://${window.location.host}${session.websocketPath}`);
    socket.binaryType = "arraybuffer";
    socket.onmessage = (event) => {
      // The upgrade can succeed before the server rejects a second viewer.
      // Its first replayed output or empty acknowledgement confirms attachment.
      if (!accepted) {
        accepted = true;
        setConnection("connected");
        terminal.writeln("\r\n已连接，请按终端提示完成登录。");
        terminal.focus();
      }
      if (typeof event.data === "string") {
        if (event.data) terminal.write(event.data);
        return;
      }
      terminal.write(new Uint8Array(event.data));
    };
    socket.onerror = () => terminal.writeln("\r\n连接失败。");
    socket.onclose = (event) => {
      accepted = false;
      if (attachedElsewhere(event)) {
        setConnection("elsewhere");
        terminal.writeln("\r\n该登录会话已在其他页面打开，请回到那个页面继续；关闭此窗口不会结束登录。");
        return;
      }
      // The server closes completed logins with 1000 and refusals with 44xx.
      // A transport interruption leaves the live process in its reattach grace.
      if (event.code !== 1000 && event.code < 4000) {
        onDetach("paused");
        return;
      }
      setConnection("closed");
      terminal.writeln("\r\n登录会话已结束。");
    };
    socketRef.current = socket;

    return () => {
      dataDisposable.dispose();
      closeTerminal(socket);
      socketRef.current = null;
      terminal.dispose();
      terminalRef.current = null;
    };
  }, [session.websocketPath, onDetach]);

  /**
   * The DELETE is awaited rather than fired and forgotten. The server stops the
   * container, self-checks the credential directory and re-runs the probe
   * inside that request — so returning to the list before it settles means
   * reloading rows that have not been re-verified yet, and the verdict (which
   * includes the permission-specific message) never reaches the screen.
   */
  const finish = async () => {
    if (closing) return;
    if (!connected && connection !== "closed") return;
    setClosing("finish");
    closeTerminal(socketRef.current);
    try {
      if (connected) await stopInteractiveLogin(credential.id, { sessionId: session.sessionId });
    } catch {
      // The session also ends on its own once the socket stays gone, so a
      // failed DELETE costs a delay rather than a stuck container.
    }
    onClose(session);
  };

  /**
   * 「放弃登录」: same teardown, but the server records "abandoned" instead of
   * re-probing — a device code that was never entered must not turn into a
   * 验证失败 badge on the row.
   */
  const abandon = async () => {
    if (closing || !connected) return;
    setClosing("abandon");
    closeTerminal(socketRef.current);
    try {
      await stopInteractiveLogin(credential.id, { sessionId: session.sessionId, abandon: true });
    } catch {
      // As above: a failed DELETE only delays the cleanup.
    }
    onClose(session);
  };

  return (
    <dialog
      className="cred-dialog login-dialog"
      data-testid={`cred-login-dialog-${credential.id}`}
      onCancel={(event) => {
        // Only a dialog dismissal detaches. Terminal keystrokes still go to the CLI.
        event.preventDefault();
        if (!closing) onDetach(elsewhere ? "elsewhere" : "paused");
      }}
      ref={dialogRef}
    >
      <h4>交互登录 · {credential.label}</h4>
      <GuideButton resumeOnly />
      <p className="cred-hint">
        {credential.agent === "addon-agy"
          ? "复制终端里的链接到浏览器，完成 Google 授权。把授权码粘贴回终端并按回车。如果提示选择套餐，输入对应编号。等登录成功后再点下方验证按钮。"
          : "请在下面的终端里完成登录。通常需要在浏览器另开一个页面输入设备码，完成后点「完成并验证」，系统会自动重新验证该凭证。"}
        临时关闭弹窗后可在 30 秒内继续原登录。点「放弃登录」会结束会话，凭证保持原状。会话将于 {formatExpiry(session.expiresAt)} 超时。
      </p>
      <div className="terminal-frame" ref={mountRef} />
      {elsewhere ? (
        <div className="cred-acts">
          <button
            className="btn btn-primary"
            data-testid={`cred-login-detach-${credential.id}`}
            onClick={() => onDetach("elsewhere")}
            type="button"
          >
            关闭
          </button>
        </div>
      ) : (
      <div className="cred-acts">
        <button
          className="btn btn-primary"
          data-testid={`cred-login-finish-${credential.id}`}
          disabled={closing !== null || !connected && connection !== "closed"}
          onClick={() => void finish()}
          type="button"
        >
          {closing === "finish" ? "正在结束会话并验证…" : connected ? "完成并验证" : connection === "closed" ? "关闭并验证" : "正在连接…"}
        </button>
        <button
          className="btn"
          data-testid={`cred-login-abandon-${credential.id}`}
          disabled={closing !== null || !connected}
          onClick={() => void abandon()}
          type="button"
        >
          {closing === "abandon" ? "正在放弃…" : "放弃登录"}
        </button>
      </div>
      )}
    </dialog>
  );
}

function formatExpiry(value: string): string {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleTimeString();
}
