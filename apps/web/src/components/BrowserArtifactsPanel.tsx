import { formatDuration, formatTime } from "./shared.ts";
import { useEffect, useMemo, useRef, useState } from "react";
import type { BrowserArtifactOperation, TaskDetail } from "../api.ts";

export function BrowserArtifactsPanel({
  browserArtifacts,
  browserPreviewUrl,
  browserPreviewStatus,
  showHeader = true,
}: {
  browserArtifacts?: TaskDetail["browserArtifacts"];
  browserPreviewUrl?: TaskDetail["browserPreviewUrl"];
  browserPreviewStatus?: TaskDetail["browserPreviewStatus"];
  showHeader?: boolean;
}) {
  const operations = browserArtifacts?.operations ?? [];
  const resources = browserArtifacts?.resources ?? [];
  const uncleanedResources = resources.filter((resource) => resource.status === "created").length;
  const sessions = useMemo(() => groupSessions(operations), [operations]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(sessions.at(-1)?.id ?? null);
  const activeSession = sessions.find((session) => session.id === activeSessionId) ?? sessions.at(-1);
  const sessionOperations = activeSession?.operations ?? [];
  const recordingUrl = sessionOperations.find((operation) => operation.videoUrl)?.videoUrl;
  // Native reviews provide wall-clock timestamps without a video time base.
  // An action after a screenshot should not hide the image on first open.
  const listOnly = !recordingUrl && !sessionOperations.some((operation) => typeof operation.videoTimeMs === "number");
  const lastImage = listOnly ? sessionOperations.filter((operation) => operation.screenshotUrl).at(-1) : undefined;
  const [selection, setSelection] = useState<string | null>(null);
  const selected = sessionOperations.find((operation) => operationKey(operation) === selection)
    ?? lastImage ?? sessionOperations.at(-1);
  const selectedOperationKey = selected ? operationKey(selected) : null;
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const pendingVideoTimeRef = useRef<number | null>(null);
  const [videoDurationMs, setVideoDurationMs] = useState(0);
  const [videoError, setVideoError] = useState(false);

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
      {sessions.length > 1 ? (
        <div className="browser-session-tabs" role="tablist">
          {sessions.map((session) => (
            <button
              aria-selected={session.id === activeSession?.id}
              className={session.id === activeSession?.id ? "selected" : ""}
              key={session.id}
              onClick={() => {
                setActiveSessionId(session.id);
                setSelection(null);
              }}
              role="tab"
              type="button"
            >
              {session.id}
            </button>
          ))}
        </div>
      ) : null}
      {listOnly ? null : recordingUrl && !videoError ? (
        <video
          className="browser-recording"
          controls
          onError={() => setVideoError(true)}
          onLoadedMetadata={flushPendingSeek}
          ref={videoRef}
          src={recordingUrl}
        >
          Browser recording
        </video>
      ) : (
        <div className="browser-recording-empty">尚无完整的视频录制。</div>
      )}
      {!listOnly && (
      <div className="browser-timeline" aria-label="Browser operation timeline">
        {sessionOperations.map((operation) => {
          const left = `${Math.min(100, Math.max(0, ((operation.videoTimeMs ?? 0) / timelineDurationMs) * 100))}%`;
          return (
            <button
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
        <div className="browser-artifact-preview">
          {selected.screenshotUrl ? (
            <a href={selected.screenshotUrl} rel="noreferrer" target="_blank">
              <img
                alt={`Screenshot ${selected.operationId}`}
                onError={(event) => {
                  (event.target as HTMLImageElement).style.display = "none";
                }}
                src={selected.screenshotUrl}
              />
            </a>
          ) : null}
          <div className="browser-artifact-meta">
            {operationTime(selected.timestamp)}
            {typeof selected.videoTimeMs === "number" ? <span>{formatDuration(selected.videoTimeMs)}</span> : null}
            {selected.url ? <span title={selected.url}>{selected.url}</span> : null}
            {/* MR !84 review round 5: the row label prefers `action`, so a
                derived `degraded` status alone would never be shown. Render the
                capture failure itself — that is the audit signal. */}
            {selected.screenshotError
              ? <span title={selected.screenshotError}>screenshot failed: {selected.screenshotError}</span>
              : null}
          </div>
        </div>
      ) : null}
      <div className="browser-artifact-list">
        {sessionOperations.map((operation) => (
          <button
            aria-pressed={operation === selected}
            className={operationKey(operation) === selectedOperationKey ? "selected" : ""}
            key={operationKey(operation)}
            onClick={() => seekToOperation(operation)}
            type="button"
          >
            <strong>
              {operation.action ?? operation.status ?? "browser action"}
              {listOnly && operation.status === "failed" ? "（失败）" : null}
            </strong>
            {operation.screenshotError ? <span title={operation.screenshotError}>screenshot failed</span> : null}
            <span>
              {listOnly ? operationTime(operation.timestamp, " · ") : null}
              {typeof operation.videoTimeMs === "number" ? formatDuration(operation.videoTimeMs) : operation.operationId}
            </span>
          </button>
        ))}
      </div>
      {resources.length ? (
        <div className="browser-artifacts__test-data">
          <div className={uncleanedResources > 0 ? "browser-artifacts__resource-summary browser-artifacts__resource-summary--warning" : "browser-artifacts__resource-summary"}>
            <span>测试数据</span>
            <strong>{resources.length} 条测试数据，{uncleanedResources} 条未清理</strong>
          </div>
          <div className="browser-artifacts__resource-list">
            {resources.map((resource) => (
              <div
                className={resource.status === "created" ? "browser-artifacts__resource browser-artifacts__resource--warning" : "browser-artifacts__resource browser-artifacts__resource--cleaned"}
                key={resource.name}
              >
                <strong>{resource.name}</strong>
                {resource.type ? <span>{resource.type}</span> : null}
                {resource.url ? <a href={resource.url} rel="noreferrer" target="_blank">{resource.url}</a> : null}
                {resource.createdAt ? <time>创建 {formatTime(resource.createdAt)}</time> : null}
                {resource.status === "cleaned" && resource.cleanedAt ? <time>清理 {formatTime(resource.cleanedAt)}</time> : null}
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </section>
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
