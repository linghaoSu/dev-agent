import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  ChevronRight,
  Database,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type SyntheticEvent } from "react";

import {
  ApiError,
  deleteArtifactSource,
  fetchArtifactSources,
  garbageCollectArtifacts,
  setArtifactSourceEnabled,
  syncArtifactSource,
  upsertArtifactSource,
  type ArtifactGcResult,
  type ArtifactSource,
  type ArtifactSourceInput,
} from "../api.ts";
import { EmptyPanel } from "../components/EmptyPanel.tsx";
import { LoadingPanel } from "../components/LoadingPanel.tsx";

interface SourceDraft {
  sourceId: string;
  url: string;
  aliases: string;
  checkMethod: ArtifactSource["checkMethod"];
  intervalMinutes: string;
  enabled: boolean;
}

interface PageNotice {
  tone: "success" | "warning";
  message: string;
}

const emptyDraft: SourceDraft = {
  sourceId: "",
  url: "",
  aliases: "",
  checkMethod: "etag",
  intervalMinutes: "60",
  enabled: true,
};

const shanghaiDateTimeFormatter = new Intl.DateTimeFormat("zh-CN", {
  dateStyle: "short",
  timeStyle: "short",
  timeZone: "Asia/Shanghai",
});
const byteNumberFormatter = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
const roundedByteNumberFormatter = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 });

