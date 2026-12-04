import { X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { ApiError, syncSkillPackage, updateSkillPackage, type SkillPackage } from "../../api.ts";

/**
 * Changes a package's branch / tag (npm: dist-tag or version). For a
 * marketplace package the whole registration follows (D18). The new ref only
 * takes effect on the next sync, so "保存并同步" is the default.
 */
export function BranchDialog({
  item,
  onClose,
  onDone,
  onUnauthorized,
}: {
  item: SkillPackage;
  onClose: () => void;
  onDone: (message: string) => void;
  onUnauthorized: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [ref, setRef] = useState(item.ref ?? "");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const subject = item.marketplace ? `marketplace ${item.marketplace.name}` : item.name;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  const save = async (andSync: boolean) => {
    setBusy(true);
    setFailure(null);
    try {
      await updateSkillPackage(item.name, { ref: ref.trim() || null });
      if (andSync) await syncSkillPackage(item.name);
      onDone(andSync ? `${subject} 已改为 ${ref.trim() || "默认分支"} 并同步` : `${subject} 已改为 ${ref.trim() || "默认分支"}，同步后生效`);
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) onUnauthorized();
      else setFailure(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog
      aria-labelledby="skill-branch-title"
      className="source-editor-dialog"
      data-testid="skill-branch-dialog"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      ref={dialogRef}
    >
      <div className="modal-head">
        <div>
          <h2 id="skill-branch-title">修改 {subject} 的{item.kind === "npm" ? "版本" : "分支或标签"}</h2>
          <p>{item.marketplace ? "整组的包一起切换。" : ""}保存后需要同步才会生效；同步失败时继续使用当前版本。</p>
        </div>
        <button aria-label="关闭" className="icon-button" onClick={onClose} type="button">
          <X aria-hidden="true" size={16} />
        </button>
      </div>
      <div className="skill-action-body">
        <label className="source-field">
          <span>{item.kind === "npm" ? "dist-tag 或版本" : "分支或标签"}</span>
          <input
            autoFocus
            className="input"
            onChange={(event) => setRef(event.target.value)}
            placeholder={item.kind === "npm" ? "latest" : "main"}
            value={ref}
          />
        </label>
        {failure ? <p className="notice error" role="alert">{failure}</p> : null}
      </div>
      <div className="modal-foot">
        <button className="btn" disabled={busy} onClick={onClose} type="button">取消</button>
        <button className="btn" disabled={busy} onClick={() => void save(false)} type="button">只保存</button>
        <button className="btn btn-primary" disabled={busy} onClick={() => void save(true)} type="button">
          {busy ? "处理中…" : "保存并同步"}
        </button>
      </div>
    </dialog>
  );
}
