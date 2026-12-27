import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, Copy, ExternalLink, Maximize2, RefreshCw, TerminalSquare } from "lucide-react";
import { ApiError, closeTaskSession, createSessionAttachToken, openTaskSession, type SessionAttachDetails, type Task, type TaskDetail } from "../api.ts";
import { EmptyPanel } from "./EmptyPanel.tsx";
import { TerminalPanel } from "./TerminalPanel.tsx";
import { ConfirmedOperations } from "./TaskProgress.tsx";
import { useTaskMessages } from "./task-i18n.ts";
import { InlineNotice } from "./ui/inline-notice.tsx";
import { sessionTerminalCloseMessage } from "../session-terminal.ts";
import { formatTimestamp } from "./shared.ts";

type SessionState = "none" | "open" | "closed";

/** Chinese wording for the machine-readable reasons of /session/open|close (docs/guide/session.md). */
const SESSION_ACTION_REASONS: Record<string, string> = {
  invalid_request: "请求格式不正确",
  merge_request_changed: "MR 已关闭或分支、提交已变化，请刷新任务",
  gitlab_unavailable: "暂时无法向 GitLab 核对 MR，请稍后重试",
  task_not_resumable: "任务尚未结束，或没有可开启终端的运行记录",
  task_retiring: "任务沙箱正在回收，暂不能开启会话",
  task_changed: "任务的执行结果已变化，请刷新任务",
  session_busy: "上一次开启或清理尚未结束，请稍后重试",
  session_cleanup_incomplete: "上一次会话的远端清理尚未完成，请稍后重试",
  session_changed: "会话已被关闭或更换，请刷新任务",
  session_owned_by_other_user: "该会话属于其他 GitLab 用户",
  session_expired: "会话已过期，请先关闭后再重新开启",
  server_draining: "服务正在重启，请稍后重试",
  session_unavailable: "会话服务暂不可用，请稍后重试",
};

function sessionActionMessage(error: unknown): string {
  const reason = error instanceof ApiError && error.reason ? SESSION_ACTION_REASONS[error.reason] : undefined;
  return reason ?? (error instanceof Error ? error.message : String(error));
}

export async function copyTerminalCommand(command: string): Promise<void> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(command);
      return;
    }
  } catch { /* The HTTP console can still use the user-initiated fallback. */ }
  const previousFocus = document.activeElement;
  const field = document.createElement("textarea");
  field.value = command;
  field.readOnly = true;
  field.style.position = "fixed";
  field.style.left = "-9999px";
  document.body.append(field);
  try {
    field.select();
    if (!document.execCommand("copy")) throw new Error("copy unavailable");
  } finally {
    field.remove();
    if (previousFocus instanceof HTMLElement) previousFocus.focus();
  }
}

export function TerminalCliCommand({ command }: { command: string }) {
  const [copyResult, setCopyResult] = useState<{ command: string; status: "copied" | "failed" } | null>(null);
  const copyState = copyResult?.command === command ? copyResult.status : "idle";
  return (
    <div className="terminal-cli-command">
      <code className="session-attach-command terminal-cli-command__code">{command}</code>
      <button className="text-button terminal-cli-command__copy" type="button" aria-label="复制 CLI 接入命令"
        onClick={() => void copyTerminalCommand(command).then(() => setCopyResult({ command, status: "copied" }), () => setCopyResult({ command, status: "failed" }))}>
        {copyState === "copied" ? <Check size={13} /> : <Copy size={13} />}
        <span aria-live="polite">{copyState === "copied" ? "已复制" : copyState === "failed" ? "复制失败，请手动复制" : "复制"}</span>
      </button>
    </div>
  );
}

function sessionState(session: TaskDetail["session"]): SessionState {
  if (!session) {
    return "none";
  }
  return session.status === "OPEN" ? "open" : "closed";
}

function sessionDeadline(session: TaskDetail["session"], oauth: boolean): string | undefined {
  if (session?.status !== "OPEN") return undefined;
  const expires = Date.parse(session.expiresAt);
  if (!Number.isFinite(expires)) return undefined;
  if (expires <= Date.now()) return "会话时限已到，请刷新确认状态。";
  const deadline = `会话最晚于 ${formatTimestamp(session.expiresAt)} 到期`;
  return oauth ? `${deadline}。GitLab 登录凭证可能更早到期。` : `${deadline}。`;
}