export function ArtifactSourcesView({
  refreshToken,
  onUnauthorized,
}: {
  refreshToken: number;
  onUnauthorized: () => void;
}) {
  const [sources, setSources] = useState<ArtifactSource[] | null>(null);
  const [editor, setEditor] = useState<SourceDraft | null>(null);
  const [editingSourceId, setEditingSourceId] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [notice, setNotice] = useState<PageNotice | null>(null);
  const [gcPreview, setGcPreview] = useState<ArtifactGcResult | null>(null);
  const [gcResult, setGcResult] = useState<ArtifactGcResult | null>(null);
  const sourceStateEpoch = useRef(0);

  const handleError = useCallback((caught: unknown, target: "page" | "form" = "page") => {
    if (caught instanceof ApiError && caught.status === 401) {
      onUnauthorized();
      return;
    }
    const message = caught instanceof Error ? caught.message : String(caught);
    if (target === "form") setFormError(message);
    else setError(message);
  }, [onUnauthorized]);

  const loadSources = useCallback(async () => {
    const requestEpoch = ++sourceStateEpoch.current;
    setError(null);
    try {
      const next = await fetchArtifactSources();
      if (requestEpoch !== sourceStateEpoch.current) return;
      setSources(sortSources(next));
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) {
        handleError(caught);
        return;
      }
      if (requestEpoch !== sourceStateEpoch.current) return;
      handleError(caught);
      setSources((current) => current ?? []);
    }
  }, [handleError]);

  useEffect(() => {
    void loadSources();
  }, [loadSources, refreshToken]);

  const summary = useMemo(() => {
    const items = sources ?? [];
    return {
      enabled: items.filter((source) => source.enabled).length,
      synced: items.filter((source) => source.currentDigest).length,
      unhealthy: items.filter((source) => source.lastError).length,
    };
  }, [sources]);

  const replaceSource = (source: ArtifactSource) => {
    // A mutation result is newer than every list request that started before it.
    // Invalidating those requests prevents a late GET from resurrecting deleted
    // sources or overwriting a successful upsert/sync with stale Registry state.
    sourceStateEpoch.current += 1;
    setGcPreview(null);
    setSources((current) => sortSources([
      ...(current ?? []).filter((item) => item.sourceId !== source.sourceId),
      source,
    ]));
  };

  const beginCreate = () => {
    setEditingSourceId(null);
    setEditor({ ...emptyDraft });
    setFormError(null);
    setNotice(null);
  };

  const beginEdit = (source: ArtifactSource) => {
    setEditingSourceId(source.sourceId);
    setEditor({
      sourceId: source.sourceId,
      url: source.url,
      aliases: source.aliases.join("\n"),
      checkMethod: source.checkMethod,
      intervalMinutes: source.intervalMs === 0 ? "0" : String(source.intervalMs / 60_000),
      enabled: source.enabled,
    });
    setFormError(null);
    setNotice(null);
  };

  const saveSource = async () => {
    if (!editor) return;
    let input: ArtifactSourceInput;
    try {
      input = inputFromDraft(editor);
    } catch (caught) {
      setFormError(caught instanceof Error ? caught.message : String(caught));
      return;
    }
    setPendingAction("save");
    setFormError(null);
    try {
      const source = await upsertArtifactSource(input);
      replaceSource(source);
      setEditor(null);
      setEditingSourceId(null);
      setNotice({ tone: "success", message: `已保存制品源 ${source.sourceId}。` });
    } catch (caught) {
      handleError(caught, "form");
    } finally {
      setPendingAction(null);
    }
  };

  const syncSource = async (source: ArtifactSource) => {
    setPendingAction(`sync:${source.sourceId}`);
    setError(null);
    setNotice(null);
    try {
      const synced = await syncArtifactSource(source.sourceId);
      replaceSource(synced);
      setNotice({ tone: "success", message: `已同步制品源 ${source.sourceId}。` });
    } catch (caught) {
      handleError(caught);
    } finally {
      setPendingAction(null);
    }
  };

  const syncAllSources = async () => {
    const targets = (sources ?? []).filter((source) => source.enabled);
    if (targets.length === 0) {
      // Returning silently here reads as a broken button or a dead sync
      // service; say why nothing happened instead.
      setNotice({ tone: "warning", message: "没有启用的制品源，未发起同步。" });
      return;
    }
    setPendingAction("sync:all");
    setError(null);
    setNotice(null);
    let succeeded = 0;
    const failures: string[] = [];
    // Sequential so each result flows through the same epoch guard as a single
    // sync; a parallel burst would also hammer every upstream at once.
    for (const source of targets) {
      try {
        replaceSource(await syncArtifactSource(source.sourceId));
        succeeded += 1;
      } catch (caught) {
        if (caught instanceof ApiError && caught.status === 401) {
          handleError(caught);
          setPendingAction(null);
          return;
        }
        failures.push(source.sourceId);
      }
    }
    setPendingAction(null);
    setNotice(failures.length > 0
      ? { tone: "warning", message: `已同步 ${succeeded} 个制品源；${failures.length} 个失败：${failures.join("、")}。` }
      : { tone: "success", message: `已同步全部 ${succeeded} 个启用的制品源。` });
  };

  const toggleSource = async (source: ArtifactSource) => {
    setPendingAction(`toggle:${source.sourceId}`);
    setError(null);
    setNotice(null);
    try {
      // Submit only the enabled flag. A full upsert from a stale page would
      // write back this page's cached url/aliases and, when the url differs,
      // clear currentDigest as a side effect of toggling.
      const updated = await setArtifactSourceEnabled(source.sourceId, !source.enabled);
      replaceSource(updated);
      setNotice({ tone: "success", message: `已${updated.enabled ? "启用" : "停用"}制品源 ${source.sourceId}。` });
    } catch (caught) {
      handleError(caught);
    } finally {
      setPendingAction(null);
    }
  };

  const removeSource = async (source: ArtifactSource) => {
    const confirmed = window.confirm(
      `确认删除制品源 ${source.sourceId}？\n\n这会移除源配置与别名，但不会立即删除已下载的 blob；未被引用的 blob 将等待 GC 清理。`,
    );
    if (!confirmed) return;
    setPendingAction(`delete:${source.sourceId}`);
    setError(null);
    setNotice(null);
    try {
      await deleteArtifactSource(source.sourceId);
      sourceStateEpoch.current += 1;
      setSources((current) => current?.filter((item) => item.sourceId !== source.sourceId) ?? []);
      if (editingSourceId === source.sourceId) {
        setEditor(null);
        setEditingSourceId(null);
      }
      setGcPreview(null);
      setNotice({ tone: "success", message: `已删除制品源 ${source.sourceId}；blob 尚未清理。` });
    } catch (caught) {
      handleError(caught);
    } finally {
      setPendingAction(null);
    }
  };

  const previewGc = async () => {
    setPendingAction("gc:preview");
    setError(null);
    setNotice(null);
    setGcResult(null);
    try {
      setGcPreview(await garbageCollectArtifacts(true));
    } catch (caught) {
      handleError(caught);
    } finally {
      setPendingAction(null);
    }
  };

  const executeGc = async () => {
    if (!gcPreview) return;
    const orphaned = gcStats(gcPreview, "orphaned");
    const orphanedCapabilities = gcCapabilityStats(gcPreview, "orphaned");
    const scannedTemporary = gcTemporaryStats(gcPreview, "scanned");
    if (!window.confirm(
      `确认清理 ${orphaned.count} 个未引用 blob（${formatBytes(orphaned.bytes)}）、${orphanedCapabilities.count} 个 TaskStore 中已不存在任务的 capability 目录（${formatBytes(orphanedCapabilities.bytes)}），以及 ${scannedTemporary.count} 个中断下载残留（${formatBytes(scannedTemporary.bytes)}）？此操作不可撤销。`,
    )) return;
    setPendingAction("gc:execute");
    setError(null);
    setNotice(null);
    try {
      const result = await garbageCollectArtifacts(false, gcPreview.snapshotHash);
      setGcResult(result);
      setGcPreview(null);
      const deleted = gcStats(result, "deleted");
      const failed = gcStats(result, "failed");
      const deletedCapabilities = gcCapabilityStats(result, "deleted");
      const failedCapabilities = gcCapabilityStats(result, "failed");
      const deletedTemporary = gcTemporaryStats(result, "deleted");
      const failedTemporary = gcTemporaryStats(result, "failed");
      const failureCount = failed.count + failedCapabilities.count + failedTemporary.count;
      setNotice(failureCount > 0
        ? {
            tone: "warning",
            message: `GC 部分完成：已删除 ${deleted.count} 个 blob、${deletedCapabilities.count} 个 capability 目录和 ${deletedTemporary.count} 个中断下载残留；${failureCount} 项删除失败。`,
          }
        : {
            tone: "success",
            message: `GC 已完成：删除 ${deleted.count} 个 blob、${deletedCapabilities.count} 个 capability 目录和 ${deletedTemporary.count} 个中断下载残留，释放 ${formatBytes(deleted.bytes + deletedCapabilities.bytes + deletedTemporary.bytes)}。`,
          });
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 409) {
        setGcPreview(null);
        setError("GC 候选已变化，请重新运行 GC 预览后再确认。");
        return;
      }
      handleError(caught);
    } finally {
      setPendingAction(null);
    }
  };

  const [expandedSourceId, setExpandedSourceId] = useState<string | null>(null);

  return (
    <div className="artifact-sources-view">
      {/* Design's ".as-toolbar": primary actions inline with the GC readout. */}
      <div className="as-toolbar">
        <button
          className="btn btn-primary"
          disabled={editor !== null || sources === null || pendingAction !== null}
          onClick={beginCreate}
          type="button"
        >
          <Plus aria-hidden="true" size={13} />
          新增制品源
        </button>
        <button
          className="btn"
          disabled={pendingAction !== null || editor !== null || !sources?.length}
          onClick={() => void syncAllSources()}
          type="button"
        >
          <RefreshCw aria-hidden="true" size={13} />
          {pendingAction === "sync:all" ? "同步中" : "全部同步"}
        </button>
        <button
          className="btn btn-danger"
          disabled={pendingAction !== null || editor !== null}
          onClick={() => void previewGc()}
          type="button"
        >
          <Trash2 aria-hidden="true" size={13} />
          {pendingAction === "gc:preview" ? "分析中" : "GC 垃圾回收"}
        </button>
        <div className="gc-readout" aria-label="制品缓存读数">
          <span>已注册 <b>{sources?.length ?? "—"}</b></span>
          <span>已启用 <b>{summary.enabled}</b></span>
          <span>已有版本 <b>{summary.synced}</b></span>
          <span className={summary.unhealthy > 0 ? "has-error" : undefined}>同步异常 <b>{summary.unhealthy}</b></span>
        </div>
      </div>

      <div className="artifact-feedback" aria-live="polite">
        {error ? (
          <div className="notice error" role="alert">
            <span>{error}</span>
            <button className="text-button" onClick={() => void loadSources()} type="button">刷新列表</button>
          </div>
        ) : null}
        {notice ? (
          <div className={`notice ${notice.tone}`}>
            {notice.tone === "warning"
              ? <AlertTriangle aria-hidden="true" size={15} />
              : <CheckCircle2 aria-hidden="true" size={15} />}
            {notice.message}
          </div>
        ) : null}
      </div>

      {editor ? (
        <SourceEditor
          draft={editor}
          editing={editingSourceId !== null}
          error={formError}
          saving={pendingAction === "save"}
          onCancel={() => {
            setEditor(null);
            setEditingSourceId(null);
            setFormError(null);
          }}
          onChange={setEditor}
          onSave={() => void saveSource()}
        />
      ) : null}

      {gcPreview || gcResult ? (
        <GcPanel
          result={gcPreview ?? gcResult!}
          preview={Boolean(gcPreview)}
          busy={pendingAction !== null || editor !== null}
          executing={pendingAction === "gc:execute"}
          onCancel={() => setGcPreview(null)}
          onExecute={() => void executeGc()}
        />
      ) : null}

      <section className="panel source-list-panel" aria-labelledby="source-list-heading">
        <div className="panel-head">
          <div>
            <h2 id="source-list-heading">制品源</h2>
            <p>任务只会固定已启用且已有 current digest 的源。</p>
          </div>
          <span className="cnt">{sources ? `${sources.length} 个 · ${summary.enabled} 启用` : "—"}</span>
          <button className="icon-button" aria-label="刷新制品源" disabled={pendingAction !== null} onClick={() => void loadSources()} type="button">
            <RefreshCw aria-hidden="true" size={16} />
          </button>
        </div>
        {sources === null ? <LoadingPanel label="正在读取制品源…" /> : null}
        {sources?.length === 0 && !error ? (
          <EmptyPanel
            hint="新增后先手动同步一次，任务才能固定版本"
            icon={<Database size={24} />}
            label="还没有制品源"
          />
        ) : null}
        {sources && sources.length > 0 ? (
          <div className="as-table-scroll">
            <table className="as-table">
              <thead>
                <tr>
                  <th>sourceId / URL</th>
                  <th>别名</th>
                  <th>类型</th>
                  <th>校验</th>
                  <th>同步间隔</th>
                  <th>状态</th>
                  <th>digest</th>
                  <th>最近同步</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {sources.map((source) => (
                  <SourceRow
                    busy={pendingAction !== null || editor !== null}
                    expanded={expandedSourceId === source.sourceId}
                    key={source.sourceId}
                    source={source}
                    onDelete={() => void removeSource(source)}
                    onEdit={() => beginEdit(source)}
                    onSync={() => void syncSource(source)}
                    onToggle={() => void toggleSource(source)}
                    onToggleExpand={() =>
                      setExpandedSourceId((current) => (current === source.sourceId ? null : source.sourceId))}
                    pendingAction={pendingAction}
                  />
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </section>

      <p className="as-note">
        制品按 digest 内容寻址缓存 · agent 通过别名引用 · 删除源不会立即删除已下载的 blob，未被引用的 blob 等待 GC 清理
      </p>
    </div>
  );
}

function SourceRow({
  source,
  busy,
  expanded,
  pendingAction,
  onEdit,
  onSync,
  onToggle,
  onToggleExpand,
  onDelete,
}: {
  source: ArtifactSource;
  busy: boolean;
  expanded: boolean;
  pendingAction: string | null;
  onEdit: () => void;
  onSync: () => void;
  onToggle: () => void;
  onToggleExpand: () => void;
  onDelete: () => void;
}) {
  const rowClass = [
    source.enabled ? null : "disabled",
    source.lastError ? "has-error" : null,
  ].filter(Boolean).join(" ");
  return (
    <>
      <tr className={rowClass || undefined}>
        <td>
          <div className="as-id">{source.sourceId}</div>
          <span className="as-url" title={source.url}>{source.url}</span>
        </td>
        <td>
          {source.aliases.length > 0
            ? source.aliases.map((alias) => <span className="as-alias" key={alias} title={alias}>{alias}</span>)
            : <span className="as-empty">—</span>}
        </td>
        <td><span className={source.kind === "design-source" ? "as-type design" : "as-type"}>{source.kind === "design-source" ? "设计稿" : source.kind}</span></td>
        <td>{source.checkMethod}</td>
        <td>{formatIntervalShort(source.intervalMs)}</td>
        <td>
          <span className={source.enabled ? "status-chip enabled" : "status-chip superseded"}>
            {source.enabled ? "启用" : "已禁用"}
          </span>
        </td>
        <td title={source.currentDigest ?? undefined}>
          {source.currentDigest ? shortDigest(source.currentDigest) : <span className="as-empty">—</span>}
        </td>
        <td className={source.lastError ? "as-err" : undefined} title={formatTime(source.lastSyncedAt)}>
          {formatRelativeTime(source.lastSyncedAt)}
          {source.lastError ? <span className="as-err-msg" title={source.lastError}> · {source.lastError}</span> : null}
        </td>
        <td className="as-actions">
          <div className="as-actions-inner">
            <button className="text-button" disabled={busy} onClick={onSync} type="button">
              {pendingAction === `sync:${source.sourceId}` ? "同步中" : "立即同步"}
            </button>
            <button
              className="icon-button"
              aria-expanded={expanded}
              aria-label={`${source.sourceId} 更多操作`}
              onClick={onToggleExpand}
              type="button"
            >
              <ChevronRight aria-hidden="true" className={expanded ? "as-caret open" : "as-caret"} size={14} />
            </button>
          </div>
        </td>
      </tr>
      {expanded ? (
        <tr className="as-detail-row">
          <td colSpan={9}>
            <ol className="source-version-rail" aria-label={`${source.sourceId} 版本状态`}>
              <li className="complete">
                <span className="rail-marker"><CheckCircle2 aria-hidden="true" size={13} /></span>
                <div><small>源配置</small><strong>{formatInterval(source.intervalMs)}</strong><time>{formatTime(source.updatedAt)}</time></div>
              </li>
              <li className={source.lastCheckedAt ? source.lastError ? "failed" : "complete" : "pending"}>
                <span className="rail-marker">{source.lastError ? <AlertTriangle aria-hidden="true" size={13} /> : <RefreshCw aria-hidden="true" size={12} />}</span>
                <div><small>最近检查</small><strong>{source.lastError ? "同步异常" : source.lastCheckedAt ? "检查完成" : "等待首次同步"}</strong><time>{formatTime(source.lastCheckedAt)}</time></div>
              </li>
              <li className={source.currentDigest ? "complete" : "pending"}>
                <span className="rail-marker"><Archive aria-hidden="true" size={12} /></span>
                <div><small>当前版本</small><strong title={source.currentDigest ?? undefined}>{source.currentDigest ? shortDigest(source.currentDigest) : "尚无可固定版本"}</strong><time>{formatTime(source.lastSyncedAt)}</time></div>
              </li>
            </ol>
            {source.lastError ? (
              <div className="source-error" role="status">
                <AlertTriangle aria-hidden="true" size={15} />
                <span><strong>最近同步失败</strong>{source.lastError}</span>
              </div>
            ) : null}
            <div className="as-row-actions">
              <button className="text-button" disabled={busy} onClick={onEdit} type="button">
                <Pencil aria-hidden="true" size={13} />编辑
              </button>
              <button className="text-button" disabled={busy} onClick={onToggle} type="button">
                {pendingAction === `toggle:${source.sourceId}`
                  ? "保存中"
                  : source.enabled ? "停用任务匹配" : "启用任务匹配"}
              </button>
              <button className="danger-button compact-danger" disabled={busy} onClick={onDelete} type="button">
                <Trash2 aria-hidden="true" size={13} />
                {pendingAction === `delete:${source.sourceId}` ? "删除中" : "删除"}
              </button>
              <span className="as-delete-hint">删除源不会立即删除已下载的 blob，未被引用的 blob 等待 GC 清理。</span>
            </div>
          </td>
        </tr>
      ) : null}
    </>
  );
}

function SourceEditor({
  draft,
  editing,
  error,
  saving,
  onCancel,
  onChange,
  onSave,
}: {
  draft: SourceDraft;
  editing: boolean;
  error: string | null;
  saving: boolean;
  onCancel: () => void;
  onChange: (draft: SourceDraft) => void;
  onSave: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    // showModal() is the only way to get the top layer plus ::backdrop; React
    // cannot express that through the `open` attribute.
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  // Esc closes a native dialog without telling React, which would leave `editor`
  // set and the toolbar permanently disabled. Route it through onCancel instead.
  const handleDialogCancel = (event: SyntheticEvent<HTMLDialogElement>) => {
    event.preventDefault();
    if (!saving) onCancel();
  };

  const handleBackdropClick = (event: MouseEvent<HTMLDialogElement>) => {
    if (event.target === dialogRef.current && !saving) onCancel();
  };

  return (
    <dialog className="source-editor-dialog" ref={dialogRef} aria-labelledby="source-editor-heading" onCancel={handleDialogCancel} onClick={handleBackdropClick}>
      <div className="modal-head">
        <div>
          <h2 id="source-editor-heading">{editing ? `编辑 ${draft.sourceId}` : "新增制品源"}</h2>
          <p>原始地址用于服务端同步；任务里的 Sketch share URL 通过 document ID 别名匹配此源。</p>
        </div>
        <button className="icon-button" aria-label="关闭编辑器" disabled={saving} onClick={onCancel} type="button">
          <X aria-hidden="true" size={16} />
        </button>
      </div>
      <form className="source-form" onSubmit={(event) => { event.preventDefault(); onSave(); }}>
        <div className="modal-body">
        <label className="source-field">
          <span>Source ID</span>
          <input
            autoComplete="off"
            maxLength={64}
            pattern={"[A-Za-z0-9][A-Za-z0-9._\\-]{0,63}"}
            placeholder="design-system-main"
            readOnly={editing}
            required
            value={draft.sourceId}
            onChange={(event) => onChange({ ...draft, sourceId: event.currentTarget.value })}
          />
          <small>创建后不可修改；允许字母、数字、点、下划线和连字符。</small>
        </label>
        <div className="source-field fixed-source-type">
          <span>资源类型</span>
          <strong><Database aria-hidden="true" size={14} /> design-source / sketch</strong>
          <small>当前 Registry 只接受 Sketch 制品源。</small>
        </div>
        <label className="source-field source-field-wide">
          <span>原始 .sketch 地址</span>
          <input
            inputMode="url"
            placeholder="https://artifacts.example/design.sketch"
            required
            type="url"
            value={draft.url}
            onChange={(event) => onChange({ ...draft, url: event.currentTarget.value })}
          />
          <small>必须直接返回 ZIP 格式的 .sketch 内容；服务端不跟随重定向。</small>
        </label>
        <label className="source-field source-field-wide">
          <span>Sketch document ID 别名</span>
          <textarea
            aria-describedby="source-alias-help"
            placeholder="550e8400-e29b-41d4-a716-446655440000"
            required
            rows={3}
            value={draft.aliases}
            onChange={(event) => onChange({ ...draft, aliases: event.currentTarget.value })}
          />
          <small id="source-alias-help">每行或逗号分隔一个 share URL 中的 document ID；别名在全局唯一。</small>
        </label>
        <label className="source-field">
          <span>变更检测</span>
          <select value={draft.checkMethod} onChange={(event) => onChange({ ...draft, checkMethod: event.currentTarget.value as ArtifactSource["checkMethod"] })}>
            <option value="etag">ETag（优先）</option>
            <option value="hash">完整内容哈希</option>
          </select>
          <small>源不提供可靠 ETag 时选择完整内容哈希。</small>
        </label>
        <label className="source-field">
          <span>自动同步间隔（分钟）</span>
          <input
            min="0"
            required
            step="any"
            type="number"
            value={draft.intervalMinutes}
            onChange={(event) => onChange({ ...draft, intervalMinutes: event.currentTarget.value })}
          />
          <small>0 表示仅手动同步；其他值至少为 1 分钟。</small>
        </label>
        <label className="source-enabled-field">
          <input checked={draft.enabled} type="checkbox" onChange={(event) => onChange({ ...draft, enabled: event.currentTarget.checked })} />
          <span><strong>启用任务匹配</strong><small>停用后保留配置和版本，但新任务不会固定此源。</small></span>
        </label>
        {error ? <div className="notice error source-form-error" role="alert">{error}</div> : null}
        </div>
        <div className="modal-foot">
          <button className="text-button" disabled={saving} onClick={onCancel} type="button">取消</button>
          <button className="text-button primary-button" disabled={saving} type="submit">
            <Save aria-hidden="true" size={14} />
            {saving ? "保存中" : "保存"}
          </button>
        </div>
      </form>
    </dialog>
  );
}

function GcPanel({
  result,
  preview,
  busy,
  executing,
  onCancel,
  onExecute,
}: {
  result: ArtifactGcResult;
  preview: boolean;
  busy: boolean;
  executing: boolean;
  onCancel: () => void;
  onExecute: () => void;
}) {
  const scanned = gcStats(result, "scanned");
  const retained = gcStats(result, "retained");
  const orphaned = gcStats(result, "orphaned");
  const deleted = gcStats(result, "deleted");
  const failed = gcStats(result, "failed");
  const scannedCapabilities = gcCapabilityStats(result, "scanned");
  const retainedCapabilities = gcCapabilityStats(result, "retained");
  const orphanedCapabilities = gcCapabilityStats(result, "orphaned");
  const deletedCapabilities = gcCapabilityStats(result, "deleted");
  const failedCapabilities = gcCapabilityStats(result, "failed");
  const scannedTemporary = gcTemporaryStats(result, "scanned");
  const deletedTemporary = gcTemporaryStats(result, "deleted");
  const failedTemporary = gcTemporaryStats(result, "failed");
  const failures = Array.isArray(result.failures) ? result.failures.slice(0, 20) : [];
  const partial = !preview && (failed.count > 0 || failedCapabilities.count > 0 || failures.length > 0);
  const candidateCount = orphaned.count + orphanedCapabilities.count + scannedTemporary.count;
  return (
    <section className={partial ? "artifact-sources-panel gc-panel has-failures" : "artifact-sources-panel gc-panel"} aria-labelledby="gc-heading">
      <div className="panel-head compact">
        <div>
          <h2 id="gc-heading">{preview ? "GC Dry-run 预览" : partial ? "GC 部分完成" : "最近一次 GC 结果"}</h2>
          <p>{preview
            ? "只分析 blob 与 capability 目录的引用关系，尚未删除任何文件。"
            : partial
              ? "部分候选项删除失败；成功删除的项目不会回滚。"
              : "清理已执行，以下为服务端返回的最终统计。"}</p>
        </div>
        {preview ? (
          <button className="icon-button" aria-label="关闭 GC 预览" disabled={busy} onClick={onCancel} type="button"><X aria-hidden="true" size={16} /></button>
        ) : null}
      </div>
      <div className="gc-body">
        <section className="gc-stat-section" aria-labelledby="gc-blob-heading">
          <div className="gc-section-head">
            <h3 id="gc-blob-heading">Artifact blobs</h3>
            <span>按 Registry 与现存任务 capability pin 判断引用</span>
          </div>
          <div className="gc-metrics">
            <GcMetric label="已扫描" value={scanned} />
            <GcMetric label="继续保留" value={retained} />
            <GcMetric label="未被引用" tone={orphaned.count > 0 ? "warning" : undefined} value={orphaned} />
            <GcMetric label={preview ? "将删除" : "已删除"} tone={(preview ? orphaned.count : deleted.count) > 0 ? "danger" : undefined} value={preview ? orphaned : deleted} />
            <GcMetric label="删除失败" tone={failed.count > 0 ? "danger" : undefined} value={failed} />
          </div>
        </section>
        <section className="gc-stat-section" aria-labelledby="gc-capabilities-heading">
          <div className="gc-section-head">
            <h3 id="gc-capabilities-heading">Task capability 目录</h3>
            <span>TaskStore 中不存在对应任务的目录才属于 orphan</span>
          </div>
          <div className="gc-metrics">
            <GcMetric label="已扫描" value={scannedCapabilities} />
            <GcMetric label="继续保留" value={retainedCapabilities} />
            <GcMetric label="孤儿目录" tone={orphanedCapabilities.count > 0 ? "warning" : undefined} value={orphanedCapabilities} />
            <GcMetric label={preview ? "将删除" : "已删除"} tone={(preview ? orphanedCapabilities.count : deletedCapabilities.count) > 0 ? "danger" : undefined} value={preview ? orphanedCapabilities : deletedCapabilities} />
            <GcMetric label="删除失败" tone={failedCapabilities.count > 0 ? "danger" : undefined} value={failedCapabilities} />
          </div>
        </section>
        <section className="gc-stat-section" aria-labelledby="gc-temporary-heading">
          <div className="gc-section-head">
            <h3 id="gc-temporary-heading">中断下载残留</h3>
            <span>进程被强杀或宿主重启后遗留的 .tmp-* 分片，一律回收</span>
          </div>
          <div className="gc-metrics">
            <GcMetric label="已扫描" value={scannedTemporary} />
            <GcMetric label={preview ? "将删除" : "已删除"} tone={(preview ? scannedTemporary.count : deletedTemporary.count) > 0 ? "danger" : undefined} value={preview ? scannedTemporary : deletedTemporary} />
            <GcMetric label="删除失败" tone={failedTemporary.count > 0 ? "danger" : undefined} value={failedTemporary} />
          </div>
        </section>
        {failures.length > 0 ? (
          <section className="gc-failures" aria-labelledby="gc-failures-heading">
            <div className="gc-section-head">
              <h3 id="gc-failures-heading">删除失败详情</h3>
              <span>显示前 {Math.min(result.failures.length, 20)} / {result.failures.length} 项</span>
            </div>
            <ul>
              {failures.map((failure) => (
                <li key={`${failure.kind}:${failure.id}`}>
                  <span>{failure.kind === "capabilities" ? "capability" : failure.kind === "temporary" ? "临时文件" : "blob"}</span>
                  <code>{safeFailureText(failure.id, 96)}</code>
                  <p>{safeFailureText(failure.message, 180)}</p>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {preview ? (
          <div className="gc-confirm-row">
            <p>{candidateCount === 0
              ? "没有可清理的 blob 或 capability 目录。"
              : `执行后将永久删除 ${orphaned.count} 个未引用 blob，以及 ${orphanedCapabilities.count} 个已失去 TaskStore 任务的 capability 目录。`}</p>
            <button className="danger-button" disabled={busy || candidateCount === 0} onClick={onExecute} type="button">
              <Trash2 aria-hidden="true" size={14} />
              {executing ? "清理中" : "确认执行 GC"}
            </button>
          </div>
        ) : null}
      </div>
    </section>
  );
}

function GcMetric({ label, value, tone }: { label: string; value: { count: number; bytes: number }; tone?: "warning" | "danger" }) {
  return <div className={tone ? `gc-metric ${tone}` : "gc-metric"}><span>{label}</span><strong>{value.count} 个</strong><small>{formatBytes(value.bytes)}</small></div>;
}

function inputFromDraft(draft: SourceDraft): ArtifactSourceInput {
  const sourceId = draft.sourceId.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(sourceId)) {
    throw new Error("Source ID 必须是 1–64 位安全标识符。");
  }
  const url = draft.url.trim();
  if (!url) throw new Error("请填写原始 .sketch 地址。");
  const aliases = [...new Set(draft.aliases.split(/[\n,]+/).map((value) => value.trim()).filter(Boolean))];
  if (aliases.length === 0) throw new Error("请至少填写一个 Sketch document ID。");
  const intervalMinutes = Number(draft.intervalMinutes);
  const intervalMs = intervalMinutes * 60_000;
  if (
    !Number.isFinite(intervalMinutes) ||
    intervalMinutes < 0 ||
    (intervalMinutes > 0 && intervalMinutes < 1) ||
    !Number.isInteger(intervalMs)
  ) {
    throw new Error("同步间隔必须是 0，或至少 1 分钟的有效数值。");
  }
  return {
    sourceId,
    kind: "design-source",
    format: "sketch",
    url,
    aliases,
    checkMethod: draft.checkMethod,
    intervalMs,
    enabled: draft.enabled,
  };
}

function gcStats(result: ArtifactGcResult, name: "scanned" | "retained" | "orphaned" | "deleted" | "failed"): { count: number; bytes: number } {
  const nested = result[name];
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    const row = nested as Record<string, unknown>;
    return { count: safeNumber(row.count), bytes: safeNumber(row.bytes) };
  }
  const legacyCount = name === "orphaned" ? result.candidateCount : result[`${name}Count`];
  const legacyBytes = name === "orphaned" ? result.candidateBytes : result[`${name}Bytes`];
  return { count: safeNumber(legacyCount), bytes: safeNumber(legacyBytes) };
}

function gcCapabilityStats(
  result: ArtifactGcResult,
  name: "scanned" | "retained" | "orphaned" | "deleted" | "failed",
): { count: number; bytes: number } {
  return gcNestedStats(result.capabilities, name);
}

function gcTemporaryStats(
  result: ArtifactGcResult,
  name: "scanned" | "orphaned" | "deleted" | "failed",
): { count: number; bytes: number } {
  return gcNestedStats(result.temporary, name);
}

function gcNestedStats(group: unknown, name: string): { count: number; bytes: number } {
  if (!group || typeof group !== "object" || Array.isArray(group)) {
    return { count: 0, bytes: 0 };
  }
  const nested = (group as Record<string, unknown>)[name];
  if (!nested || typeof nested !== "object" || Array.isArray(nested)) {
    return { count: 0, bytes: 0 };
  }
  const row = nested as Record<string, unknown>;
  return { count: safeNumber(row.count), bytes: safeNumber(row.bytes) };
}

function safeFailureText(value: unknown, maxLength: number): string {
  const normalized = String(value ?? "unknown").replace(/\s+/g, " ").trim();
  return normalized.length > maxLength ? `${normalized.slice(0, maxLength - 1)}…` : normalized;
}

function safeNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function sortSources(sources: ArtifactSource[]): ArtifactSource[] {
  return sources.slice().sort((left, right) => left.sourceId.localeCompare(right.sourceId));
}

function shortDigest(digest: string): string {
  const hash = digest.startsWith("sha256:") ? digest.slice(7) : digest;
  return `sha256:${hash.slice(0, 12)}…`;
}

function formatInterval(intervalMs: number): string {
  if (intervalMs === 0) return "仅手动同步";
  const minutes = intervalMs / 60_000;
  if (Number.isInteger(minutes / 60)) return `每 ${minutes / 60} 小时`;
  return `每 ${minutes} 分钟`;
}

/** Design's compact interval column: "30m", "6h", "—" for manual-only. */
function formatIntervalShort(intervalMs: number): string {
  if (intervalMs === 0) return "—";
  const minutes = intervalMs / 60_000;
  if (minutes >= 60 && Number.isInteger(minutes / 60)) return `${minutes / 60}h`;
  return `${minutes}m`;
}

/**
 * Design's "最近同步" column reads as elapsed time. The absolute timestamp stays
 * reachable through the cell's title so precision is never actually lost.
 */
function formatRelativeTime(value: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return "—";
  const seconds = Math.round((Date.now() - date.valueOf()) / 1000);
  if (seconds < 0) return shanghaiDateTimeFormatter.format(date);
  if (seconds < 60) return "刚刚";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m 前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h 前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d 前`;
  return shanghaiDateTimeFormatter.format(date);
}

function formatTime(value: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return "—";
  return shanghaiDateTimeFormatter.format(date);
}

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let size = value / 1024;
  let unit = units[0]!;
  for (let index = 1; index < units.length && size >= 1024; index += 1) {
    size /= 1024;
    unit = units[index]!;
  }
  const formatter = size >= 10 ? roundedByteNumberFormatter : byteNumberFormatter;
  return `${formatter.format(size)} ${unit}`;
}
