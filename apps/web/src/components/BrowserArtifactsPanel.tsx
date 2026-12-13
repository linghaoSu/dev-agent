import { formatDuration, formatTime } from "./shared.ts";
import { ExternalLink, ZoomIn } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { BrowserArtifactOperation, BrowserArtifactResource, TaskDetail } from "../api.ts";

export function BrowserArtifactsPanel({
  browserArtifacts,
  browserPreviewUrl,
  browserPreviewStatus,
  initialMediaUrl,
  showHeader = true,
}: {
  browserArtifacts?: TaskDetail["browserArtifacts"];
  browserPreviewUrl?: TaskDetail["browserPreviewUrl"];
  browserPreviewStatus?: TaskDetail["browserPreviewStatus"];
  initialMediaUrl?: string;
  showHeader?: boolean;
}) {
  const operations = browserArtifacts?.available ? browserArtifacts.operations : [];
  const resources = browserArtifacts?.available ? browserArtifacts.resources ?? [] : [];
  const sessions = useMemo(() => groupSessions(operations), [operations]);
  const [initial] = useState(() => initialMediaUrl
    ? operations.find(op => op.screenshotUrl === initialMediaUrl || op.videoUrl === initialMediaUrl) : undefined);
  const selectedRow = useRef<HTMLDivElement>(null);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(initial?.sessionId ?? sessions.at(-1)?.id ?? null);
  const activeSession = sessions.find((session) => session.id === activeSessionId) ?? sessions.at(-1);
  const sessionOperations = activeSession?.operations ?? [];
  const recordingUrl = sessionOperations.find((operation) => operation.videoUrl)?.videoUrl;
  // Native reviews provide wall-clock timestamps without a video time base.
  // An action after a screenshot should not hide the image on first open.
  const [videoError, setVideoError] = useState(false);
  const listOnly = !recordingUrl || videoError;
  const timed = sessionOperations.filter((operation) => typeof operation.videoTimeMs === "number");
  const lastImage = listOnly ? sessionOperations.filter((operation) => operation.screenshotUrl).at(-1) : undefined;
  const [selection, setSelection] = useState<string | null>(initial ? operationKey(initial) : null);
  const selected = sessionOperations.find((operation) => operationKey(operation) === selection)
    ?? lastImage ?? sessionOperations.at(-1);
  const selectedOperationKey = selected ? operationKey(selected) : null;
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const pendingVideoTimeRef = useRef<number | null>(null);
  const [videoDurationMs, setVideoDurationMs] = useState(0);

  useEffect(() => {
    if (!activeSession || sessions.some((session) => session.id === activeSessionId)) {
      return;
    }
    setActiveSessionId(sessions.at(-1)?.id ?? null);
  }, [activeSession, activeSessionId, sessions]);

  useEffect(() => {
    if (selection !== selectedOperationKey) setSelection(selectedOperationKey);
  }, [selection, selectedOperationKey]);

  useEffect(() => {
    setVideoError(false);
    setVideoDurationMs(0);
    pendingVideoTimeRef.current = null;
  }, [recordingUrl]);

  const seekToOperation = (operation: BrowserArtifactOperation | undefined) => {
    setSelection(operation ? operationKey(operation) : null);
    if (!recordingUrl || videoError || typeof operation?.videoTimeMs !== "number") {
      return;
    }
    const seconds = operation.videoTimeMs / 1000;
    const video = videoRef.current;
    if (!video || video.readyState === 0) {
      pendingVideoTimeRef.current = seconds;
      return;
    }
    video.currentTime = seconds;
    pendingVideoTimeRef.current = null;
  };

  // A link from the task summary is consumed only on mount. Later polls and
  // manual step selections must not jump back to the original screenshot.
  useEffect(() => {
    if (!initial) return;
    seekToOperation(initial);
    selectedRow.current?.scrollIntoView({ block: "center" });
  }, [initial]);

  const flushPendingSeek = () => {
    const video = videoRef.current;
    if (video?.duration && Number.isFinite(video.duration)) {
      setVideoDurationMs(video.duration * 1000);
    }
    const seconds = pendingVideoTimeRef.current;
    if (seconds === null || !video) {
      return;
    }
    video.currentTime = seconds;
    pendingVideoTimeRef.current = null;
  };

  if (!browserPreviewStatus && (!browserArtifacts?.available || (operations.length === 0 && resources.length === 0))) {
    return null;
  }

  const timelineDurationMs = Math.max(
    videoDurationMs,
    ...sessionOperations.map((operation) => operation.videoTimeMs ?? 0),
    1,
  );

  return (
    <section className="browser-artifacts">
      {showHeader ? (
        <div className="browser-artifacts-head">
          <span>浏览器录制</span>
          <strong>{operations.length}</strong>
        </div>
      ) : null}
      {browserPreviewStatus === "pending" ? <p role="status">浏览器预览准备中。</p> : null}
      {browserPreviewUrl ? (
        <a className="browser-live-link" href={browserPreviewUrl} rel="noreferrer" target="_blank">
          浏览器调试进行中 · 打开实时视图
        </a>
      ) : null}
      {sessionOperations.length > 0 ? (
        <div className="browser-recording-grid">
          <div className="browser-recording-stage">
            <div className="browser-recording-title">
              <strong>浏览器操作 · {sessionOperations.length} 步</strong>
              {sessions.length > 1 ? (
                <div className="browser-session-tabs" aria-label="录制会话" role="tablist">
                  {sessions.map((session, index) => (
                    <button
                      aria-selected={session.id === activeSession?.id}
                      className={session.id === activeSession?.id ? "selected" : ""}
                      key={session.id}
                      onClick={() => {
                        setActiveSessionId(session.id);
                        setSelection(null);
                      }}
                      role="tab"
                      title={session.id}
                      type="button"
                    >
                      会话 {index + 1}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
            {!listOnly ? (
              <video
                key={recordingUrl}
                className="browser-recording"
                aria-label="浏览器录像"
                controls
                onError={() => setVideoError(true)}
                onLoadedMetadata={flushPendingSeek}
                ref={videoRef}
                src={recordingUrl}
              >
                Browser recording
              </video>
            ) : videoError || timed.length > 0 ? (
              <div className="browser-recording-empty" role="status">视频不可用或已过期。</div>
            ) : null}
            {!listOnly && timed.length > 0 && (
              <div className="browser-timeline" aria-label="浏览器操作时间轴">
                {timed.map((operation) => {
                  const left = `${Math.min(100, Math.max(0, ((operation.videoTimeMs ?? 0) / timelineDurationMs) * 100))}%`;
                  return (
                    <button
                      aria-pressed={operationKey(operation) === selectedOperationKey}
                      aria-label={`${operation.action ?? "浏览器操作"} · ${formatDuration(operation.videoTimeMs ?? 0)}`}
                      className={operationKey(operation) === selectedOperationKey ? "browser-timeline-marker selected" : "browser-timeline-marker"}
                      key={operationKey(operation)}
                      onClick={() => seekToOperation(operation)}
                      style={{ left }}
                      type="button"
                    >
                      <span className="browser-timeline-dot" />
                      <span className="browser-timeline-tooltip">
                        {operation.screenshotUrl ? (
                          <img
                            alt=""
                            loading="lazy"
                            onError={(event) => {
                              (event.target as HTMLImageElement).style.display = "none";
                            }}
                            src={operation.screenshotUrl}
                          />
                        ) : null}
                        <strong>{operation.action ?? operation.status ?? "browser action"}</strong>
                        <span>{typeof operation.videoTimeMs === "number" ? formatDuration(operation.videoTimeMs) : operation.operationId}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
            {selected ? (
              <div className="browser-artifact-preview" aria-label="当前操作">
                <div className="browser-artifact-meta">
                  <strong>操作 {sessionOperations.indexOf(selected) + 1} · {selected.action ?? selected.status}</strong>
                  {selected.status ? <span className="browser-step-status" data-status={selected.status}>
                    {selected.status === "failed" ? "失败" : selected.status === "ok" ? "成功" : selected.status}
                  </span> : null}
                  {operationTime(selected.timestamp)}
                  {!listOnly && typeof selected.videoTimeMs === "number" ? <span>{formatDuration(selected.videoTimeMs)}</span> : null}
                </div>
                {selected.url ? <span className="browser-operation-url">{selected.url}</span> : null}
                {selected.screenshotUrl ? (
                  <Screenshot
                    key={selected.screenshotUrl}
                    url={selected.screenshotUrl}
                    step={sessionOperations.indexOf(selected) + 1}
                  />
                ) : <p className="browser-recording-empty">{selected.screenshotError ||
                  (selected.action === "screenshot" ? "截图不可用或已过期。" : "此操作没有截图。")}</p>}
              </div>
            ) : null}
          </div>
          <div className="browser-steps">
            <div className="browser-recording-title">
              <strong>操作时间轴</strong>
              <small>{!listOnly && timed.length ? "点击步骤定位录像" : "按操作顺序"}</small>
            </div>
            <div className="browser-artifact-list">
              {sessionOperations.map((operation, index) => (
                <div className="browser-step" key={operationKey(operation)} ref={operation === selected ? selectedRow : null}>
                  <button
                    data-step={index + 1}
                    aria-pressed={operation === selected}
                    className="browser-step-head"
                    onClick={() => seekToOperation(operation)}
                    type="button"
                  >
                    <strong>{operation.action ?? operation.status ?? "浏览器操作"}</strong>
                    <span className="browser-step-status" data-status={operation.status}>
                      {operation.status === "failed" ? "失败" : operation.status === "ok" ? "成功" : operation.status}
                    </span>
                    <span title={operation.operationId}>
                      {operationTime(operation.timestamp, " · ")}
                      {!listOnly && typeof operation.videoTimeMs === "number"
                        ? formatDuration(operation.videoTimeMs) : `操作 ${index + 1}`}
                    </span>
                  </button>
                  {operation.screenshotUrl ? (
                    <Screenshot
                      key={operation.screenshotUrl}
                      url={operation.screenshotUrl}
                      step={index + 1}
                      onSelect={() => seekToOperation(operation)}
                    />
                  ) : operation.screenshotError || (operation.action === "screenshot" && operation.status === "failed") ? (
                    <p className="browser-capture-error">{operation.status === "failed" ? "截图未生成，操作失败。" : "截图未生成。"}{operation.screenshotError}</p>
                  ) : operation.action === "screenshot" ? (
                    <p className="browser-recording-empty">截图不可用或已过期。</p>
                  ) : null}
                </div>
              ))}
            </div>
          </div>
        </div>
      ) : null}
      {browserArtifacts?.available ? <TestResources resources={resources} /> : null}
    </section>
  );
}

function resourceLink(value?: string) {
  if (!value || !URL.canParse(value)) return;
  const url = new URL(value);
  if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password) return url.href;
}

function TestResources({ resources }: { resources: BrowserArtifactResource[] }) {
  const uncleaned = resources.filter(resource => resource.status === "created").length;
  return (
    <details className="browser-artifacts__test-data" open>
      <summary>
        测试资源 · {resources.length} 条
        {uncleaned ? <span className="browser-resource-status">{uncleaned} 条未清理</span> : null}
      </summary>
      {resources.length === 0 ? <p>本次录制未登记测试资源。</p> : null}
      {resources.map(resource => {
        const cleaned = resource.status === "cleaned";
        const link = resourceLink(resource.url);
        return (
          <div className={`browser-artifacts__resource browser-artifacts__resource--${cleaned ? "cleaned" : "warning"}`}
            key={resource.name}>
            <div>
              <strong>{resource.name}</strong>
              <span className="browser-resource-status">{cleaned ? "已清理" : "未清理"}</span>
              <div className="browser-resource-meta">
                {resource.type ? <span>{resource.type}</span> : null}
                {resource.createdAt ? <span>创建于 {operationTime(resource.createdAt)}</span> : null}
                {cleaned && resource.cleanedAt ? <span>清理于 {operationTime(resource.cleanedAt)}</span> : null}
              </div>
              {resource.note ? <p>{resource.note}</p> : null}
            </div>
            {link ? (
              <a href={link} rel="noreferrer" target="_blank" title={link} aria-label={`查看资源 ${resource.name}`}>
                查看资源 <ExternalLink aria-hidden="true" size={14} />
              </a>
            ) : null}
          </div>
        );
      })}
    </details>
  );
}

function Screenshot({ url, step, onSelect }: { url: string; step: number; onSelect?: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [open, setOpen] = useState(false);
  const label = `操作 ${step} 的截图`;
  const missing = <p className="browser-recording-empty" role="status">截图不可用或已过期。</p>;
  if (unavailable && !open) return missing;
  return (
    <>
      <button
        aria-label={onSelect ? `选择并放大${label}` : `放大${label}`}
        className={onSelect ? "browser-thumbnail" : "browser-enlarge"}
        onClick={(event) => {
          event.currentTarget.focus();
          onSelect?.();
          setOpen(true);
          dialog.current?.showModal();
        }}
        type="button"
      >
        <img alt={label} loading="lazy" onError={() => setUnavailable(true)} src={url} />
        {!onSelect ? <span><ZoomIn aria-hidden="true" size={15} />放大截图</span> : null}
      </button>
      <dialog
        aria-label={label}
        className="browser-zoom"
        onClose={() => setOpen(false)}
        ref={dialog}
      >
        <header>
          <strong>{label}</strong>
          <button type="button" onClick={() => dialog.current?.close()}>关闭</button>
        </header>
        {open && (unavailable ? missing : <img alt={label} onError={() => setUnavailable(true)} src={url} />)}
      </dialog>
    </>
  );
}

export function TaskFact({ label, value, wide = false }: { label: string; value: string; wide?: boolean }) {
  return (
    <div className={wide ? "task-fact wide" : "task-fact"}>
      <span>{label}</span>
      <strong title={value}>{value}</strong>
    </div>
  );
}

function operationTime(value?: string, suffix = "") {
  if (!value || !Number.isFinite(Date.parse(value))) return null;
  return <><time dateTime={value}>{formatTime(value)}</time>{suffix}</>;
}

function groupSessions(operations: BrowserArtifactOperation[]): Array<{ id: string; operations: BrowserArtifactOperation[] }> {
  const groups = new Map<string, BrowserArtifactOperation[]>();
  for (const operation of operations) {
    const group = groups.get(operation.sessionId);
    if (group) {
      group.push(operation);
    } else {
      groups.set(operation.sessionId, [operation]);
    }
  }
  return [...groups].map(([id, sessionOperations]) => ({ id, operations: sessionOperations }));
}

function operationKey(operation: BrowserArtifactOperation): string {
  return `${operation.sessionId}:${operation.operationId}`;
}