export function CliAttachDeadline({ expiresAt }: { expiresAt: string }) {
  return <span className="session-expiry">CLI 一次性接入令牌最晚于 {formatTimestamp(expiresAt)} 到期，首次验证接入身份后即失效。</span>;
}

export function TerminalTab({
  detail,
  selectedTask,
  onSessionChange,
  currentUsername,
  confirmedResizeIdentity,
  onResizeConfirmed,
}: {
  detail: TaskDetail | null;
  selectedTask: Task;
  onSessionChange?: () => Promise<TaskDetail | void>;
  currentUsername?: string;
  confirmedResizeIdentity?: string;
  onResizeConfirmed?: (identity: string) => void;
}) {
  const freshDetail = detail?.task.id === selectedTask.id ? detail : null;
  const en = useTaskMessages().locale === "en";
  const session = freshDetail?.session;
  const state = sessionState(session);
  const task = freshDetail?.task;
  const sessionControls = freshDetail?.sessionTerminalOpen === true;
  const otherOwner = Boolean(session?.gitlabUsername && session.gitlabUsername !== currentUsername);
  const unavailable = freshDetail?.sessionTerminalOpen === false || otherOwner;
  const oauth = Boolean(currentUsername || session?.gitlabUsername || sessionControls);
  const deadline = sessionDeadline(session, oauth);
  const identity = unavailable ? "unavailable" : JSON.stringify([selectedTask.id, session?.id, session?.status, currentUsername]);
  const sessionIdentity = JSON.stringify([selectedTask.id, session?.id, currentUsername]);
  const [disconnect, setDisconnect] = useState<{ identity: string; blocked?: string; lookupFailed: boolean }>();
  const interrupted = disconnect?.identity === identity ? disconnect : undefined;
  const deadlineMs = state === "open" ? Date.parse(session?.expiresAt ?? "") : Number.NaN;
  const [expiredAt, setExpiredAt] = useState<number>();
  const expired = deadlineMs <= Date.now() || expiredAt === deadlineMs;
  useEffect(() => {
    const remaining = deadlineMs - Date.now();
    if (!(remaining > 0) || remaining > 2_147_483_647) return;
    const timer = window.setTimeout(() => setExpiredAt(deadlineMs), remaining);
    return () => window.clearTimeout(timer);
  }, [deadlineMs]);
  const [attachResponse, setAttachResponse] = useState<{ identity: string; details: SessionAttachDetails } | null>(null);
  const attach = attachResponse?.identity === identity ? attachResponse.details : null;
  const [attachError, setAttachError] = useState<string | null>(null);
  const [generating, setGenerating] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [connectTarget, setConnectTarget] = useState<HTMLSpanElement | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const connectable = state === "open" && !expired && !unavailable && !interrupted?.blocked;
  const canAttach = connectable && !mutating && !needsRefresh && !refreshing;
  const currentIdentity = useRef(identity);
  const currentSessionIdentity = useRef(sessionIdentity);
  const tokenRequest = useRef<object | null>(null);
  const mutationRequest = useRef<object | null>(null);

  useLayoutEffect(() => {
    currentIdentity.current = identity;
    currentSessionIdentity.current = sessionIdentity;
  }, [identity, sessionIdentity]);

  // Drop any stale attach token when the task or session identity changes.
  useEffect(() => {
    tokenRequest.current = null;
    setAttachResponse(null);
    setAttachError(null);
    setGenerating(false);
  }, [identity]);

  useEffect(() => {
    mutationRequest.current = null;
    setMutationError(null);
    setMutating(false);
    setNeedsRefresh(false);
    setRefreshing(false);
  }, [sessionIdentity]);

  const generateToken = useCallback(async () => {
    if (!canAttach || tokenRequest.current) return;
    const request = {};
    tokenRequest.current = request;
    setGenerating(true);
    try {
      const next = await createSessionAttachToken(selectedTask.id);
      if (currentIdentity.current !== identity || tokenRequest.current !== request) return;
      setAttachResponse({ identity, details: next });
      setAttachError(null);
    } catch (error) {
      if (currentIdentity.current !== identity || tokenRequest.current !== request) return;
      setAttachResponse(null);
      setAttachError(error instanceof Error ? error.message : String(error));
    } finally {
      if (currentIdentity.current === identity && tokenRequest.current === request) {
        tokenRequest.current = null;
        setGenerating(false);
      }
    }
  }, [canAttach, identity, selectedTask.id]);

  const changeSession = useCallback(async () => {
    if (!sessionControls || !onSessionChange || needsRefresh || mutationRequest.current || (state === "open" && otherOwner)) return;
    const request = {};
    mutationRequest.current = request;
    setMutating(true);
    setMutationError(null);
    const stillCurrent = () => currentSessionIdentity.current === sessionIdentity && mutationRequest.current === request;
    try {
      try {
        if (state === "open" && session) await closeTaskSession(selectedTask.id, session.id);
        else await openTaskSession(selectedTask.id);
      } catch (error) {
        if (!stillCurrent()) return;
        const message = sessionActionMessage(error);
        setMutationError(`${message}。请确认刷新后的会话状态，再重试。`);
      }
      if (!stillCurrent()) return;
      // Query state after an uncertain reply; never replay a mutation automatically.
      try { await onSessionChange(); }
      catch {
        if (stillCurrent()) {
          setNeedsRefresh(true);
          setMutationError("未能确认当前会话状态，请先刷新状态，再重试操作。");
        }
      }
    } finally {
      if (stillCurrent()) {
        mutationRequest.current = null;
        setMutating(false);
      }
    }
  }, [sessionControls, needsRefresh, onSessionChange, otherOwner, selectedTask.id, session, sessionIdentity, state]);

  const refreshSessionState = useCallback(async (manual = false) => {
    if (!onSessionChange || refreshing || mutating) return;
    setRefreshing(true);
    try {
      const fresh = await onSessionChange();
      if (currentSessionIdentity.current === sessionIdentity) {
        setNeedsRefresh(false);
        setMutationError(null);
        // Automatic readback must never loop on a transient credential lookup.
        // Only a manual check of the same, still-authorized session may reconnect.
        if (manual && interrupted?.lookupFailed && currentUsername && fresh && fresh.task.id === selectedTask.id &&
            fresh.sessionTerminalOpen && fresh.session?.status === "OPEN" && fresh.session.id === session?.id &&
            fresh.session.gitlabUsername === currentUsername && Date.parse(fresh.session.expiresAt) > Date.now()) {
          setDisconnect(current => current === interrupted ? undefined : current);
        }
      }
    } catch {
      if (currentSessionIdentity.current === sessionIdentity) {
        setNeedsRefresh(true);
        setMutationError("未能确认当前会话状态，请先刷新状态，再重试操作。");
      }
    } finally {
      if (currentSessionIdentity.current === sessionIdentity) setRefreshing(false);
    }
  }, [currentUsername, interrupted, mutating, onSessionChange, refreshing, selectedTask.id, session?.id, sessionIdentity]);

  if (!freshDetail) return <EmptyPanel label="正在读取会话状态…" />;
  if (unavailable) {
    return <EmptyPanel label="当前无法为此任务开启交互会话。" />;
  }
  if (state === "none" && !sessionControls) {
    return (
      <EmptyPanel label="该任务尚未创建会话。在 MR 中使用 `/session open` 开启一个 Runner 会话后再接入终端。" />
    );
  }

  if (state === "closed" && !sessionControls) {
    return (
      <EmptyPanel
        label="会话已关闭。重新执行 `/session open` 可再次接入。"
      />
    );
  }

  return (
    <div className="terminal-tab">
      <div className="terminal-session-bar">
        <span className={`session-badge ${state === "open" ? "open" : "closed"}`}>
          <TerminalSquare size={13} />
          {state === "open" ? "会话已开启" : state === "closed" ? "会话已关闭" : "尚未开启会话"}
          {session?.gitlabUsername ? ` · @${session.gitlabUsername}` : ""}
        </span>
        {deadline ? <span className="session-expiry">{deadline}</span> : null}
      </div>
      <div className="terminal-session-actions">
        {connectable && oauth ? <span ref={setConnectTarget} /> : null}
        {canAttach && oauth ? <button className="text-button" disabled={generating} onClick={() => void generateToken()} type="button">
          <RefreshCw size={13} />
          {generating ? "生成中" : attach ? "重新生成接入令牌" : "生成 CLI / iTerm 令牌"}
        </button> : null}
        {sessionControls && onSessionChange && !needsRefresh ? (
          <button className="text-button" disabled={mutating || refreshing}
            onClick={() => void changeSession()} type="button">
            {mutating ? (state === "open" ? "关闭中…" : "开启中…") : state === "open" ? "关闭会话" : state === "closed" ? "重新开启会话" : "开启会话"}
          </button>
        ) : null}
        {onSessionChange && (interrupted || expired) && !needsRefresh &&
          <button className="text-button" type="button" disabled={mutating || refreshing} onClick={() => void refreshSessionState(true)}>
            {en ? "Check status" : "继续观察"}
          </button>}
      </div>

      {interrupted && <InlineNotice tone="warning" testId="terminal-disconnected"
        title={interrupted.blocked ?? (en ? "Terminal disconnected" : "终端连接中断")}>
        <ConfirmedOperations detail={freshDetail} />
        {en ? " Verify any unconfirmed writes before resending input." : " 尚未收到回执的写入待核对，请勿重复提交。"}
      </InlineNotice>}

      {mutationError ? <div className="notice error">{mutationError}{needsRefresh ? (
        <button className="text-button" type="button" disabled={mutating || refreshing} onClick={() => void refreshSessionState(true)}>
          {refreshing ? "刷新中…" : "刷新会话状态"}
        </button>
      ) : null}</div> : null}
      {attachError ? <div className="notice error">{attachError}</div> : null}

      {attach && canAttach ? (
        <div className="session-attach">
          <div className="session-attach-row">
            <span className="session-attach-label">全屏终端</span>
            <a className="text-button" href={attach.webUrl} target="_blank" rel="noreferrer">
              <Maximize2 size={13} />
              在新窗口全屏打开
            </a>
            {attach.itermUrl ? (
              <a className="text-button" href={attach.itermUrl}>
                <ExternalLink size={13} />
                在 iTerm 打开
              </a>
            ) : null}
          </div>
          <div className="session-attach-row">
            <span className="session-attach-label">CLI 接入</span>
            <CliAttachDeadline expiresAt={attach.expiresAt} />
            <TerminalCliCommand command={attach.cliCommand} />
          </div>
        </div>
      ) : null}

      {connectable ? <TerminalPanel connectTarget={connectTarget} key={identity} frameless selectedTask={task ?? selectedTask} showTerminal oauth={oauth}
        allowReconnect={canAttach}
        onReady={() => setDisconnect(undefined)}
        onDisconnect={event => {
          if (currentIdentity.current !== identity) return;
          // A rejected attach must not keep displaying an old CLI token or terminal buffer.
          const blocked = [4401, 4403, 4404, 4409, 4410].includes(event.code);
          tokenRequest.current = null;
          setGenerating(false);
          setAttachResponse(null);
          const lookupFailed = event.code === 4409 && event.reason === "credential_lookup_error";
          setDisconnect({ identity, lookupFailed, ...(blocked ? { blocked: sessionTerminalCloseMessage(event) } : {}) });
          void refreshSessionState();
        }}
        resizeOnConnect={freshDetail?.sessionTerminalResize || confirmedResizeIdentity === identity}
        onResizeConfirmed={() => {
          if (session?.id && !otherOwner && currentIdentity.current === identity) onResizeConfirmed?.(identity);
        }} />
        : state !== "open" && <EmptyPanel label={state === "closed" ? "会话已关闭。重新开启后可接回同一用户的已确认历史。" : "开启会话后，将以当前登录用户连接终端。"} />}
    </div>
  );
}
