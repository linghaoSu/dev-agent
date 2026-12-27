import { useCallback, useEffect, useRef, useState } from "react";
import { InlineNotice } from "./ui/inline-notice.tsx";

import {
  deleteAdminCredential,
  fetchAdminCredentials,
  type AdminCredentialRow,
} from "../api.ts";
import { formatTimestamp, labelForAgent } from "./shared.ts";
import { CredentialAuditDrawer } from "./credentials/CredentialAuditDrawer.tsx";

const METHOD_LABELS: Record<AdminCredentialRow["method"], string> = {
  apikey: "API Key",
  oauth: "OAuth",
  copilot: "Copilot",
  openai_responses: "OpenAI Responses",
  openai_chat: "OpenAI Chat Completions",
  anthropic_messages: "Anthropic Messages",
  openai_chat_as_anthropic: "OpenAI Chat（桥接为 Claude 兼容）",
};

export function adminCredentialTypeText(row: Pick<AdminCredentialRow, "agent" | "method">): string {
  if (row.agent) return labelForAgent(row.agent);
  return row.method === "copilot" ? "GitHub Copilot" : "自定义 Provider";
}

export function adminCredentialMethodText(method: AdminCredentialRow["method"]): string {
  return METHOD_LABELS[method];
}

/**
 * Rows the (now retired) startup migration registered:
 * `method !== "copilot" && label === migrated-<agent>`. Only a badge now — the
 * server no longer re-registers them, so deleting one is permanent.
 *
 * Deliberately NOT `readOnlyMigrated`: that flag marks copilot rows, a
 * different population.
 */
export function isStartupMigrated(row: AdminCredentialRow): boolean {
  return row.method !== "copilot" && row.agent !== undefined && row.label === `migrated-${row.agent}`;
}

function statusOf(row: AdminCredentialRow): { tone: string; text: string } {
  // The reason is a stored enum; the server resolves it, the console never
  // prints the raw value into Chinese copy.
  if (row.disabledReason) return { tone: "bad", text: `已失效（${row.disabledReasonText ?? row.disabledReason}）` };
  if (row.verifiedOk === true) return { tone: "ok", text: "可用" };
  if (row.verifiedOk === false) {
    // The server's text already says what happened, and not every negative
    // verdict is a failure: 未能确认上游是否接受凭证 means the provider gave no
    // answer, so a "验证失败：" prefix would mislabel it.
    return { tone: "warn", text: row.verificationText ?? "验证失败" };
  }
  return { tone: "none", text: "未验证" };
}

function compareRows(a: AdminCredentialRow, b: AdminCredentialRow): number {
  return a.ownerUsername.localeCompare(b.ownerUsername)
    || (a.agent ?? "").localeCompare(b.agent ?? "")
    || a.label.localeCompare(b.label);
}

function impactsFor(row: AdminCredentialRow): string[] {
  return [
    `删除 @${row.ownerUsername} 的凭证「${row.label}」，同时移除它的全部绑定。`,
    "撤销该凭证签发的临时令牌，可能中断正在使用它的任务或持久容器。",
    "如需撤销提供方的密钥或账号授权，请在提供方另行操作。",
    // Unconditional: with scoped credentials this is the single most damaging
    // click on the page.
    ...(row.systemBound
      ? ["这是部署默认（system 层）凭证，删除后未单独绑定凭证的项目将没有可用凭证。"]
      : []),
  ];
}

/**
 * Deployment-wide credential registry for managers.
 *
 * Hidden rather than locked for a non-manager, unlike the neighbouring
 * deployment cards: those describe the deployment's own configuration, this one
 * lists other people's owner names and verification state, which a non-manager
 * has no use for and no claim to.
 */
