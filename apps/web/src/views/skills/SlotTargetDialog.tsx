import { X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import type { BindingTarget, CredentialTargetItem, SkillBindingScope, SkillRoleView } from "../../api.ts";
import { TargetPicker } from "../../components/TargetPicker.tsx";

/** A scope already known to the caller (from the package's bindings), offered before the full picker. */
export interface KnownScope {
  scope: SkillBindingScope;
  label: string;
}

const EXTRA = "@extra";

/**
 * Picks where a skill should go — a scope and a slot — for "去绑定…"
 * (opens that scope's settings with the skill pre-filled) and for "在槽位里
 * 预览" (renders the slot's prompt with the skill bound there, unsaved).
 */
export function SlotTargetDialog({
  skill,
  mode,
  roles,
  known,
  onClose,
  onPick,
}: {
  skill: string;
  mode: "bind" | "preview";
  roles: SkillRoleView[];
  known: KnownScope[];
  onClose: () => void;
  onPick: (choice: { scope: SkillBindingScope; label: string; slot: string | undefined; role: SkillRoleView | undefined }) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const options: KnownScope[] = [{ scope: { kind: "system" }, label: "系统层" }, ...known.filter((entry) => entry.scope.kind !== "system")];
  const [choice, setChoice] = useState<string>(mode === "preview" ? "0" : "pick");
  const [picked, setPicked] = useState<{ target: BindingTarget; item: CredentialTargetItem } | null>(null);
  const [slot, setSlot] = useState<string>(roles[0]?.id ?? "review");

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  useEffect(() => {
    if (!roles.some((role) => role.id === slot) && slot !== EXTRA && roles[0]) setSlot(roles[0].id);
  }, [roles, slot]);

  const resolved: KnownScope | null = choice === "pick"
    ? picked && picked.target.kind !== "system" ? { scope: picked.target, label: picked.item.label } : null
    : options[Number(choice)] ?? null;

  return (
    <dialog
      aria-labelledby="skill-slot-target-title"
      className="source-editor-dialog skill-import-dialog"
      data-testid="skill-slot-target-dialog"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      ref={dialogRef}
    >
      <div className="modal-head">
        <div>
          <h2 id="skill-slot-target-title">{mode === "bind" ? "把" : "预览"} <code>{skill}</code>{mode === "bind" ? " 绑定到…" : " 在槽位里的提示词"}</h2>
          <p>
            {mode === "bind"
              ? "打开所选范围的槽位技能设置，预先选好这个技能；确认无误后再保存。"
              : "按所选范围当前的绑定，只把这个槽位换成该技能，生成一次预览；不会保存任何东西。"}
          </p>
        </div>
        <button aria-label="关闭" className="icon-button" onClick={onClose} type="button">
          <X aria-hidden="true" size={16} />
        </button>
      </div>
      <div className="skill-action-body">
        <label className="source-field">
          <span>范围</span>
          <select className="select" onChange={(event) => setChoice(event.target.value)} value={choice}>
            {options.map((entry, index) => <option key={`${entry.scope.kind}:${entry.label}`} value={String(index)}>{entry.label}</option>)}
            <option value="pick">选择项目或 group…</option>
          </select>
        </label>
        {choice === "pick" ? (
          <div className="skill-import-picker">
            <TargetPicker value={picked?.target ?? null} onChange={(target, item) => setPicked({ target, item })} />
          </div>
        ) : null}
        <label className="source-field">
          <span>槽位</span>
          <select className="select" onChange={(event) => setSlot(event.target.value)} value={slot}>
            {roles.map((role) => <option key={role.id} value={role.id}>{role.label}</option>)}
            {mode === "bind" ? <option value={EXTRA}>按需技能（不占槽位）</option> : null}
          </select>
        </label>
      </div>
      <div className="modal-foot">
        <button className="btn" onClick={onClose} type="button">取消</button>
        <button
          className="btn btn-primary"
          disabled={!resolved}
          onClick={() => {
            if (!resolved) return;
            onPick({
              scope: resolved.scope,
              label: resolved.label,
              slot: slot === EXTRA ? undefined : slot,
              role: roles.find((role) => role.id === slot),
            });
          }}
          type="button"
        >
          {mode === "bind" ? "去设置页" : "预览"}
        </button>
      </div>
    </dialog>
  );
}
