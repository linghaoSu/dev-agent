import { createPortal } from "react-dom";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, Copy, ExternalLink, LoaderCircle, Maximize2, RefreshCw, TerminalSquare, Unplug } from "lucide-react";
import { ApiError, closeTaskSession, createSessionAttachToken, openTaskSession, type SessionAttachDetails, type Task, type TaskDetail } from "../api.ts";
import { TerminalPanel } from "./TerminalPanel.tsx";
import { formatTimestamp, labelForAgent } from "./shared.ts";

type SessionState = "none" | "open" | "closed";

/** Chinese wording for the machine-readable reasons of /session/open|close (docs/guide/session.md). */
const SESSION_ACTION_REASONS: Record<string, string> = {
  oauth_ax_required: "当前部署未启用 AX 会话或 GitLab 登录",
  invalid_request: "请求格式不正确",
  merge_request_changed: "MR 已关闭或分支、提交已变化，请刷新任务",
  gitlab_unavailable: "暂时无法向 GitLab 核对 MR，请稍后重试",
  task_not_resumable: "任务尚未结束或没有可接续的 AX 执行",
  task_retiring: "任务沙箱正在回收，暂不能开启会话",
  task_changed: "任务的执行结果已变化，请刷新任务",
  session_busy: "上一次开启或清理尚未结束，请稍后重试",
  session_cleanup_incomplete: "上一次会话的远端清理尚未完成，请稍后重试",
  session_changed: "会话已被关闭或更换，请刷新任务",
  session_owned_by_other_user: "该会话属于其他 GitLab 用户",
  session_expired: "会话已过期，请先关闭后再重新开启",
  server_draining: "服务正在重启，请稍后重试",
  session_unavailable: "会话服务暂不可用，请稍后重试",
  active_session_agent_mismatch: "当前 MR 已有其他 Agent 的终端会话，请先关闭原会话",
  session_open_in_progress: "会话正在开启，请刷新状态后重试",
  no_resumable_context: "当前 MR 没有可接续的工作区，请先运行评审",
  credential_scope_denied: "当前 Agent 没有可用凭证，请检查项目的凭证设置",
  no_credential_bound: "当前 Agent 没有绑定可用凭证",
  credential_lookup_error: "暂时无法读取凭证，请稍后重试",
  agent_executable_unavailable: "当前 Runner 中没有所选 Agent 的可执行文件",
  busy_or_error: "终端暂时无法开启，请检查任务日志后重试",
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
  onSelectTask,
  connectAfterOpen,
  controlsContainer,
  onDetach,
  currentUsername,
  confirmedResizeIdentity,
  onResizeConfirmed,
}: {
  detail: TaskDetail | null;
  selectedTask: Task;
  onSessionChange?: () => Promise<void>;
  onSelectTask?: (taskId: string) => void;
  connectAfterOpen?: boolean;
  controlsContainer: HTMLDivElement | null;
  onDetach?: () => void;
  currentUsername?: string;
  confirmedResizeIdentity?: string;
  onResizeConfirmed?: (identity: string) => void;
}) {
  const freshDetail = detail?.task.id === selectedTask.id ? detail : null;
  const session = freshDetail?.session;
  const state = sessionState(session);
  const task = freshDetail?.task;
  const axControls = Boolean(task && ["COMPLETED", "FAILED", "CANCELLED"].includes(task.status) &&
    task.trigger !== "SESSION_OPEN" && !task.runOwner?.startsWith("ax-retirement-") &&
    task.runnerExecution?.backend === "ax" && task.runnerExecution.phase === "exited");
  const dockerOpen = Boolean(freshDetail?.canOpenDockerSession && currentUsername && onSelectTask && state !== "open");
  const canChangeSession = axControls || dockerOpen;
  const otherOwner = Boolean(session?.gitlabUsername && currentUsername && session.gitlabUsername !== currentUsername);
  const oauth = Boolean(currentUsername || session?.gitlabUsername || task?.runnerExecution?.backend === "ax");
  const deadline = sessionDeadline(session, oauth);
  const identity = JSON.stringify([selectedTask.id, session?.id, session?.status, currentUsername]);
  const sessionIdentity = JSON.stringify([selectedTask.id, session?.id, currentUsername]);
  const [connection, setConnection] = useState<{ identity: string; attached: boolean }>();
  const [readySession, setReadySession] = useState<string>();
  const reportConnectionStatus = useCallback((ready: boolean) => {
    setReadySession(ready ? sessionIdentity : undefined);
  }, [sessionIdentity]);
  const connected = state === "open" && !otherOwner &&
    (connection?.identity === sessionIdentity ? connection.attached : Boolean(connectAfterOpen));
  const [attachResponse, setAttachResponse] = useState<{ identity: string; details: SessionAttachDetails } | null>(null);
  const attach = attachResponse?.identity === identity ? attachResponse.details : null;
  const [attachError, setAttachError] = useState<string | null>(null);
  const [generating, setGenerating] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const cleanupPending = freshDetail?.sessionCleanupPending === true;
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
    if (tokenRequest.current) return;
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
  }, [identity, selectedTask.id]);

  const changeSession = useCallback(async (confirmCleanup = false) => {
    if (!canChangeSession || !onSessionChange || needsRefresh || (cleanupPending && !confirmCleanup) || mutationRequest.current ||
      ((state === "open" || confirmCleanup) && otherOwner) || (confirmCleanup && !session)) return;
    const request = {};
    mutationRequest.current = request;
    setMutating(true);
    setMutationError(null);
    const stillCurrent = () => currentSessionIdentity.current === sessionIdentity && mutationRequest.current === request;
    try {
      try {
        if ((state === "open" || confirmCleanup) && session) await closeTaskSession(selectedTask.id, session.id);
        else {
          const opened = await openTaskSession(selectedTask.id);
          if (!stillCurrent()) return;
          if (opened.taskId && opened.taskId !== selectedTask.id) {
            onSelectTask?.(opened.taskId);
            return;
          }
          setConnection({ identity: JSON.stringify([selectedTask.id, opened.session.id, currentUsername]), attached: true });
        }
      } catch (error) {
        if (!stillCurrent()) return;
        if (!(error instanceof ApiError && ["cleanup_pending", "session_cleanup_incomplete"].includes(error.reason ?? ""))) {
          const message = sessionActionMessage(error);
          setMutationError(`${message}。请确认刷新后的会话状态，再重试。`);
        }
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
  }, [canChangeSession, cleanupPending, currentUsername, needsRefresh, onSelectTask, onSessionChange, otherOwner, selectedTask.id, session, sessionIdentity, state]);

  const refreshSessionState = useCallback(async () => {
    if (!onSessionChange || refreshing || mutating) return;
    setRefreshing(true);
    try {
      await onSessionChange();
      if (currentSessionIdentity.current === sessionIdentity) {
        setNeedsRefresh(false);
        setMutationError(null);
      }
    } catch {
      // Keep mutations disabled until a read confirms the current Session.
    } finally {
      if (currentSessionIdentity.current === sessionIdentity) setRefreshing(false);
    }
  }, [mutating, onSessionChange, refreshing, sessionIdentity]);

  const displayTask = task ?? selectedTask;
  const runnerRoute = (displayTask.payload as { runnerRoute?: unknown } | undefined)?.runnerRoute;
  const backend = displayTask.runnerExecution?.backend ??
    (freshDetail?.canOpenDockerSession || runnerRoute === "docker" ? "docker" : undefined);
  const otherActiveOwner = state === "open" && otherOwner;
  const title = otherActiveOwner ? "会话已由其他用户打开" : state === "open" ? "已有终端会话"
    : mutating ? "正在准备终端" : !canChangeSession ? "此任务暂不能打开终端"
    : state === "closed" ? "会话已关闭" : "打开任务终端";
  const description = otherActiveOwner ? "仅此会话的所有者可以继续连接。" : state === "open" ? "继续连接会复用现有会话。"
    : mutating ? "正在检查权限并连接工作区，连接完成后才可输入。" : !canChangeSession
    ? "需要可接续的工作区及项目操作权限。如有当前 MR，可用 /session open 检查可用的会话。"
    : state === "closed" ? "可重新打开终端，服务端将重新检查任务和权限。"
    : "使用本次任务的 Agent 和工作区，以当前 GitLab 身份连接。";

  return (
    <div className="terminal-tab">
      {!connected ? (
        <section className="terminal-entry" aria-label="任务终端" aria-busy={mutating}>
          <span className="terminal-entry-icon">
            {mutating ? <LoaderCircle aria-hidden="true" size={16} /> : <TerminalSquare aria-hidden="true" size={16} />}
          </span>
          <div>
            <h3>{title}</h3>
            <p>{description}</p>
            <small>{labelForAgent(displayTask.agent)} · {backend === "ax" ? "AX" : backend === "docker" ? "Docker" : "运行环境未记录"}</small>
            {deadline ? <p>{deadline}</p> : null}
          </div>
          {!otherOwner && state === "open" ? (
            <button className="text-button primary-button" type="button"
              onClick={() => setConnection({ identity: sessionIdentity, attached: true })}>继续连接</button>
          ) : state !== "open" && canChangeSession && !mutating ? (
            <button className="text-button primary-button" type="button"
              disabled={needsRefresh || cleanupPending || !onSessionChange}
              onClick={() => void changeSession()}>
              打开终端
            </button>
          ) : null}
        </section>
      ) : controlsContainer ? createPortal(<div className="terminal-session-bar" aria-label="终端会话操作" role="group">
        <span className="session-badge open">
          <TerminalSquare size={13} />
          {readySession === sessionIdentity ? "终端已连接" : "会话已开启"}
          {session?.gitlabUsername ? ` · @${session.gitlabUsername}` : ""}
        </span>
        <div className="terminal-session-actions">
          <button className="text-button" type="button" aria-label="断开连接" onClick={() => {
            setReadySession(undefined);
            setConnection({ identity: sessionIdentity, attached: false });
            onDetach?.();
          }}>
            <Unplug aria-hidden="true" size={14} />
            断开连接
          </button>
          {axControls ? (
            <button className="text-button" disabled={mutating || needsRefresh || cleanupPending || !onSessionChange}
              onClick={() => void changeSession()} type="button">
              {mutating ? "关闭中…" : "关闭会话"}
            </button>
          ) : null}
        </div>
      </div>, controlsContainer) : null}

      {connected ? (
        <div className="terminal-session-tools">
          {deadline ? <span className="session-expiry">{deadline}</span> : null}
          <button className="text-button" disabled={generating || mutating || cleanupPending || needsRefresh} onClick={() => void generateToken()} type="button">
            <RefreshCw size={13} />
            {generating ? "生成中" : attach ? "重新生成接入令牌" : "生成 CLI / iTerm 令牌"}
          </button>
        </div>
      ) : null}

      {cleanupPending ? <div className="notice error">正在确认远端清理，暂不能重新开启。
        <button className="text-button" type="button" disabled={mutating || refreshing || needsRefresh || otherOwner} onClick={() => void changeSession(true)}>
          {mutating ? "确认中…" : "重试确认关闭"}
        </button>
        <button className="text-button" type="button" disabled={mutating || refreshing} onClick={() => void refreshSessionState()}>
          {refreshing ? "刷新中…" : "刷新会话状态"}
        </button>
      </div> : null}
      {mutationError ? <div className="notice error">{mutationError}{needsRefresh && !cleanupPending ? (
        <button className="text-button" type="button" disabled={mutating || refreshing} onClick={() => void refreshSessionState()}>
          {refreshing ? "刷新中…" : "刷新会话状态"}
        </button>
      ) : null}</div> : null}
      {connected && attachError ? <div className="notice error">{attachError}</div> : null}

      {connected && attach ? (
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

      {connected ? <TerminalPanel key={session?.id} frameless selectedTask={task ?? selectedTask} showTerminal oauth={oauth}
        onConnectedChange={reportConnectionStatus} resizeOnConnect={freshDetail?.sessionTerminalResize || confirmedResizeIdentity === identity}
        onResizeConfirmed={() => {
          if (session?.id && !otherOwner && currentIdentity.current === identity) onResizeConfirmed?.(identity);
        }} /> : null}
    </div>
  );
}
