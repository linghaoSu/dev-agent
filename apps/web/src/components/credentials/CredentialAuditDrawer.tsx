import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";

import { fetchCredentialAudit, type AuditEvent, type CredentialAuditPage } from "../../api.ts";
import { AuditTimeline } from "../AuditTimeline.tsx";
import { CredentialUsagePanel } from "./CredentialUsagePanel.tsx";

/**
 * A `credential_denied` with reason `no_binding` carries no credentialId — the
 * resolver had no credential to blame — so the very question that brings an
 * owner here ("why was mine not used?") is the one case this list cannot
 * answer. Saying so in the docs alone leaves an empty list looking broken, so
 * the note is permanent rather than an empty-state hint.
 */
export const UNATTRIBUTED_NOTE =
  "因未配置绑定而未被选中的拒绝记录不归属具体凭证，请在对应任务详情的审计时间线查看。";

export const UNBOUND_NOTE = "该凭证尚未绑定任何项目，不会被任务选中。请在「项目 → 管理项目与群组」选择范围并绑定。";

export const AUDIT_PAGE_SIZE = 100;

export type CredentialAuditState = "loading" | "error" | "loaded";

/**
 * Arguments for the follow-up page. The first page's window goes back out
 * verbatim: the server's default window is relative to `now`, so recomputing it
 * would move `from` forward and drop exactly the rows sitting on the boundary
 * the cursor already excluded from the other side.
 */
export function nextPageOptions(page: Pick<CredentialAuditPage, "nextCursor" | "window">): {
  limit: number;
  cursor: { before: string; beforeId: string };
  from?: string;
  to?: string;
} | undefined {
  if (!page.nextCursor) return undefined;
  return {
    limit: AUDIT_PAGE_SIZE,
    cursor: page.nextCursor,
    ...(page.window.from ? { from: page.window.from } : {}),
    ...(page.window.to ? { to: page.window.to } : {}),
  };
}

/** Client-side target for the 「查看任务」 affordance; `/tasks` directly, not via the `/` redirect. */
export function taskPath(taskId: string): string {
  return `/tasks?task=${encodeURIComponent(taskId)}`;
}

/**
 * Presentational half, so the rendered states can be asserted without a DOM or
 * a fetch. The drawer below owns the requests and hands the result down.
 */
export function CredentialAuditPanel({
  events,
  state,
  error,
  bindingCount,
  hasMore,
  loadingMore,
  onLoadMore,
  onSelectTask,
}: {
  events: AuditEvent[];
  state: CredentialAuditState;
  error?: string | null;
  bindingCount?: number;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
  onSelectTask: (taskId: string) => void;
}) {
  return (
    <>
      {state === "loading" ? <p className="cred-note" data-testid="cred-audit-loading">加载中…</p> : null}
      {/* Keyed off `error` rather than `state`: a failed follow-up page keeps the
          rows already on screen, so it never reaches the "error" state and would
          otherwise fail silently — the list just stops, looking like the end. */}
      {error ? (
        <p className="cred-note err" data-testid="cred-audit-error" role="alert">{error}</p>
      ) : null}
      {state === "loaded" && events.length === 0 ? (
        <div className="empty-hint" data-testid="cred-audit-empty">
          <p>该凭证在所选时间范围内暂无记录。</p>
          {bindingCount === 0 ? <p>{UNBOUND_NOTE}</p> : null}
        </div>
      ) : null}
      {state === "loaded" && events.length > 0 ? (
        <AuditTimeline events={events} onSelectTask={onSelectTask} />
      ) : null}
      {hasMore ? (
        <button
          className="btn"
          data-testid="cred-audit-more"
          disabled={loadingMore}
          onClick={onLoadMore}
          type="button"
        >
          {loadingMore ? "加载中…" : "加载更多"}
        </button>
      ) : null}
      {/* Permanent, not an empty-state hint: see UNATTRIBUTED_NOTE. */}
      <p className="cred-note" data-testid="cred-audit-unattributed">{UNATTRIBUTED_NOTE}</p>
    </>
  );
}

/** Never empty: the panel renders the error row whenever this is set. */
function auditErrorText(caught: unknown): string {
  const text = caught instanceof Error ? caught.message : String(caught);
  return text.trim() || "加载使用历史失败";
}

export function CredentialAuditDrawer({
  credentialId,
  label,
  bindingCount,
  onClose,
  onUnauthorized,
}: {
  credentialId: string;
  label: string;
  /** Passed through from the row that opened this; no extra request is made for it. */
  bindingCount?: number;
  onClose: () => void;
  onUnauthorized?: (error: unknown) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const navigate = useNavigate();
  const [audit, setAudit] = useState(false);
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [state, setState] = useState<CredentialAuditState>("loading");
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState<Pick<CredentialAuditPage, "nextCursor" | "window"> | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  useEffect(() => {
    // showModal() is what gives focus trapping, the top layer and Escape.
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  useEffect(() => {
    if (!audit || page) return;
    let cancelled = false;
    void fetchCredentialAudit(credentialId, { limit: AUDIT_PAGE_SIZE })
      .then((result) => {
        if (cancelled) return;
        setEvents(result.events);
        setPage(result);
        setError(null);
        setState("loaded");
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        onUnauthorized?.(caught);
        setError(auditErrorText(caught));
        setState("error");
      });
    return () => { cancelled = true; };
  }, [audit, credentialId, onUnauthorized, page]);

  const loadMore = useCallback(async () => {
    const options = page ? nextPageOptions(page) : undefined;
    if (!page || !options) return;
    setLoadingMore(true);
    try {
      const next = await fetchCredentialAudit(credentialId, options);
      setEvents((current) => [...current, ...next.events]);
      setPage({ window: page.window, ...(next.nextCursor ? { nextCursor: next.nextCursor } : {}) });
      setError(null);
    } catch (caught: unknown) {
      onUnauthorized?.(caught);
      setError(auditErrorText(caught));
    } finally {
      setLoadingMore(false);
    }
  }, [credentialId, onUnauthorized, page]);

  const selectTask = useCallback((taskId: string) => {
    onClose();
    // Client-side navigation rather than a reload: the settings page around
    // this drawer keeps the local state of its other sections.
    navigate(taskPath(taskId));
  }, [navigate, onClose]);

  return (
    <dialog className="cred-audit-drawer" data-testid="cred-audit-drawer" onCancel={onClose} ref={dialogRef}>
      <h4>凭证「{label}」的使用历史</h4>
      <div className="segmented" role="group" aria-label="使用历史视图">
        <button type="button" data-testid="cred-usage-tab" className={!audit ? "selected" : ""} aria-pressed={!audit} onClick={() => setAudit(false)}>用量明细</button>
        <button type="button" data-testid="cred-audit-tab" className={audit ? "selected" : ""} aria-pressed={audit} onClick={() => setAudit(true)}>操作记录</button>
      </div>
      <div hidden={audit}>
        <CredentialUsagePanel key={credentialId} credentialId={credentialId} onUnauthorized={onUnauthorized} taskPath={taskPath} />
      </div>
      {audit && <CredentialAuditPanel
        bindingCount={bindingCount}
        error={error}
        events={events}
        hasMore={Boolean(page?.nextCursor)}
        loadingMore={loadingMore}
        onLoadMore={() => void loadMore()}
        onSelectTask={selectTask}
        state={state}
      />}
      <div className="auth-confirm-foot">
        <button className="btn" onClick={onClose} type="button">关闭</button>
      </div>
    </dialog>
  );
}