export function AdminCredentialsSection({ canManage }: { canManage: boolean }) {
  const [rows, setRows] = useState<AdminCredentialRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, setPending] = useState<AdminCredentialRow | null>(null);
  const [auditRow, setAuditRow] = useState<AdminCredentialRow | null>(null);
  const [busy, setBusy] = useState(false);
  // Self-driven rather than borrowing the Runner poll token: that ticks on a
  // timer this section has no interest in, and never ticks after a delete.
  const [reloadToken, setReloadToken] = useState(0);

  useEffect(() => {
    if (!canManage) return;
    let cancelled = false;
    void fetchAdminCredentials()
      .then((list) => {
        if (cancelled) return;
        setRows([...list].sort(compareRows));
        setError(null);
      })
      .catch((caught: unknown) => {
        if (!cancelled) setError(caught instanceof Error ? caught.message : String(caught));
      });
    return () => { cancelled = true; };
  }, [canManage, reloadToken]);

  const confirmDelete = useCallback(async (row: AdminCredentialRow) => {
    setBusy(true);
    try {
      await deleteAdminCredential(row.id);
      setError(null);
      setNotice(`已删除 @${row.ownerUsername} 的凭证「${row.label}」。`);
      setReloadToken((n) => n + 1);
    } catch (caught: unknown) {
      setNotice(null);
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
      setPending(null);
    }
  }, []);

  // Section, heading and card all live here: returning null must take the
  // whole block away, not leave a bordered empty frame under a heading the
  // non-manager cannot act on.
  if (!canManage) return null;

  return (
    <section className="runtime-panel">
      <div className="runtime-heading">
        <h3>全部凭证</h3>
        <span className="admin-creds-note">仅展示元数据，不含密钥。各 Runner 的实际选择请查看对应的凭证路由。</span>
      </div>
      <div className="runtime-surface admin-creds">
        {error ? <InlineNotice title="加载失败" tone="error">{error}</InlineNotice> : null}
        {notice ? <InlineNotice tone="success">{notice}</InlineNotice> : null}
        {rows === null && !error ? <p className="runtime-note">正在加载凭证列表…</p> : null}
        {rows !== null && rows.length === 0 ? <p className="runtime-note">部署内还没有登记任何凭证。</p> : null}
        {rows !== null && rows.length > 0 ? (
          <div className="runtime-table">
            <table aria-label="部署内全部凭证">
              <colgroup>{[23, 13, 21, 18, 25].map((width, i) => <col key={i} style={{ width: width + "%" }} />)}</colgroup>
              <thead><tr>
                <th scope="col">凭证名称</th><th scope="col">归属</th><th scope="col">方式</th>
                <th scope="col">验证状态</th><th scope="col">操作</th>
              </tr></thead>
              <tbody>
                {rows.map((row) => {
                  const status = statusOf(row);
                  const tone = status.tone === "ok" ? "ok" : status.tone === "warn" ? "warn" : status.tone === "bad" ? "off" : "";
                  return (
                    <tr data-testid={`admin-cred-${row.id}`} key={row.id}>
                      <th scope="row">
                        <code>{row.label}</code>
                        {/* Unreachable today: readOnlyMigrated needs a
                            deployment-level copilot row with no ciphertext of
                            its own, and the startup migration gives its row
                            ciphertext. Waits for P4-3; if P4-3 mints no such
                            row, delete the badge with the flag. */}
                        {row.readOnlyMigrated ? <span className="admin-creds-badge">只读（不可验证）</span> : null}
                        {isStartupMigrated(row) ? <span className="admin-creds-badge">启动迁移登记</span> : null}
                        {row.systemBound ? <span className="admin-creds-badge">系统兜底</span> : null}
                        <small>更新于 {formatTimestamp(row.updatedAt)}</small>
                      </th>
                      <td>@{row.ownerUsername}</td>
                      <td>{adminCredentialTypeText(row)}<small>{adminCredentialMethodText(row.method)}</small></td>
                      <td><span className={`cred-status ${tone || "unset"}`}>{status.text}</span></td>
                      <td><div className="admin-creds-acts">
                        <button
                          className="btn"
                          data-testid={`admin-cred-audit-${row.id}`}
                          onClick={() => setAuditRow(row)}
                          type="button"
                        >
                          使用历史
                        </button>
                        <button
                          className="btn btn-danger"
                          disabled={busy}
                          onClick={() => { setNotice(null); setPending(row); }}
                          type="button"
                        >
                          删除
                        </button>
                      </div></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : null}
        {auditRow ? (
          <CredentialAuditDrawer
            credentialId={auditRow.id}
            label={auditRow.label}
            onClose={() => setAuditRow(null)}
          />
        ) : null}
        {pending ? (
          <ConfirmDeleteDialog
            busy={busy}
            impacts={impactsFor(pending)}
            title={`删除凭证「${pending.label}」？`}
            onCancel={() => setPending(null)}
            onConfirm={() => void confirmDelete(pending)}
          />
        ) : null}
      </div>
    </section>
  );
}

/**
 * A plain impact-list confirmation. Deliberately separate from the settings
 * view's auth-source confirmation, whose impact text is derived from
 * auth-source semantics (`kind` + `AuthSourceEntry[]`) that a credential row
 * cannot honestly supply.
 */
function ConfirmDeleteDialog({
  busy,
  impacts,
  title,
  onCancel,
  onConfirm,
}: {
  busy: boolean;
  impacts: string[];
  title: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    // showModal() is what gives focus trapping, the top layer, an inert
    // background and Escape; focus goes to 取消, never to the danger button.
    dialog.showModal();
    cancelRef.current?.focus();
    return () => dialog.close();
  }, []);

  return (
    <dialog
      aria-label={title}
      className="skill-dialog auth-confirm"
      onCancel={(event) => { event.preventDefault(); onCancel(); }}
      ref={dialogRef}
    >
      <div className="skill-dialog-inner">
        <header className="skill-dialog-head">
          <span className="skill-dialog-title"><strong>{title}</strong></span>
        </header>
        <div className="skill-dialog-body">
          <ul className="auth-impact-list">
            {impacts.map((impact) => <li key={impact}>{impact}</li>)}
          </ul>
        </div>
        <footer className="skill-dialog-foot auth-confirm-foot">
          <button className="btn" disabled={busy} onClick={onCancel} ref={cancelRef} type="button">
            取消
          </button>
          <button className="btn btn-danger" disabled={busy} onClick={onConfirm} type="button">
            {busy ? "处理中…" : "确认删除"}
          </button>
        </footer>
      </div>
    </dialog>
  );
}
