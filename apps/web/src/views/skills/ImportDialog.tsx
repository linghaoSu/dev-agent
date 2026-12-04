import { X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import {
  ApiError,
  importSkillPackage,
  importSkillPackageInto,
  type BindingTarget,
  type CredentialTargetItem,
} from "../../api.ts";
import { TargetPicker } from "../../components/TargetPicker.tsx";

/**
 * Imports a package into the caller's list, or into a project or group so
 * that scope's binding pickers offer it (brief §4.5; the server checks
 * Developer on the scope). Someone else's personal package is pinned to its
 * current version when bound.
 */
export function ImportDialog({
  name,
  userId,
  pinsOnBind,
  onClose,
  onDone,
  onUnauthorized,
}: {
  name: string;
  userId: number;
  /** Someone else's personal package: say that binding it locks its version. */
  pinsOnBind: boolean;
  onClose: () => void;
  onDone: (message: string) => void;
  onUnauthorized: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [where, setWhere] = useState<"me" | "scope">("me");
  const [target, setTarget] = useState<BindingTarget | null>(null);
  const [targetItem, setTargetItem] = useState<CredentialTargetItem | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  const submit = async () => {
    setBusy(true);
    setFailure(null);
    try {
      if (where === "me") {
        await importSkillPackage(name, userId);
        onDone(`已把 ${name} 引入到你的列表`);
      } else if (target && target.kind !== "system") {
        await importSkillPackageInto({ kind: target.kind, ref: target.ref }, name);
        onDone(`已把 ${name} 引入到${target.kind === "project" ? "项目" : " group"} ${targetItem?.label ?? target.ref}`);
      }
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) onUnauthorized();
      else setFailure(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog
      aria-labelledby="skill-import-title"
      className="source-editor-dialog skill-import-dialog"
      data-testid="skill-import-dialog"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      ref={dialogRef}
    >
      <div className="modal-head">
        <div>
          <h2 id="skill-import-title">引入 {name}</h2>
          <p>引入后，这个包出现在对应范围的槽位技能候选里。{pinsOnBind ? "这是别人的个人包：绑定时会锁定当时的版本。" : ""}</p>
        </div>
        <button aria-label="关闭" className="icon-button" onClick={onClose} type="button">
          <X aria-hidden="true" size={16} />
        </button>
      </div>
      <div className="skill-action-body">
        <div aria-label="引入到" className="segmented" role="group">
          <button aria-pressed={where === "me"} className={where === "me" ? "selected" : undefined} onClick={() => setWhere("me")} type="button">我的列表</button>
          <button aria-pressed={where === "scope"} className={where === "scope" ? "selected" : undefined} onClick={() => setWhere("scope")} type="button">项目或 group</button>
        </div>
        {where === "scope" ? (
          <div className="skill-import-picker">
            <TargetPicker
              value={target}
              onChange={(next, item) => {
                setTarget(next);
                setTargetItem(item);
              }}
            />
            <small>需要该范围的 Developer 及以上权限。</small>
          </div>
        ) : (
          <p className="skill-action-note">包会出现在你的技能包列表，以及你能编辑的所有槽位绑定候选中。</p>
        )}
        {failure ? <p className="notice error" role="alert">{failure}</p> : null}
      </div>
      <div className="modal-foot">
        <button className="btn" disabled={busy} onClick={onClose} type="button">取消</button>
        <button
          className="btn btn-primary"
          data-testid="skill-import-confirm"
          disabled={busy || (where === "scope" && (!target || target.kind === "system"))}
          onClick={() => void submit()}
          type="button"
        >
          {busy ? "引入中…" : "引入"}
        </button>
      </div>
    </dialog>
  );
}
